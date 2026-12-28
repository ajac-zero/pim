import AppKit
import Darwin
import Foundation
import PimOutpostCore

/// Main-actor controller coordinating the SwiftUI menu-bar app, Keychain secrets,
/// non-secret config, TCC permission state, OS session lifecycle (lock/sleep/wake/logout),
/// authenticated local IPC, and the TypeScript Outpost engine child process.
@MainActor
final class OutpostAppController: ObservableObject {
	@Published private(set) var config: OutpostConfiguration?
	@Published private(set) var status: OutpostStatus = .unpaired
	@Published private(set) var permissions: PermissionSnapshot = PermissionInspector.snapshot()
	@Published private(set) var capabilities: [String: CapabilityEntry] = [:]
	@Published private(set) var activeTask: ActiveTaskSummary?
	@Published private(set) var activeTasks: [ActiveTaskSummary] = []
	@Published private(set) var recentReceipts: [ReceiptEntry] = []
	@Published private(set) var isPaused = false
	@Published private(set) var isPairing = false
	@Published private(set) var lastError: String?
	@Published private(set) var errorField: PairingField?
	@Published private(set) var engineRunning = false

	private let appSupportDir: String
	private let runDir: String
	private let socketPath: String
	private let configStore: OutpostConfigStore
	private let secretStore: MacOSKeychainStore
	private let pairingClient: PairingClient
	private let stateMachine: OutpostStateMachine
	private let desktopBridge: MacOSDesktopBridge
	private let desktopDriver: MacOSDesktopDriver
	private let streamHub: MacOSLiveStreamHub
	private let receiptJournal: ReceiptJournal?
	private var ipcRouter: OutpostControlRouter?
	private var ipcServer: LocalIPCServer?
	private var engineProcess: Process?
	private var permissionTimer: Timer?
	private var workspaceObservers: [NSObjectProtocol] = []
	private var distributedObservers: [NSObjectProtocol] = []

	init() {
		let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
			.appendingPathComponent("PimOutpost", isDirectory: true).path
		self.appSupportDir = base
		self.runDir = (base as NSString).appendingPathComponent("run")
		self.socketPath = (runDir as NSString).appendingPathComponent("outpost.sock")
		self.configStore = OutpostConfigStore(filePath: (base as NSString).appendingPathComponent("config.json"))
		self.secretStore = MacOSKeychainStore()
		self.pairingClient = PairingClient(secretStore: secretStore)

		let loadedConfig = (try? configStore.load()) ?? nil
		let initialPerms = PermissionInspector.snapshot()
		self.config = loadedConfig
		self.permissions = initialPerms
		self.stateMachine = OutpostStateMachine(config: loadedConfig, permissions: initialPerms)
		self.desktopBridge = MacOSDesktopBridge()
		self.streamHub = MacOSLiveStreamHub(bridge: desktopBridge)

		var initError: String? = Self.ensureDirectories(appSupportDir: base, runDir: (base as NSString).appendingPathComponent("run"))
		let journalPath = (base as NSString).appendingPathComponent("receipts.jsonl")
		let journal: ReceiptJournal?
		do {
			journal = try ReceiptJournal(filePath: journalPath)
		} catch {
			journal = nil
			initError = SecretRedactor.redact("Could not initialize receipt journal: \(error.localizedDescription)")
		}
		self.receiptJournal = journal
		self.desktopDriver = MacOSDesktopDriver(bridge: desktopBridge, stateMachine: stateMachine, journal: receiptJournal)

		if let initError {
			self.lastError = initError
		}
		self.ipcRouter = OutpostControlRouter(
			stateMachine: stateMachine,
			desktopBridge: desktopBridge,
			desktopDriver: desktopDriver,
			streamHub: streamHub,
			receiptJournal: receiptJournal,
			onStateChanged: { [weak self] in
				Task { @MainActor [weak self] in
					self?.refreshPublishedState()
				}
			},
			onPauseChanged: { [weak self] paused in
				Task { @MainActor [weak self] in
					self?.isPaused = paused
					self?.refreshPublishedState()
				}
			},
			onError: { [weak self] message in
				Task { @MainActor [weak self] in
					self?.lastError = message
				}
			},
			readClipboard: {
				if Thread.isMainThread {
					return NSPasteboard.general.string(forType: .string) ?? ""
				}
				return DispatchQueue.main.sync {
					NSPasteboard.general.string(forType: .string) ?? ""
				}
			}
		)

		startIPCServer()
		installSystemObservers()
		refreshPublishedState()

		if loadedConfig != nil {
			startEngineIfConfigured()
		}

		permissionTimer = Timer.scheduledTimer(withTimeInterval: 5.0, repeats: true) { [weak self] _ in
			Task { @MainActor [weak self] in
				self?.refreshPermissions()
			}
		}
	}

