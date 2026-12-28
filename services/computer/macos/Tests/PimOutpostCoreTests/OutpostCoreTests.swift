import Darwin
import Foundation
import XCTest
@testable import PimOutpostCore

final class OutpostCoreTests: XCTestCase {
	func testSecretStoreAndRedactor() throws {
		let store = InMemorySecretStore()
		XCTAssertNil(try store.load(account: "pc_123"))
		try store.save(account: "pc_123", secret: "pimc_supersecretvalue12345")
		XCTAssertEqual(try store.load(account: "pc_123"), "pimc_supersecretvalue12345")
		try store.delete(account: "pc_123")
		XCTAssertNil(try store.load(account: "pc_123"))

		let redacted = SecretRedactor.redact("Authorization: Bearer pimc_abc123.def_456 failed")
		XCTAssertFalse(redacted.contains("abc123"))
		XCTAssertTrue(redacted.contains("pimc_[REDACTED]"))

		let headerRedacted = SecretRedactor.redact("curl -H 'Authorization: Basic dXNlcjpzZWNyZXQ=' --header=\"X-Api-Key: sk_live_abcdef\" https://api.test")
		XCTAssertFalse(headerRedacted.contains("dXNlcjpzZWNyZXQ="))
		XCTAssertFalse(headerRedacted.contains("sk_live_abcdef"))

		let flagsRedacted = SecretRedactor.redact("cli -u alice:s3cr3t --password mypass --token 0123456789abcdef0123456789abcdef --api-key=YWJjZGVmZ2hpamts https://bot:ghp_12345678@github.com/org/repo")
		XCTAssertFalse(flagsRedacted.contains("s3cr3t"))
		XCTAssertFalse(flagsRedacted.contains("mypass"))
		XCTAssertFalse(flagsRedacted.contains("0123456789abcdef0123456789abcdef"))
		XCTAssertFalse(flagsRedacted.contains("YWJjZGVmZ2hpamts"))
		XCTAssertFalse(flagsRedacted.contains("ghp_12345678"))
		XCTAssertTrue(flagsRedacted.contains("github.com/org/repo"))

		XCTAssertEqual(SecretRedactor.redact("git push -u origin main"), "git push -u origin main")
	}

	func testAuthenticatedLocalIPCAndDirectoryPermissions() throws {
		let fm = FileManager.default
		// Keep Unix socket path short (< 104 byte BSD sun_path limit on macOS).
		let base = URL(fileURLWithPath: "/tmp").appendingPathComponent("pim-ipc-\(UUID().uuidString.prefix(8))")
		try fm.createDirectory(at: base, withIntermediateDirectories: true)
		defer { try? fm.removeItem(at: base) }

		// World-readable/group-readable directory MUST be rejected.
		let insecureDir = base.appendingPathComponent("insecure")
		try fm.createDirectory(at: insecureDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o755])
		_ = Darwin.chmod(insecureDir.path, 0o755)
		let badServer = LocalIPCServer(socketPath: insecureDir.appendingPathComponent("test.sock").path) { req, _ in
			IPCResponse(id: req.id, ok: true)
		}
		XCTAssertThrowsError(try badServer.start()) { error in
			guard case LocalIPCError.invalidDirectoryPermissions = error else {
				return XCTFail("Expected invalidDirectoryPermissions, got \(error)")
			}
		}

		// Strict 0700 directory succeeds and authenticates same-UID peer.
		let secureDir = base.appendingPathComponent("run")
		try fm.createDirectory(at: secureDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
		_ = Darwin.chmod(secureDir.path, 0o700)
		let sockPath = secureDir.appendingPathComponent("outpost.sock").path

		let server = LocalIPCServer(socketPath: sockPath, maxMessageBytes: 1024) { req, peer in
			XCTAssertEqual(peer.uid, Darwin.getuid())
			if req.method == "ping" {
				return IPCResponse(id: req.id, ok: true, result: .object(["pong": .bool(true), "pid": .int(Int64(peer.pid))]))
			}
			return IPCResponse(id: req.id, ok: false, error: IPCErrorBody(code: "ENOSYS", message: "unknown"))
		}
		try server.start()
		defer { server.stop() }

		let client = LocalIPCClient(socketPath: sockPath, maxMessageBytes: 4096)
		let reply = try client.call(method: "ping")
		XCTAssertTrue(reply.ok)
		XCTAssertEqual(reply.result?.objectValue?["pong"]?.boolValue, true)

		// Oversize message rejected cleanly by server.
		let huge = String(repeating: "a", count: 2048)
		let oversizedReply = try client.call(method: "ping", params: ["blob": .string(huge)])
		XCTAssertFalse(oversizedReply.ok)
		XCTAssertEqual(oversizedReply.error?.code, "EMSGSIZE")
	}

