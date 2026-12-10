import Foundation

/// Dispatches authenticated local IPC requests between the TypeScript engine (`pim-computer.ts`)
/// and the native macOS host (`PimOutpostApp`), coordinating `OutpostStateMachine`,
/// `MacOSDesktopBridge`, `MacOSDesktopDriver`, `MacOSLiveStreamHub`, and `ReceiptJournal`.
public final class OutpostControlRouter: @unchecked Sendable {
	public let stateMachine: OutpostStateMachine
	public let desktopBridge: MacOSDesktopBridge
	public let desktopDriver: MacOSDesktopDriver
	public let streamHub: MacOSLiveStreamHub
	public let receiptJournal: ReceiptJournal?

	private let onStateChanged: @Sendable () -> Void
	private let onPauseChanged: @Sendable (Bool) -> Void
	private let onError: @Sendable (String) -> Void
	private let readClipboard: @Sendable () -> String

	public init(
		stateMachine: OutpostStateMachine,
		desktopBridge: MacOSDesktopBridge,
		desktopDriver: MacOSDesktopDriver,
		streamHub: MacOSLiveStreamHub,
		receiptJournal: ReceiptJournal? = nil,
		onStateChanged: @escaping @Sendable () -> Void = {},
		onPauseChanged: @escaping @Sendable (Bool) -> Void = { _ in },
		onError: @escaping @Sendable (String) -> Void = { _ in },
		readClipboard: @escaping @Sendable () -> String = { "" }
	) {
		self.stateMachine = stateMachine
		self.desktopBridge = desktopBridge
		self.desktopDriver = desktopDriver
		self.streamHub = streamHub
		self.receiptJournal = receiptJournal
		self.onStateChanged = onStateChanged
		self.onPauseChanged = onPauseChanged
		self.onError = onError
		self.readClipboard = readClipboard
	}

	/// Releases desktop leases and held keys/buttons, clears all active tasks, advances `stopSequence`
	/// and `sessionEpoch` (waking any `control_poll` watcher immediately), and finalizes task receipts.
	@discardableResult
	public func stopCurrentTasks(reason: String = "Stopped by user") -> (stoppedCount: Int, stopSequence: UInt64, epoch: UInt64) {
		let paused = stateMachine.isPaused
		let plan = desktopBridge.leaseManager.userTakeoverOrPause(pause: paused)
		desktopBridge.applyReleasePlan(plan)
		if paused {
			let hub = self.streamHub
			Task { await hub.stopAll() }
		}
		let result = stateMachine.requestStopAllTasks()
		for task in result.stoppedTasks {
			do {
				try receiptJournal?.finish(
					operationId: task.taskId,
					state: .failed,
					outcome: reason
				)
			} catch {
				onError(SecretRedactor.redact("Could not update receipt journal: \(error.localizedDescription)"))
			}
		}
		onStateChanged()
		return (result.stoppedTasks.count, result.stopSequence, result.epoch)
	}

	/// Marks any active tasks interrupted (for example when the engine process exits unexpectedly).
	public func clearTasksAfterDisconnect(outcome: String) {
		let cleared = stateMachine.clearAllTasks()
		for task in cleared {
			do {
				try receiptJournal?.finish(
					operationId: task.taskId,
					state: .unknown,
					outcome: outcome
				)
			} catch {
				onError(SecretRedactor.redact("Could not update receipt journal: \(error.localizedDescription)"))
			}
		}
		onStateChanged()
	}