	deinit {
		permissionTimer?.invalidate()
		stateMachine.wakeControlWaiters()
		ipcServer?.stop()
		engineProcess?.terminate()
	}

	// MARK: - Pairing & Lifecycle

	func clearError() {
		lastError = nil
		errorField = nil
	}

	@discardableResult
	func pair(origin: String, name: String, userBearerToken: String, grantedRoots: [String]) async -> Bool {
		guard !isPairing else { return false }
		if let existing = config {
			let err = PairingError.alreadyPairedLocally(name: existing.name)
			lastError = err.localizedDescription
			errorField = err.highlightedField
			return false
		}
		isPairing = true
		lastError = nil
		errorField = nil
		defer { isPairing = false }
		do {
			let newConfig = try await pairingClient.pairNewOutpost(
				origin: origin,
				name: name,
				userBearerToken: userBearerToken,
				grantedRoots: grantedRoots
			)
			try configStore.save(newConfig)
			config = newConfig
			stateMachine.setConfig(newConfig)
			refreshPublishedState()
			startEngineIfConfigured()
			return true
		} catch let pairingError as PairingError {
			lastError = SecretRedactor.redact(pairingError.localizedDescription)
			errorField = pairingError.highlightedField
			return false
		} catch {
			lastError = SecretRedactor.redact("Pairing failed: \(error.localizedDescription)")
			errorField = nil
			return false
		}
	}

	@discardableResult
	func pairWithDeviceToken(origin: String, outpostId: String, name: String, deviceToken: String, grantedRoots: [String]) -> Bool {
		guard !isPairing else { return false }
		if let existing = config {
			let err = PairingError.alreadyPairedLocally(name: existing.name)
			lastError = err.localizedDescription
			errorField = err.highlightedField
			return false
		}
		isPairing = true
		lastError = nil
		errorField = nil
		defer { isPairing = false }
		do {
			let newConfig = try pairingClient.pairWithExistingToken(
				origin: origin,
				outpostId: outpostId,
				name: name,
				deviceToken: deviceToken,
				grantedRoots: grantedRoots
			)
			try configStore.save(newConfig)
			config = newConfig
			stateMachine.setConfig(newConfig)
			refreshPublishedState()
			startEngineIfConfigured()
			return true
		} catch let pairingError as PairingError {
			lastError = SecretRedactor.redact(pairingError.localizedDescription)
			errorField = pairingError.highlightedField
			return false
		} catch {
			lastError = SecretRedactor.redact("Pairing failed: \(error.localizedDescription)")
			errorField = nil
			return false
		}
	}

	func disconnect(userBearerToken: String? = nil) async {
		lastError = nil
		let plan = desktopBridge.leaseManager.userTakeoverOrPause(pause: true)
		desktopBridge.applyReleasePlan(plan)
		await streamHub.stopAll()
		stopEngine()
		if let current = config {
			do {
				try await pairingClient.unpairOutpost(
					origin: current.pimOrigin,
					outpostId: current.outpostId,
					userBearerToken: userBearerToken
				)
			} catch {
				lastError = SecretRedactor.redact("Disconnect warning: \(error.localizedDescription)")
			}
			try? configStore.delete()
		}
		config = nil
		isPaused = false
		stateMachine.setPaused(false)
		stateMachine.setConfig(nil)
		refreshPublishedState()
	}

	// MARK: - Control Actions

	func togglePause() {
		isPaused.toggle()
		stateMachine.setPaused(isPaused)
		if isPaused {
			let plan = desktopBridge.leaseManager.userTakeoverOrPause(pause: true)
			desktopBridge.applyReleasePlan(plan)
			let hub = self.streamHub
			Task { await hub.stopAll() }
		} else {
			_ = desktopBridge.leaseManager.resumeFromPause()
		}
		refreshPublishedState()
	}