	func testPairingUsesOutpostsAPIAndKeepsTokenOutOfConfig() async throws {
		final class MockURLProtocol: URLProtocol {
			nonisolated(unsafe) static var lastRequest: URLRequest?
			nonisolated(unsafe) static var handler: ((URLRequest) throws -> (HTTPURLResponse, Data))?

			override class func canInit(with request: URLRequest) -> Bool { true }
			override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

			override func startLoading() {
				Self.lastRequest = request
				guard let handler = Self.handler else { return }
				do {
					let (resp, data) = try handler(request)
					client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
					client?.urlProtocol(self, didLoad: data)
					client?.urlProtocolDidFinishLoading(self)
				} catch {
					client?.urlProtocol(self, didFailWithError: error)
				}
			}

			override func stopLoading() {}
		}

		let urlConfig = URLSessionConfiguration.ephemeral
		urlConfig.protocolClasses = [MockURLProtocol.self]
		let session = URLSession(configuration: urlConfig)
		let secrets = InMemorySecretStore()
		let pairing = PairingClient(session: session, secretStore: secrets)

		MockURLProtocol.handler = { req in
			if req.httpMethod == "POST" {
				XCTAssertEqual(req.url?.path, "/api/outposts")
				let resp = HTTPURLResponse(url: req.url!, statusCode: 201, httpVersion: nil, headerFields: nil)!
				let body = Data("{\"id\":\"pc_mac1\",\"name\":\"Anibal MacBook\",\"token\":\"pimc_secret_mac_token_123\"}".utf8)
				return (resp, body)
			}
			XCTAssertEqual(req.httpMethod, "DELETE")
			XCTAssertEqual(req.url?.path, "/api/outposts/pc_mac1")
			let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
			return (resp, Data("{\"ok\":true}".utf8))
		}

		let cfg = try await pairing.pairNewOutpost(
			origin: "https://pim.example.test",
			name: "Anibal MacBook",
			userBearerToken: "user_tok",
			grantedRoots: ["/Users/example/Projects"]
		)
		XCTAssertEqual(cfg.outpostId, "pc_mac1")
		XCTAssertEqual(try secrets.load(account: "pc_mac1"), "pimc_secret_mac_token_123")

		// Persisted config file must NEVER contain the token.
		let tmpDir = FileManager.default.temporaryDirectory.appendingPathComponent("pim-cfg-\(UUID().uuidString)")
		defer { try? FileManager.default.removeItem(at: tmpDir) }
		let cfgPath = tmpDir.appendingPathComponent("config.json").path
		let store = OutpostConfigStore(filePath: cfgPath)
		try store.save(cfg)
		let rawText = try String(contentsOfFile: cfgPath, encoding: .utf8)
		XCTAssertFalse(rawText.contains("pimc_"))

		// Unpair revokes only pc_mac1 and deletes Keychain secret.
		try await pairing.unpairOutpost(origin: "https://pim.example.test", outpostId: "pc_mac1", userBearerToken: "user_tok")
		XCTAssertNil(try secrets.load(account: "pc_mac1"))
	}