	public func handle(_ request: IPCRequest, peer: IPCPeer) -> IPCResponse {
		switch request.method {
		case "screen_open":
			if case .failure(let denial) = stateMachine.authorizeExecution(
				outpostId: stateMachine.currentConfig?.outpostId ?? "",
				capability: .desktopStream,
				expectedEpoch: nil
			) {
				return IPCResponse(id: request.id, ok: false, error: IPCErrorBody(code: denial.code, message: denial.message))
			}
			let semaphore = DispatchSemaphore(value: 0)
			let box = SyncBox<(String?, Error?)>((nil, nil))
			let hub = self.streamHub
			Task {
				do {
					let sid = try await hub.openSession()
					box.value = (sid, nil)
				} catch {
					box.value = (nil, error)
				}
				semaphore.signal()
			}
			semaphore.wait()
			if let openErr = box.value.1 {
				return IPCResponse(id: request.id, ok: false, error: IPCErrorBody(code: "EACCES", message: openErr.localizedDescription))
			}
			return IPCResponse(id: request.id, ok: true, result: .object(["sessionId": .string(box.value.0 ?? "")]))

		case "screen_poll":
			let sid = request.params?["sessionId"]?.stringValue ?? ""
			let timeoutMs = Int(request.params?["timeoutMs"]?.intValue ?? 250)
			let polled = streamHub.poll(sessionId: sid, timeoutMs: timeoutMs)
			let frameObjs: [IPCJSONValue] = polled.frames.map { frame in
				if frame.isBinary, let bin = frame.binary {
					return .object(["kind": .string("binary"), "data": .string(bin.base64EncodedString())])
				}
				return .object(["kind": .string("text"), "data": .string(frame.text ?? "")])
			}
			return IPCResponse(
				id: request.id,
				ok: true,
				result: .object([
					"closed": .bool(polled.closed),
					"frames": .array(frameObjs),
				])
			)

		case "screen_input":
			let sid = request.params?["sessionId"]?.stringValue ?? ""
			let data = request.params?["data"]?.stringValue ?? ""
			let accepted = streamHub.sendInput(sessionId: sid, json: data)
			return IPCResponse(id: request.id, ok: true, result: .object(["accepted": .bool(accepted)]))

		case "screen_close":
			let sid = request.params?["sessionId"]?.stringValue ?? ""
			let semaphore = DispatchSemaphore(value: 0)
			let hub = self.streamHub
			Task {
				await hub.closeSession(sessionId: sid)
				semaphore.signal()
			}
			semaphore.wait()
			return IPCResponse(id: request.id, ok: true, result: .object(["closed": .bool(true)]))

		case "screen_clipboard":
			return IPCResponse(id: request.id, ok: true, result: .object(["text": .string(readClipboard())]))

		case "desktop_driver_call":
			guard let cfg = stateMachine.currentConfig else {
				return IPCResponse(id: request.id, ok: false, error: IPCErrorBody(code: "EACCES", message: "Outpost is not paired"))
			}
			let tool = request.params?["tool"]?.stringValue ?? ""
			let toolArgs = request.params?["arguments"]?.objectValue ?? [:]
			let holder = request.params?["holderId"]?.stringValue ?? "agent"
			let expectedEpoch = request.params?["expectedEpoch"]?.intValue.map { UInt64(max(0, $0)) }
			let trackedByTask = request.params?["trackedByTask"]?.boolValue ?? false
			let semaphore = DispatchSemaphore(value: 0)
			let box = SyncBox<DriverToolResponse>(DriverToolResponse(content: [.text("Desktop driver did not answer")], isError: true))
			let driver = self.desktopDriver
			Task {
				box.value = await driver.call(
					tool: tool,
					args: toolArgs,
					outpostId: cfg.outpostId,
					holderId: holder,
					expectedEpoch: expectedEpoch,
					recordReceipt: !trackedByTask
				)
				semaphore.signal()
			}
			semaphore.wait()
			if !trackedByTask {
				onStateChanged()
			}
			let driverReply = box.value
			let parts: [IPCJSONValue] = driverReply.content.map { part in
				var obj: [String: IPCJSONValue] = ["type": .string(part.type)]
				if let t = part.text { obj["text"] = .string(t) }
				if let d = part.data { obj["data"] = .string(d) }
				if let m = part.mimeType { obj["mimeType"] = .string(m) }
				return .object(obj)
			}
			return IPCResponse(
				id: request.id,
				ok: true,
				result: .object([
					"content": .array(parts),
					"isError": .bool(driverReply.isError),
					"epoch": .int(Int64(stateMachine.currentEpoch)),
				])
			)

		case "desktop_takeover":
			let plan = desktopBridge.leaseManager.userTakeoverOrPause(pause: request.params?["pause"]?.boolValue ?? true)
			desktopBridge.applyReleasePlan(plan)
			return IPCResponse(id: request.id, ok: true, result: .object(["epoch": .int(Int64(plan.newEpoch))]))

		case "status":
			let caps = stateMachine.capabilityAdvertisement()
			let capsObj = Dictionary(uniqueKeysWithValues: caps.map { key, val in
				var fields: [String: IPCJSONValue] = ["status": .string(val.status.rawValue)]
				if let reason = val.reason { fields["reason"] = .string(reason) }
				return (key, IPCJSONValue.object(fields))
			})
			let taskObjs: [IPCJSONValue] = stateMachine.activeTasks.map { task in
				.object([
					"taskId": .string(task.taskId),
					"capability": .string(task.capability),
					"agentName": .string(task.agentName),
					"description": .string(task.description),
					"startedAtMs": .int(task.startedAtMs),
				])
			}
			return IPCResponse(
				id: request.id,
				ok: true,
				result: .object([
					"status": .string(stateMachine.status().rawValue),
					"epoch": .int(Int64(stateMachine.currentEpoch)),
					"paused": .bool(stateMachine.isPaused),
					"stopSequence": .int(Int64(stateMachine.currentStopSequence)),
					"activeTasks": .array(taskObjs),
					"receiptCount": .int(Int64(receiptJournal?.recent(limit: 500).count ?? 0)),
					"capabilities": .object(capsObj),
				])
			)

		case "engine_state":
			let connected = request.params?["connected"]?.boolValue ?? false
			let connecting = request.params?["connecting"]?.boolValue ?? false
			let connectionId = request.params?["connectionId"]?.stringValue
			let update = stateMachine.updateEngineState(
				connected: connected,
				connecting: connecting,
				connectionId: connectionId
			)
			if update.transitioned {
				let plan = desktopBridge.leaseManager.userTakeoverOrPause(pause: stateMachine.isPaused)
				desktopBridge.applyReleasePlan(plan)
			}
			for task in update.clearedTasks {
				do {
					try receiptJournal?.finish(
						operationId: task.taskId,
						state: .unknown,
						outcome: "Engine disconnected before completion; outcome unknown"
					)
				} catch {
					onError(SecretRedactor.redact("Could not update receipt journal: \(error.localizedDescription)"))
				}
			}
			onStateChanged()
			return IPCResponse(
				id: request.id,
				ok: true,
				result: .object([
					"epoch": .int(Int64(update.epoch)),
					"status": .string(stateMachine.status().rawValue),
					"paused": .bool(stateMachine.isPaused),
					"stopSequence": .int(Int64(stateMachine.currentStopSequence)),
				])
			)

		case "task_begin":
			guard let taskId = request.params?["id"]?.stringValue, !taskId.isEmpty else {
				return IPCResponse(id: request.id, ok: false, error: IPCErrorBody(code: "EINVAL", message: "task_begin requires a non-empty id"))
			}
			let capability = request.params?["capability"]?.stringValue ?? "exec"
			let rawSummary = request.params?["summary"]?.stringValue ?? capability
			let summary = Self.sanitizeSummary(rawSummary)
			let agentName = request.params?["agent"]?.stringValue ?? "Agent"
			let nowMs = Int64(Date().timeIntervalSince1970 * 1000.0)
			let task = ActiveTaskSummary(
				taskId: taskId,
				capability: capability,
				agentName: agentName,
				description: summary,
				startedAtMs: nowMs
			)
			stateMachine.beginTask(task)
			let outpostId = stateMachine.currentConfig?.outpostId ?? "local"
			do {
				_ = try receiptJournal?.begin(
					operationId: taskId,
					outpostId: outpostId,
					capability: capability,
					summary: summary
				)
			} catch {
				onError(SecretRedactor.redact("Could not record task receipt: \(error.localizedDescription)"))
			}
			onStateChanged()
			return IPCResponse(
				id: request.id,
				ok: true,
				result: .object([
					"taskId": .string(taskId),
					"activeCount": .int(Int64(stateMachine.activeTasks.count)),
					"epoch": .int(Int64(stateMachine.currentEpoch)),
					"stopSequence": .int(Int64(stateMachine.currentStopSequence)),
				])
			)

		case "task_end":
			guard let taskId = request.params?["id"]?.stringValue, !taskId.isEmpty else {
				return IPCResponse(id: request.id, ok: false, error: IPCErrorBody(code: "EINVAL", message: "task_end requires a non-empty id"))
			}
			let ended = stateMachine.endTask(taskId: taskId)
			let rawState = request.params?["state"]?.stringValue ?? "completed"
			let receiptState: ReceiptState = {
				switch rawState {
				case "completed": return .completed
				case "unknown": return .unknown
				default: return .failed
				}
			}()
			let outcome = request.params?["outcome"]?.stringValue.map(Self.sanitizeSummary)
			let capability = request.params?["capability"]?.stringValue ?? ended?.capability ?? "exec"
			let summary = request.params?["summary"]?.stringValue.map(Self.sanitizeSummary) ?? ended?.description ?? taskId
			let outpostId = stateMachine.currentConfig?.outpostId ?? "local"
			do {
				try receiptJournal?.finishOrRecord(
					operationId: taskId,
					outpostId: outpostId,
					capability: capability,
					summary: summary,
					state: receiptState,
					outcome: outcome
				)
			} catch {
				onError(SecretRedactor.redact("Could not finalize task receipt: \(error.localizedDescription)"))
			}
			onStateChanged()
			return IPCResponse(
				id: request.id,
				ok: true,
				result: .object([
					"taskId": .string(taskId),
					"activeCount": .int(Int64(stateMachine.activeTasks.count)),
					"epoch": .int(Int64(stateMachine.currentEpoch)),
				])
			)

		case "control_poll":
			let sinceStop = request.params?["sinceStopSequence"]?.intValue.map { UInt64(max(0, $0)) }
			let knownPaused = request.params?["knownPaused"]?.boolValue
			let timeoutMs = request.params?["timeoutMs"]?.intValue ?? 2_000
			let update = stateMachine.waitForControlUpdate(
				sinceStopSequence: sinceStop,
				knownPaused: knownPaused,
				timeoutMs: timeoutMs
			)
			return IPCResponse(
				id: request.id,
				ok: true,
				result: .object([
					"stopSequence": .int(Int64(update.stopSequence)),
					"paused": .bool(update.paused),
					"epoch": .int(Int64(update.epoch)),
					"status": .string(update.status.rawValue),
				])
			)

		case "pause":
			stateMachine.setPaused(true)
			let plan = desktopBridge.leaseManager.userTakeoverOrPause(pause: true)
			desktopBridge.applyReleasePlan(plan)
			let hub = self.streamHub
			Task { await hub.stopAll() }
			onPauseChanged(true)
			onStateChanged()
			return IPCResponse(
				id: request.id,
				ok: true,
				result: .object([
					"paused": .bool(true),
					"epoch": .int(Int64(stateMachine.currentEpoch)),
					"stopSequence": .int(Int64(stateMachine.currentStopSequence)),
				])
			)

		case "resume":
			stateMachine.setPaused(false)
			_ = desktopBridge.leaseManager.resumeFromPause()
			onPauseChanged(false)
			onStateChanged()
			return IPCResponse(
				id: request.id,
				ok: true,
				result: .object([
					"paused": .bool(false),
					"epoch": .int(Int64(stateMachine.currentEpoch)),
					"stopSequence": .int(Int64(stateMachine.currentStopSequence)),
				])
			)

		case "stop_task":
			let stopped = stopCurrentTasks(reason: "Stopped by user")
			return IPCResponse(
				id: request.id,
				ok: true,
				result: .object([
					"stopped": .bool(true),
					"stoppedCount": .int(Int64(stopped.stoppedCount)),
					"stopSequence": .int(Int64(stopped.stopSequence)),
					"epoch": .int(Int64(stopped.epoch)),
				])
			)

		default:
			return IPCResponse(id: request.id, ok: false, error: IPCErrorBody(code: "ENOSYS", message: "Unknown IPC method: \(request.method)"))
		}
	}

	private static func sanitizeSummary(_ raw: String) -> String {
		let firstLine = raw
			.components(separatedBy: .newlines)
			.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
			.first(where: { !$0.isEmpty }) ?? ""
		let redacted = SecretRedactor.redact(firstLine)
		if redacted.count <= 160 {
			return redacted
		}
		return String(redacted.prefix(159)) + "…"
	}
}

private final class SyncBox<T>: @unchecked Sendable {
	var value: T
	init(_ value: T) {
		self.value = value
	}
}