	func stopCurrentTask() {
		if let router = ipcRouter {
			_ = router.stopCurrentTasks(reason: "Stopped by user from menu bar")
		} else {
			let plan = desktopBridge.leaseManager.userTakeoverOrPause(pause: isPaused)
			desktopBridge.applyReleasePlan(plan)
			let result = stateMachine.requestStopAllTasks()
			for task in result.stoppedTasks {
				do {
					try receiptJournal?.finish(
						operationId: task.taskId,
						state: .failed,
						outcome: "Stopped by user from menu bar"
					)
				} catch {
					lastError = SecretRedactor.redact("Could not update receipt journal: \(error.localizedDescription)")
				}
			}
		}
		refreshPublishedState()
	}

	func addGrantedFolder() {
		guard var current = config else { return }
		let panel = NSOpenPanel()
		panel.canChooseDirectories = true
		panel.canChooseFiles = false
		panel.allowsMultipleSelection = false
		panel.prompt = "Grant Folder"
		panel.message = "Choose a folder that Pim agents may access on this Mac. Your home directory is never exported automatically."
		if panel.runModal() == .OK, let url = panel.url {
			let chosen = url.standardizedFileURL.path
			if OutpostConfiguration.isDisallowedAutoRoot(chosen) {
				lastError = "Refused to export the entire home directory or filesystem root. Choose a specific subfolder instead."
				return
			}
			if !current.grantedRoots.contains(chosen) {
				current.grantedRoots.append(chosen)
				saveUpdatedConfig(current)
			}
		}
	}

	func removeGrantedFolder(_ folder: String) {
		guard var current = config else { return }
		current.grantedRoots.removeAll { $0 == folder }
		saveUpdatedConfig(current)
	}

	func chooseCodingProjectsFolder() {
		guard var current = config else { return }
		let panel = NSOpenPanel()
		panel.canChooseDirectories = true
		panel.canChooseFiles = false
		panel.canCreateDirectories = true
		panel.allowsMultipleSelection = false
		panel.prompt = "Choose Folder"
		panel.message = "Choose the visible folder where new Pim coding threads create per-thread Git worktrees. Existing sessions stay where they are."
		if panel.runModal() == .OK, let url = panel.url {
			let chosen = url.standardizedFileURL.path
			if let problem = OutpostConfiguration.codingProjectsDirProblem(chosen) {
				lastError = problem
				return
			}
			current.codingProjectsDir = chosen
			saveUpdatedConfig(current)
			startEngineIfConfigured()
		}
	}

	func resetCodingProjectsFolder() {
		guard var current = config else { return }
		current.codingProjectsDir = nil
		saveUpdatedConfig(current)
		startEngineIfConfigured()
	}

	func setCapability(_ capability: OutpostCapability, enabled: Bool) {
		guard var current = config else { return }
		if enabled {
			current.enabledCapabilities.insert(capability)
			stateMachine.restoreLocalGrant(capability)
		} else {
			current.enabledCapabilities.remove(capability)
			stateMachine.revokeLocally(capability)
		}
		saveUpdatedConfig(current)
	}

	func setHeadless(_ headless: Bool) {
		guard var current = config else { return }
		current.headless = headless
		saveUpdatedConfig(current)
	}

	func refreshPermissions() {
		let snap = PermissionInspector.snapshot()
		permissions = snap
		stateMachine.updatePermissions(snap)
		refreshPublishedState()
	}

	func requestScreenRecordingPermission() {
		PermissionInspector.requestScreenRecordingAccess()
		refreshPermissions()
	}

	func requestAccessibilityPermission() {
		_ = PermissionInspector.hasAccessibilityAccess(prompt: true)
		refreshPermissions()
	}

	func requestAppManagementPermission() {
		_ = PermissionInspector.requestAppManagementAccess()
		refreshPermissions()
	}

	func openSystemSettings(_ url: URL) {
		NSWorkspace.shared.open(url)
	}

	func openPimInBrowser() {
		guard let origin = config?.pimOrigin, let url = URL(string: origin) else { return }
		NSWorkspace.shared.open(url)
	}

	func quit() {
		let hub = self.streamHub
		Task { await hub.stopAll() }
		stopEngine()
		stateMachine.wakeControlWaiters()
		ipcServer?.stop()
		NSApplication.shared.terminate(nil)
	}

	// MARK: - Internal Supervision & IPC