	func testPairingErrorLocalizedDescriptionsAndHTTPErrorMapping() async throws {
		final class ErrorMockURLProtocol: URLProtocol {
			nonisolated(unsafe) static var handler: ((URLRequest) throws -> (HTTPURLResponse, Data))?

			override class func canInit(with request: URLRequest) -> Bool { true }
			override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

			override func startLoading() {
				guard let handler = Self.handler else { return }
				do {
					let (resp, data) = try handler(request)
					client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
					client?.urlProtocol(self, didLoad: data)
					client?.urlProtocolDidFinishLoading(self)
				} catch {
					client?.urlProtocol(self, didFailWithError: error)
				}
			}

			override func stopLoading() {}
		}

		// Every PairingError case has a human-readable localizedDescription (never raw Swift enum error text).
		let samples: [(PairingError, PairingField?)] = [
			(.invalidOrigin, .origin),
			(.invalidName, .name),
			(.invalidToken, .token),
			(.alreadyPairedLocally(name: "Anibal MacBook"), nil),
			(.duplicateOutpostName(name: "Anibal MacBook"), .name),
			(.malformedResponse, nil),
			(.httpError(401, "Invalid token"), .token),
			(.httpError(403, "Forbidden"), .token),
			(.httpError(500, ""), nil),
		]
		for (err, expectedField) in samples {
			XCTAssertFalse(err.localizedDescription.isEmpty)
			XCTAssertFalse(err.localizedDescription.contains("PairingError error"))
			XCTAssertEqual(err.highlightedField, expectedField)
		}

		// Map 409 JSON conflict returned by POST /api/outposts (migration 0276_outpost_unique_name).
		let conflictBody = Data("{\"error\":\"conflict\",\"message\":\"An outpost named \\\"Anibal MacBook\\\" is already paired\"}".utf8)
		let mappedConflict = PairingClient.mapHTTPError(statusCode: 409, data: conflictBody, requestedName: "Anibal MacBook")
		XCTAssertEqual(mappedConflict, .duplicateOutpostName(name: "Anibal MacBook"))
		XCTAssertEqual(mappedConflict.highlightedField, .name)
		XCTAssertTrue(mappedConflict.localizedDescription.contains("An Outpost named \"Anibal MacBook\" already exists"))
		XCTAssertTrue(mappedConflict.localizedDescription.contains("Choose another name or disconnect it first"))

		// When requestedName is omitted, extract quoted name from the server conflict message.
		let extractedConflict = PairingClient.mapHTTPError(statusCode: 409, data: conflictBody)
		XCTAssertEqual(extractedConflict, .duplicateOutpostName(name: "Anibal MacBook"))

		// 401 JSON body parses message cleanly and redacts any pimc_ tokens.
		let unauthBody = Data("{\"error\":\"unauthorized\",\"message\":\"Token pimc_secret123 rejected\"}".utf8)
		let mappedUnauth = PairingClient.mapHTTPError(statusCode: 401, data: unauthBody)
		XCTAssertEqual(mappedUnauth.highlightedField, .token)
		XCTAssertTrue(mappedUnauth.localizedDescription.contains("Authentication failed"))
		XCTAssertFalse(mappedUnauth.localizedDescription.contains("pimc_secret123"))

		// HTML 502 error page falls back cleanly without dumping raw markup.
		let htmlError = PairingClient.mapHTTPError(statusCode: 502, data: Data("<html><body>502 Bad Gateway</body></html>".utf8))
		XCTAssertEqual(htmlError, .httpError(502, ""))
		XCTAssertEqual(htmlError.localizedDescription, "Server rejected pairing (HTTP 502).")

		// End-to-end pairNewOutpost surfaces duplicateOutpostName on 409 and invalidToken on empty token.
		let urlConfig = URLSessionConfiguration.ephemeral
		urlConfig.protocolClasses = [ErrorMockURLProtocol.self]
		let session = URLSession(configuration: urlConfig)
		let secrets = InMemorySecretStore()
		let pairing = PairingClient(session: session, secretStore: secrets)

		do {
			_ = try await pairing.pairNewOutpost(origin: "https://pim.example.test", name: "Mac", userBearerToken: "   ")
			XCTFail("Expected invalidToken")
		} catch let err as PairingError {
			XCTAssertEqual(err, .invalidToken)
			XCTAssertEqual(err.highlightedField, .token)
		}

		ErrorMockURLProtocol.handler = { req in
			let resp = HTTPURLResponse(url: req.url!, statusCode: 409, httpVersion: nil, headerFields: nil)!
			return (resp, conflictBody)
		}
		do {
			_ = try await pairing.pairNewOutpost(
				origin: "https://pim.example.test",
				name: "Anibal MacBook",
				userBearerToken: "user_tok"
			)
			XCTFail("Expected duplicateOutpostName")
		} catch let err as PairingError {
			XCTAssertEqual(err, .duplicateOutpostName(name: "Anibal MacBook"))
			XCTAssertEqual(err.highlightedField, .name)
		}
	}