	private func saveUpdatedConfig(_ updated: OutpostConfiguration) {
		do {
			try configStore.save(updated)
			config = updated
			stateMachine.setConfig(updated)
			refreshPublishedState()
		} catch {
			lastError = "Could not save settings: \(error.localizedDescription)"
		}
	}

	private func refreshPublishedState() {
		status = stateMachine.status()
		capabilities = stateMachine.capabilityAdvertisement()
		activeTasks = stateMachine.activeTasks
		activeTask = activeTasks.last
		recentReceipts = receiptJournal?.recent(limit: 50) ?? []
	}

	private static func ensureDirectories(appSupportDir: String, runDir: String) -> String? {
		let fm = FileManager.default
		do {
			try fm.createDirectory(atPath: appSupportDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
			try fm.createDirectory(atPath: runDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
		} catch {
			return SecretRedactor.redact("Could not create Outpost state directory: \(error.localizedDescription)")
		}
		if Darwin.chmod(appSupportDir, 0o700) != 0 {
			return "Could not secure Outpost state directory permissions (errno \(errno))."
		}
		if Darwin.chmod(runDir, 0o700) != 0 {
			return "Could not secure Outpost run directory permissions (errno \(errno))."
		}
		return nil
	}

	private func startIPCServer() {
		guard let router = self.ipcRouter else { return }
		if let dirErr = Self.ensureDirectories(appSupportDir: appSupportDir, runDir: runDir) {
			lastError = dirErr
		}
		let server = LocalIPCServer(socketPath: socketPath) { request, peer in
			router.handle(request, peer: peer)
		}
		do {
			try server.start()
			self.ipcServer = server
		} catch {
			lastError = "Local IPC failed to start: \(error.localizedDescription)"
		}
	}

	private func installSystemObservers() {
		let ws = NSWorkspace.shared.notificationCenter
		workspaceObservers.append(ws.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: .main) { [weak self] _ in
			Task { @MainActor [weak self] in
				guard let self else { return }
				self.desktopBridge.applyReleasePlan(self.desktopBridge.leaseManager.userTakeoverOrPause(pause: self.isPaused))
				await self.streamHub.stopAll()
				self.stateMachine.setSleeping(true)
				self.refreshPublishedState()
			}
		})
		workspaceObservers.append(ws.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
			Task { @MainActor [weak self] in
				self?.stateMachine.setSleeping(false)
				self?.refreshPublishedState()
			}
		})
		workspaceObservers.append(ws.addObserver(forName: NSWorkspace.sessionDidResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
			Task { @MainActor [weak self] in
				guard let self else { return }
				self.desktopBridge.applyReleasePlan(self.desktopBridge.leaseManager.userTakeoverOrPause(pause: self.isPaused))
				await self.streamHub.stopAll()
				self.stateMachine.setLoggedOut(true)
				self.refreshPublishedState()
			}
		})
		workspaceObservers.append(ws.addObserver(forName: NSWorkspace.sessionDidBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
			Task { @MainActor [weak self] in
				self?.stateMachine.setLoggedOut(false)
				self?.refreshPublishedState()
			}
		})

		let dist = DistributedNotificationCenter.default()
		distributedObservers.append(dist.addObserver(forName: Notification.Name("com.apple.screenIsLocked"), object: nil, queue: .main) { [weak self] _ in
			Task { @MainActor [weak self] in
				guard let self else { return }
				self.desktopBridge.applyReleasePlan(self.desktopBridge.leaseManager.userTakeoverOrPause(pause: self.isPaused))
				await self.streamHub.stopAll()
				self.stateMachine.setScreenLocked(true)
				self.refreshPublishedState()
			}
		})
		distributedObservers.append(dist.addObserver(forName: Notification.Name("com.apple.screenIsUnlocked"), object: nil, queue: .main) { [weak self] _ in
			Task { @MainActor [weak self] in
				self?.stateMachine.setScreenLocked(false)
				self?.refreshPublishedState()
			}
		})
	}

	private func startEngineIfConfigured() {
		guard let cfg = config else { return }
		stopEngine()

		guard let nodePath = resolveNodeBinary(), let engineScript = resolveEngineScript() else {
			lastError = "Node.js 22.18+ or bundled Outpost engine script was not found. See packaging documentation."
			return
		}

		// Read the device credential strictly in-process from Keychain and pass it once over an
		// inherited stdin pipe (never argv, never env, never a file, never local IPC or helper CLI).
		let token: String
		do {
			guard let loaded = try secretStore.load(account: cfg.outpostId), !loaded.isEmpty else {
				lastError = "No outpost credential stored in Keychain."
				return
			}
			token = loaded
		} catch {
			lastError = SecretRedactor.redact("Could not load credential from Keychain: \(error.localizedDescription)")
			return
		}

		var bootstrapPayload: [String: Any] = [
			"outpostId": cfg.outpostId,
			"origin": cfg.pimOrigin,
			"token": token,
			"grantedRoots": cfg.grantedRoots,
			"codingProjectsDir": cfg.effectiveCodingProjectsDir(),
		]
		if let helperBin = resolveHelperBinary() {
			bootstrapPayload["helperBin"] = helperBin
		}
		guard let bootstrapData = try? JSONSerialization.data(withJSONObject: bootstrapPayload) else {
			lastError = "Could not serialize Outpost bootstrap payload."
			return
		}

		let process = Process()
		process.executableURL = URL(fileURLWithPath: nodePath)
		var args = [engineScript, "--url", cfg.pimOrigin, "--ipc-socket", socketPath, "--credential-stdin", "--coding-root", cfg.effectiveCodingProjectsDir()]
		if cfg.headless {
			args.append("--headless")
		}
		if let primaryRoot = cfg.grantedRoots.first {
			args += ["--root", primaryRoot]
		}
		process.arguments = args

		var env = ProcessInfo.processInfo.environment
		for key in [
			"PIM_COMPUTER_TOKEN",
			"PIM_COMPUTER_TOKEN_FILE",
			"PIM_MACOS_HELPER_BIN",
			"PIM_OUTPOST_IPC_SOCKET",
			"PIM_KEYCHAIN_ACCOUNT",
		] {
			env.removeValue(forKey: key)
		}
		process.environment = env

		let credPipe = Pipe()
		process.standardInput = credPipe
		process.terminationHandler = { [weak self] terminated in
			let terminatedPid = terminated.processIdentifier
			Task { @MainActor [weak self] in
				guard let self, self.engineProcess?.processIdentifier == terminatedPid else { return }
				self.engineProcess = nil
				self.engineRunning = false
				self.stateMachine.setConnected(false)
				self.ipcRouter?.clearTasksAfterDisconnect(outcome: "Outpost engine exited before completion; outcome unknown")
				self.refreshPublishedState()
			}
		}

		do {
			stateMachine.setConnecting(true)
			try process.run()
			var payloadWithNewline = bootstrapData
			payloadWithNewline.append(0x0A)
			credPipe.fileHandleForWriting.write(payloadWithNewline)
			try? credPipe.fileHandleForWriting.close()
			engineProcess = process
			engineRunning = true
			refreshPublishedState()
		} catch {
			try? credPipe.fileHandleForWriting.close()
			lastError = SecretRedactor.redact("Failed to start Outpost engine: \(error.localizedDescription)")
		}
	}

	private func stopEngine() {
		let proc = engineProcess
		engineProcess = nil
		engineRunning = false
		if let proc, proc.isRunning {
			proc.terminate()
		}
	}

	private func resolveNodeBinary() -> String? {
		let fm = FileManager.default
		if let resourceURL = Bundle.main.resourceURL {
			let bundled = resourceURL.appendingPathComponent("node/bin/node").path
			if fm.isExecutableFile(atPath: bundled) { return bundled }
		}
		for candidate in ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"] {
			if fm.isExecutableFile(atPath: candidate) { return candidate }
		}
		return nil
	}

	private func resolveEngineScript() -> String? {
		let fm = FileManager.default
		if let resourceURL = Bundle.main.resourceURL {
			let bundled = resourceURL.appendingPathComponent("engine/pim-computer.ts").path
			if fm.fileExists(atPath: bundled) { return bundled }
		}
		if let envPath = ProcessInfo.processInfo.environment["PIM_ENGINE_SCRIPT"], fm.fileExists(atPath: envPath) {
			return envPath
		}
		return nil
	}

	private func resolveHelperBinary() -> String? {
		let fm = FileManager.default
		if let execDir = Bundle.main.executableURL?.deletingLastPathComponent() {
			let sibling = execDir.appendingPathComponent("pim-outpost-helper").path
			if fm.isExecutableFile(atPath: sibling) { return sibling }
		}
		return nil
	}
}