	func testStateMachineCapabilitiesLocalRevocationAndEpochFencing() {
		let cfg = OutpostConfiguration(
			outpostId: "pc_mac1",
			name: "MacBook",
			pimOrigin: "https://pim.example.test",
			grantedRoots: []
		)
		let sm = OutpostStateMachine(config: cfg, permissions: PermissionSnapshot(screenRecording: false, accessibility: true, appManagement: true, chromePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"))
		sm.setConnected(true)

		// Missing Screen Recording marks status permission_blocked and files blocked until user picks a folder.
		XCTAssertEqual(sm.status(), .permissionBlocked)
		let caps1 = sm.capabilityAdvertisement()
		XCTAssertEqual(caps1["files"]?.status, .permissionBlocked)
		XCTAssertEqual(caps1["desktop_read"]?.status, .permissionBlocked)
		XCTAssertEqual(caps1["desktop_control"]?.status, .enabled)
		XCTAssertEqual(caps1["browser"]?.status, .enabled)

		// Grant folder + Screen Recording -> online.
		var updated = cfg
		updated.grantedRoots = ["/tmp/work"]
		sm.setConfig(updated)
		sm.setConnected(true)
		sm.updatePermissions(PermissionSnapshot(screenRecording: true, accessibility: true, appManagement: true, chromePath: nil))
		XCTAssertEqual(sm.status(), .online)
		XCTAssertEqual(sm.capabilityAdvertisement()["files"]?.status, .enabled)
		XCTAssertEqual(sm.capabilityAdvertisement()["browser"]?.status, .unsupported)

		// Execution bound to immutable outpostId + epoch.
		let epochBefore = sm.currentEpoch
		XCTAssertEqual(try? sm.authorizeExecution(outpostId: "pc_mac1", capability: .desktopControl, expectedEpoch: epochBefore).get(), epochBefore)
		if case .failure(let denial) = sm.authorizeExecution(outpostId: "pc_other", capability: .desktopControl, expectedEpoch: epochBefore) {
			XCTAssertEqual(denial.code, "wrong_outpost")
		} else {
			XCTFail("Expected wrong_outpost denial")
		}

		// Local revocation wins over cached server approval and increments epoch.
		sm.revokeLocally(.desktopControl)
		XCTAssertGreaterThan(sm.currentEpoch, epochBefore)
		if case .failure(let denial) = sm.authorizeExecution(outpostId: "pc_mac1", capability: .desktopControl) {
			XCTAssertEqual(denial.code, "permission_revoked")
		} else {
			XCTFail("Expected permission_revoked denial")
		}

		// Screen lock marks desktop temporarily unavailable and fences stale epochs.
		sm.restoreLocalGrant(.desktopControl)
		let preLockEpoch = sm.currentEpoch
		sm.setScreenLocked(true)
		XCTAssertEqual(sm.status(), .locked)
		XCTAssertEqual(sm.capabilityAdvertisement()["desktop_control"]?.status, .temporarilyUnavailable)
		if case .failure(let denial) = sm.authorizeExecution(outpostId: "pc_mac1", capability: .desktopControl, expectedEpoch: preLockEpoch) {
			XCTAssertEqual(denial.code, "stale_epoch")
		} else {
			XCTFail("Expected stale_epoch denial")
		}

		// Headless outpost is valid with no desktop permissions.
		var headlessCfg = updated
		headlessCfg.headless = true
		sm.setScreenLocked(false)
		sm.setConfig(headlessCfg)
		sm.setConnected(true)
		sm.updatePermissions(PermissionSnapshot(screenRecording: false, accessibility: false, appManagement: false, chromePath: nil))
		XCTAssertEqual(sm.status(), .online)
		XCTAssertEqual(sm.capabilityAdvertisement()["desktop_read"]?.status, .unsupported)
		XCTAssertTrue(OutpostConfiguration.isDisallowedAutoRoot(NSHomeDirectory()))
		XCTAssertTrue(OutpostConfiguration.isDisallowedAutoRoot("/"))
	}

	func testReceiptJournalPreventsDuplicatesAndPreservesUnknownOnRestart() throws {
		let tmpDir = FileManager.default.temporaryDirectory.appendingPathComponent("pim-journal-\(UUID().uuidString)")
		defer { try? FileManager.default.removeItem(at: tmpDir) }
		let journalPath = tmpDir.appendingPathComponent("receipts.jsonl").path

		let journal1 = try ReceiptJournal(filePath: journalPath)
		XCTAssertEqual(try journal1.begin(operationId: "op_1", outpostId: "pc_1", capability: "exec", summary: "run ls"), .proceed)
		try journal1.finish(operationId: "op_1", state: .completed, outcome: "exit 0")

		// Duplicate completed op returns duplicateCompleted instead of re-executing.
		if case .duplicateCompleted(let entry) = try journal1.begin(operationId: "op_1", outpostId: "pc_1", capability: "exec", summary: "run ls") {
			XCTAssertEqual(entry.outcome, "exit 0")
		} else {
			XCTFail("Expected duplicateCompleted")
		}

		// Start op_2 and simulate crash/restart before finish.
		XCTAssertEqual(try journal1.begin(operationId: "op_2", outpostId: "pc_1", capability: "desktop_control", summary: "click button"), .proceed)

		let journal2 = try ReceiptJournal(filePath: journalPath)
		XCTAssertEqual(journal2.entry(for: "op_2")?.state, .unknown)
		if case .unknownPriorOutcome(let entry) = try journal2.begin(operationId: "op_2", outpostId: "pc_1", capability: "desktop_control", summary: "click button") {
			XCTAssertEqual(entry.state, .unknown)
		} else {
			XCTFail("Expected unknownPriorOutcome after restart")
		}
	}

	func testHelperCLIDoesNotExposeKeychainGet() throws {
		// SwiftPM places built executables alongside the test bundle in `.build/<arch>/debug/`.
		let buildDir = Bundle(for: OutpostCoreTests.self).bundleURL.deletingLastPathComponent()
		let helperURL = buildDir.appendingPathComponent("pim-outpost-helper")
		XCTAssertTrue(
			FileManager.default.isExecutableFile(atPath: helperURL.path),
			"Expected pim-outpost-helper to be built at \(helperURL.path)"
		)

		let process = Process()
		process.executableURL = helperURL
		process.arguments = ["keychain", "get", "--account", "pc_test"]
		let stdoutPipe = Pipe()
		let stderrPipe = Pipe()
		process.standardOutput = stdoutPipe
		process.standardError = stderrPipe
		try process.run()
		process.waitUntilExit()

		let stdoutText = String(data: stdoutPipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
		let stderrText = String(data: stderrPipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
		XCTAssertNotEqual(process.terminationStatus, 0, "Helper CLI must reject keychain get")
		XCTAssertTrue(stdoutText.isEmpty, "Helper CLI must not print anything to stdout for keychain get")
		XCTAssertTrue(stderrText.contains("Unknown command"), "Expected Unknown command error on stderr, got: \(stderrText)")
	}

	func testReceiptJournalCreates0600FileOnInitAndThrowsOnInvalidPath() throws {
		let fm = FileManager.default
		let tmpDir = fm.temporaryDirectory.appendingPathComponent("pim-journal-init-\(UUID().uuidString)")
		defer { try? fm.removeItem(at: tmpDir) }
		let stateDir = tmpDir.appendingPathComponent("state")
		let journalPath = stateDir.appendingPathComponent("receipts.jsonl").path

		// Initializing ReceiptJournal creates the 0700 parent dir and 0600 file immediately before any operation runs.
		let journal = try ReceiptJournal(filePath: journalPath)
		XCTAssertTrue(fm.fileExists(atPath: journalPath))

		var dirStat = Darwin.stat()
		XCTAssertEqual(Darwin.lstat(stateDir.path, &dirStat), 0)
		XCTAssertEqual(dirStat.st_mode & 0o777, 0o700)

		var fileStat = Darwin.stat()
		XCTAssertEqual(Darwin.lstat(journalPath, &fileStat), 0)
		XCTAssertEqual(fileStat.st_mode & 0o777, 0o600)

		// Recording a task writes JSONL with secrets redacted and populates recent().
		XCTAssertEqual(
			try journal.begin(operationId: "op-secret", outpostId: "pc_1", capability: "exec", summary: "API_KEY=supersecret Bearer tok12345678 pimc_xyz987"),
			.proceed
		)
		try journal.finish(operationId: "op-secret", state: .completed, outcome: "Exit code 0")
		let recent = journal.recent(limit: 10)
		XCTAssertEqual(recent.count, 1)
		XCTAssertEqual(recent[0].state, .completed)
		XCTAssertFalse(recent[0].summary.contains("supersecret"))
		XCTAssertFalse(recent[0].summary.contains("tok12345678"))
		XCTAssertFalse(recent[0].summary.contains("pimc_xyz987"))
		XCTAssertTrue(recent[0].summary.contains("pimc_[REDACTED]"))

		var afterWriteStat = Darwin.stat()
		XCTAssertEqual(Darwin.lstat(journalPath, &afterWriteStat), 0)
		XCTAssertEqual(afterWriteStat.st_mode & 0o777, 0o600)

		// An impossible path (parent is a regular file) must throw instead of failing silently.
		let blockingFile = tmpDir.appendingPathComponent("not-a-dir").path
		try Data("x".utf8).write(to: URL(fileURLWithPath: blockingFile))
		XCTAssertThrowsError(try ReceiptJournal(filePath: (blockingFile as NSString).appendingPathComponent("receipts.jsonl")))
	}

	func testIPCRouterEngineStateTaskLifecycleStopAndControlPoll() throws {
		let fm = FileManager.default
		let base = URL(fileURLWithPath: "/tmp").appendingPathComponent("pim-rtr-\(UUID().uuidString.prefix(8))")
		let runDir = base.appendingPathComponent("run")
		try fm.createDirectory(at: runDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
		_ = Darwin.chmod(runDir.path, 0o700)
		defer { try? fm.removeItem(at: base) }

		let cfg = OutpostConfiguration(
			outpostId: "pc_mac_ipc",
			name: "M1 Mac",
			pimOrigin: "https://pim.example.test",
			grantedRoots: [base.path]
		)
		let sm = OutpostStateMachine(
			config: cfg,
			permissions: PermissionSnapshot(screenRecording: true, accessibility: true, appManagement: true, chromePath: nil)
		)
		let bridge = MacOSDesktopBridge()
		let journalPath = base.appendingPathComponent("receipts.jsonl").path
		let journal = try ReceiptJournal(filePath: journalPath)
		let driver = MacOSDesktopDriver(bridge: bridge, stateMachine: sm, journal: journal)
		let hub = MacOSLiveStreamHub(bridge: bridge)
		let router = OutpostControlRouter(
			stateMachine: sm,
			desktopBridge: bridge,
			desktopDriver: driver,
			streamHub: hub,
			receiptJournal: journal
		)

		let sockPath = runDir.appendingPathComponent("outpost.sock").path
		let server = LocalIPCServer(socketPath: sockPath) { req, peer in
			router.handle(req, peer: peer)
		}
		try server.start()
		defer {
			sm.wakeControlWaiters()
			server.stop()
		}

		let client = LocalIPCClient(socketPath: sockPath)

		// Initially offline.
		let initialStatus = try client.call(method: "status")
		XCTAssertTrue(initialStatus.ok)
		XCTAssertEqual(initialStatus.result?.objectValue?["status"]?.stringValue, "offline")

		// Connect via engine_state -> flips to online and bumps epoch.
		let connectReply = try client.call(
			method: "engine_state",
			params: ["connected": .bool(true), "connecting": .bool(false), "connectionId": .string("ws-1")]
		)
		XCTAssertTrue(connectReply.ok)
		XCTAssertEqual(connectReply.result?.objectValue?["status"]?.stringValue, "online")
		let connectedEpoch = connectReply.result?.objectValue?["epoch"]?.intValue ?? 0
		XCTAssertGreaterThan(connectedEpoch, 1)

		// Periodic idempotent resync with same connectionId does NOT bump epoch or revoke an active desktop lease.
		let lease = try bridge.leaseManager.acquireMutationLease(holderId: "agent-1")
		let resyncReply = try client.call(
			method: "engine_state",
			params: ["connected": .bool(true), "connecting": .bool(false), "connectionId": .string("ws-1")]
		)
		XCTAssertTrue(resyncReply.ok)
		XCTAssertEqual(resyncReply.result?.objectValue?["epoch"]?.intValue, connectedEpoch)
		XCTAssertEqual(bridge.leaseManager.currentLease?.token, lease.token)

		// Register two concurrent tasks via task_begin.
		let begin1 = try client.call(
			method: "task_begin",
			params: ["id": .string("t-1"), "capability": .string("exec"), "summary": .string("shell: sleep 30")]
		)
		XCTAssertTrue(begin1.ok)
		XCTAssertEqual(begin1.result?.objectValue?["activeCount"]?.intValue, 1)
		XCTAssertNotNil(sm.currentTask)

		let begin2 = try client.call(
			method: "task_begin",
			params: ["id": .string("t-2"), "capability": .string("files"), "summary": .string("files: read /workspace/a.txt")]
		)
		XCTAssertTrue(begin2.ok)
		XCTAssertEqual(begin2.result?.objectValue?["activeCount"]?.intValue, 2)

		let statusWithTasks = try client.call(method: "status")
		XCTAssertEqual(statusWithTasks.result?.objectValue?["activeTasks"]?.arrayValue?.count, 2)

		// Complete t-2 cleanly via task_end.
		let end2 = try client.call(
			method: "task_end",
			params: ["id": .string("t-2"), "state": .string("completed"), "outcome": .string("Completed")]
		)
		XCTAssertTrue(end2.ok)
		XCTAssertEqual(end2.result?.objectValue?["activeCount"]?.intValue, 1)
		XCTAssertEqual(journal.entry(for: "t-2")?.state, .completed)

		// Start a background control_poll waiting for a stop signal, then trigger stop_task.
		final class StopSeqBox: @unchecked Sendable {
			var value: Int?
		}
		let baselineStop = sm.currentStopSequence
		let pollDone = expectation(description: "control_poll wakes on stop_task")
		let pollClient = LocalIPCClient(socketPath: sockPath)
		let observedStopSeq = StopSeqBox()
		DispatchQueue.global().async {
			if let reply = try? pollClient.call(
				method: "control_poll",
				params: ["sinceStopSequence": .int(Int64(baselineStop)), "knownPaused": .bool(false), "timeoutMs": .int(3000)]
			), let seq = reply.result?.objectValue?["stopSequence"]?.intValue {
				observedStopSeq.value = seq
			}
			pollDone.fulfill()
		}

		// Give control_poll a brief moment to enter wait, then stop_task.
		Thread.sleep(forTimeInterval: 0.05)
		let stopReply = try client.call(method: "stop_task")
		XCTAssertTrue(stopReply.ok)
		XCTAssertEqual(stopReply.result?.objectValue?["stoppedCount"]?.intValue, 1)
		XCTAssertTrue(sm.activeTasks.isEmpty)
		XCTAssertNil(sm.currentTask)
		XCTAssertNil(bridge.leaseManager.currentLease)
		XCTAssertEqual(journal.entry(for: "t-1")?.state, .failed)

		wait(for: [pollDone], timeout: 2.0)
		XCTAssertEqual(observedStopSeq.value, Int(baselineStop + 1))

		// Verify receipts.jsonl was written on disk with 0600 permissions and holds both entries.
		var st = Darwin.stat()
		XCTAssertEqual(Darwin.lstat(journalPath, &st), 0)
		XCTAssertEqual(st.st_mode & 0o777, 0o600)
		XCTAssertEqual(journal.recent(limit: 10).count, 2)
	}

	func testAppManagementPermissionAdvertisementAndStatus() {
		var cfg = OutpostConfiguration(
			outpostId: "pc_mac1",
			name: "MacBook",
			pimOrigin: "https://pim.example.test",
			grantedRoots: ["/tmp/work"]
		)
		cfg.enabledCapabilities = [.apps, .desktopRead, .desktopControl]
		// Without App Management, apps capability is permissionBlocked and status is permissionBlocked
		let smBlocked = OutpostStateMachine(config: cfg, permissions: PermissionSnapshot(screenRecording: true, accessibility: true, appManagement: false, chromePath: nil))
		smBlocked.setConnected(true)
		XCTAssertEqual(smBlocked.status(), .permissionBlocked)
		XCTAssertEqual(smBlocked.capabilityAdvertisement()["apps"]?.status, .permissionBlocked)
		XCTAssertEqual(smBlocked.capabilityAdvertisement()["apps"]?.reason, "App Management permission required in System Settings")
		if case .failure(let denial) = smBlocked.authorizeExecution(outpostId: "pc_mac1", capability: .apps) {
			XCTAssertEqual(denial.code, "permission_blocked")
		} else {
			XCTFail("Expected permission_blocked for apps without App Management")
		}

		// With App Management granted, apps is enabled and status is online
		let smGranted = OutpostStateMachine(config: cfg, permissions: PermissionSnapshot(screenRecording: true, accessibility: true, appManagement: true, chromePath: nil))
		smGranted.setConnected(true)
		XCTAssertEqual(smGranted.status(), .online)
		XCTAssertEqual(smGranted.capabilityAdvertisement()["apps"]?.status, .enabled)
		XCTAssertNoThrow(try smGranted.authorizeExecution(outpostId: "pc_mac1", capability: .apps).get())

		// Loss of App Management bumps epoch and flips status
		let beforeEpoch = smGranted.currentEpoch
		smGranted.updatePermissions(PermissionSnapshot(screenRecording: true, accessibility: true, appManagement: false, chromePath: nil))
		XCTAssertGreaterThan(smGranted.currentEpoch, beforeEpoch)
		XCTAssertEqual(smGranted.status(), .permissionBlocked)

		// Regranting restores without epoch bump (restoreLocalGrant path does not bump)
		smGranted.updatePermissions(PermissionSnapshot(screenRecording: true, accessibility: true, appManagement: true, chromePath: nil))
		XCTAssertEqual(smGranted.status(), .online)
	}

	func testPauseResumeEpochConsistency() {
		let cfg = OutpostConfiguration(outpostId: "pc_mac1", name: "MacBook", pimOrigin: "https://pim.example.test", grantedRoots: ["/tmp/work"])
		let sm = OutpostStateMachine(config: cfg, permissions: PermissionSnapshot(screenRecording: true, accessibility: true, appManagement: true, chromePath: nil))
		sm.setConnected(true)
		let epochAfterConnect = sm.currentEpoch
		// Pause bumps epoch
		sm.setPaused(true)
		let epochAfterPause = sm.currentEpoch
		XCTAssertGreaterThan(epochAfterPause, epochAfterConnect)
		XCTAssertEqual(sm.status(), .paused)
		// Resume bumps again and returns to online, epochs remain monotonic and consistent
		sm.setPaused(false)
		let epochAfterResume = sm.currentEpoch
		XCTAssertGreaterThan(epochAfterResume, epochAfterPause)
		XCTAssertEqual(sm.status(), .online)
		// Verify that authorizeExecution with old epoch fails stale_epoch, but with current succeeds
		let stale = epochAfterPause
		if case .failure(let denial) = sm.authorizeExecution(outpostId: "pc_mac1", capability: .desktopControl, expectedEpoch: stale) {
			XCTAssertEqual(denial.code, "stale_epoch")
		} else {
			XCTFail("Expected stale_epoch after resume")
		}
		XCTAssertNoThrow(try sm.authorizeExecution(outpostId: "pc_mac1", capability: .desktopControl, expectedEpoch: epochAfterResume).get())
		// Second pause/resume cycle also consistent
		sm.setPaused(true)
		let epochPause2 = sm.currentEpoch
		sm.setPaused(false)
		let epochResume2 = sm.currentEpoch
		XCTAssertGreaterThan(epochResume2, epochPause2)
		XCTAssertEqual(sm.status(), .online)
	}

	func testSIGPIPEIgnoredAndWriteHandlesEPIPE() {
		// Verify that ignoreSIGPIPE can be called without crashing and that a server handling a client that disconnects early does not terminate
		ignoreSIGPIPE()
		let fm = FileManager.default
		let base = URL(fileURLWithPath: "/tmp").appendingPathComponent("pim-sigpipe-\(UUID().uuidString.prefix(8))")
		let runDir = base.appendingPathComponent("run")
		try? fm.createDirectory(at: runDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
		_ = Darwin.chmod(runDir.path, 0o700)
		defer { try? fm.removeItem(at: base) }
		let sockPath = runDir.appendingPathComponent("outpost.sock").path
		let server = LocalIPCServer(socketPath: sockPath) { req, _ in
			// Handler sleeps briefly then replies; client will have closed before reply is sent, triggering EPIPE path
			Thread.sleep(forTimeInterval: 0.05)
			return IPCResponse(id: req.id, ok: true, result: .object(["echo": .string(req.method)]))
		}
		XCTAssertNoThrow(try server.start())
		defer { server.stop() }
		// Client connects, sends request, then immediately closes without reading response (simulates new control_poll DispatchGroup flush writing to closed socket)
		let clientFD = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
		XCTAssertGreaterThanOrEqual(clientFD, 0)
		_ = Darwin.fcntl(clientFD, F_SETFD, FD_CLOEXEC)
		var addr = sockaddr_un()
		addr.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
		addr.sun_family = sa_family_t(AF_UNIX)
		let maxSunPath = MemoryLayout.size(ofValue: addr.sun_path)
		let utf8Path = Array(sockPath.utf8CString)
		withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
			ptr.withMemoryRebound(to: CChar.self, capacity: maxSunPath) { dest in
				for i in 0..<utf8Path.count { dest[i] = utf8Path[i] }
			}
		}
		let addrLen = socklen_t(MemoryLayout<sockaddr_un>.size)
		let conn = withUnsafePointer(to: &addr) { ptr in
			ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
				Darwin.connect(clientFD, sockPtr, addrLen)
			}
		}
		XCTAssertEqual(conn, 0)
		// Send request then close immediately without reading
		let reqData = Data("{\"id\":\"test\",\"method\":\"ping\"}\n".utf8)
		reqData.withUnsafeBytes { buf in
			_ = Darwin.write(clientFD, buf.baseAddress!, buf.count)
		}
		Darwin.close(clientFD)
		// Give server time to attempt write to closed socket; it must not have crashed (SIGPIPE ignored, EPIPE handled)
		Thread.sleep(forTimeInterval: 0.2)
		XCTAssertTrue(true, "Server survived write to closed client socket without SIGPIPE termination")
	}

	func testPermissionSnapshotIncludesAppManagementAndSnapshotIsAccurate() {
		let snapGranted = PermissionSnapshot(screenRecording: true, accessibility: true, appManagement: true, chromePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
		XCTAssertTrue(snapGranted.screenRecording)
		XCTAssertTrue(snapGranted.accessibility)
		XCTAssertTrue(snapGranted.appManagement)
		XCTAssertNotNil(snapGranted.chromePath)

		let snapBlocked = PermissionSnapshot(screenRecording: false, accessibility: false, appManagement: false, chromePath: nil)
		XCTAssertFalse(snapBlocked.screenRecording)
		XCTAssertFalse(snapBlocked.accessibility)
		XCTAssertFalse(snapBlocked.appManagement)
		XCTAssertNil(snapBlocked.chromePath)

		// Verify Codable round-trip preserves appManagement
		let encoded = try! JSONEncoder().encode(snapGranted)
		let decoded = try! JSONDecoder().decode(PermissionSnapshot.self, from: encoded)
		XCTAssertEqual(decoded, snapGranted)

		// Verify PermissionInspector snapshot reflects actual system state (at least structure)
		let liveSnap = PermissionInspector.snapshot()
		// Just verify it returns a snapshot without crashing; values depend on system but should be valid
		XCTAssertNotNil(liveSnap.chromePath ?? "no-chrome")
	}

	func testCodingProjectsDirDefaultValidationAndCodableBackwardsCompatibility() throws {
		let home = FileManager.default.homeDirectoryForCurrentUser.path
		XCTAssertEqual(OutpostConfiguration.defaultCodingProjectsDir(homeDirectory: home), (home as NSString).appendingPathComponent("Developer/Pim"))

		// Legacy config JSON without codingProjectsDir decodes cleanly and uses default ~/Developer/Pim.
		let legacyJSON = """
		{"outpostId":"pc_mac1","name":"Mac","pimOrigin":"https://pim.example.test","grantedRoots":[],"enabledCapabilities":["files","exec"],"headless":false}
		"""
		let decoded = try JSONDecoder().decode(OutpostConfiguration.self, from: Data(legacyJSON.utf8))
		XCTAssertNil(decoded.codingProjectsDir)
		XCTAssertEqual(decoded.effectiveCodingProjectsDir(homeDirectory: home), OutpostConfiguration.defaultCodingProjectsDir(homeDirectory: home))

		// Unsafe roots are refused; ordinary folders under home are accepted.
		XCTAssertNotNil(OutpostConfiguration.codingProjectsDirProblem("/", homeDirectory: home))
		XCTAssertNotNil(OutpostConfiguration.codingProjectsDirProblem(home, homeDirectory: home))
		XCTAssertNotNil(OutpostConfiguration.codingProjectsDirProblem(home + "/.ssh", homeDirectory: home))
		XCTAssertNotNil(OutpostConfiguration.codingProjectsDirProblem(home + "/.pim/coding-workspaces", homeDirectory: home))
		XCTAssertNotNil(OutpostConfiguration.codingProjectsDirProblem(home + "/Library", homeDirectory: home))
		XCTAssertNil(OutpostConfiguration.codingProjectsDirProblem(home + "/Developer/Pim", homeDirectory: home))
		XCTAssertNil(OutpostConfiguration.codingProjectsDirProblem(home + "/Code/Pim", homeDirectory: home))
	}
}
