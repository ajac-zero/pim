import CoreGraphics
import Darwin
import Foundation
import XCTest
@testable import PimOutpostCore

final class DesktopLogicTests: XCTestCase {
	// MARK: - Retina & Multi-Display Coordinate Mapping

	func testRetinaSingleDisplayCoordinateMapping() {
		// M1 MacBook 14" / 13" Retina: 1440×900 logical points at 2x backing scale (2880×1800 px).
		let main = DisplayDescriptor(
			id: 1,
			bounds: CGRect(x: 0, y: 0, width: 1440, height: 900),
			backingScaleFactor: 2.0,
			isMain: true
		)
		let mapper = DisplayCoordinateMapper(displays: [main])
		XCTAssertEqual(main.backingPixelWidth, 2880)
		XCTAssertEqual(main.backingPixelHeight, 1800)

		// Center of 2880×1800 Retina screenshot maps to (720, 450) in Quartz points.
		let centerPt = mapper.capturePixelToQuartzPoint(pixelX: 1440, pixelY: 900, display: main, captureWidthPx: 2880, captureHeightPx: 1800)
		XCTAssertEqual(centerPt.x, 720, accuracy: 0.001)
		XCTAssertEqual(centerPt.y, 450, accuracy: 0.001)

		// Inverse: AX element frame in Quartz points maps to exact Retina screenshot pixels.
		let pxRect = mapper.quartzRectToCapturePixels(
			rect: CGRect(x: 100, y: 200, width: 300, height: 50),
			display: main,
			captureWidthPx: 2880,
			captureHeightPx: 1800
		)
		XCTAssertEqual(pxRect.x, 200)
		XCTAssertEqual(pxRect.y, 400)
		XCTAssertEqual(pxRect.w, 600)
		XCTAssertEqual(pxRect.h, 100)

		// Normalized viewer coordinates clamp cleanly to [0, 1].
		let clamped = mapper.normalizedToQuartzPoint(xNormalized: 1.5, yNormalized: -0.2, display: main)
		XCTAssertEqual(clamped.x, 1440, accuracy: 0.001)
		XCTAssertEqual(clamped.y, 0, accuracy: 0.001)
	}

	func testMultiDisplayNegativeOriginAndMixedDPIMapping() {
		// Built-in Retina display at (0,0) 1440×900 @2x, plus 1080p 1x external monitor placed to its LEFT at (-1920, -180).
		let main = DisplayDescriptor(id: 1, bounds: CGRect(x: 0, y: 0, width: 1440, height: 900), backingScaleFactor: 2.0, isMain: true)
		let leftExternal = DisplayDescriptor(id: 2, bounds: CGRect(x: -1920, y: -180, width: 1920, height: 1080), backingScaleFactor: 1.0, isMain: false)
		let mapper = DisplayCoordinateMapper(displays: [main, leftExternal])

		// Normalized center on left external monitor maps to (-960, 360) in Quartz global points.
		let pt = mapper.normalizedToQuartzPoint(xNormalized: 0.5, yNormalized: 0.5, display: leftExternal)
		XCTAssertEqual(pt.x, -960, accuracy: 0.001)
		XCTAssertEqual(pt.y, 360, accuracy: 0.001)
		XCTAssertEqual(mapper.displayContaining(quartzPoint: pt)?.id, 2)

		// Round-trip back to normalized coordinates.
		let norm = mapper.quartzPointToNormalized(point: pt, display: leftExternal)
		XCTAssertEqual(norm.x, 0.5, accuracy: 0.0001)
		XCTAssertEqual(norm.y, 0.5, accuracy: 0.0001)

		// Capture pixel (100, 200) on left monitor maps to (-1820, 20) in Quartz global points.
		let clickPt = mapper.capturePixelToQuartzPoint(pixelX: 100, pixelY: 200, display: leftExternal, captureWidthPx: 1920, captureHeightPx: 1080)
		XCTAssertEqual(clickPt.x, -1820, accuracy: 0.001)
		XCTAssertEqual(clickPt.y, 20, accuracy: 0.001)

		// AppKit bottom-left origin to Quartz top-left origin flip.
		let quartzFromAppKit = mapper.appKitToQuartzRect(CGRect(x: 50, y: 100, width: 200, height: 150))
		XCTAssertEqual(quartzFromAppKit.origin.x, 50, accuracy: 0.001)
		XCTAssertEqual(quartzFromAppKit.origin.y, 650, accuracy: 0.001) // 900 - (100 + 150)
	}

	// MARK: - Exclusive Mutation Lease, Viewing Separation & Epoch Fencing

	func testDesktopLeaseExclusivityViewingSeparationAndTakeoverFencing() throws {
		var nowMs: Int64 = 1_000
		let manager = DesktopLeaseManager(leaseTTLMs: 5_000, clock: { nowMs })

		// On-demand capture: idle initially, starts on first viewer, stops when last viewer leaves.
		XCTAssertFalse(manager.shouldCaptureLiveStream)
		XCTAssertTrue(manager.attachViewer("v1"))
		XCTAssertFalse(manager.attachViewer("v2"))
		XCTAssertTrue(manager.shouldCaptureLiveStream)
		XCTAssertEqual(manager.activeViewerCount, 2)

		// Exclusive mutation lease: holder A acquires; holder B is refused while A holds it.
		let leaseA = try manager.acquireMutationLease(holderId: "agent-a")
		XCTAssertThrowsError(try manager.acquireMutationLease(holderId: "agent-b")) { error in
			XCTAssertEqual(error as? DesktopLeaseError, .leaseHeldByOther(holderId: "agent-a"))
		}

		// Record held keys & mouse button during lease A.
		try manager.validateMutation(leaseToken: leaseA.token, epoch: leaseA.epoch)
		manager.recordKeyDown(55) // Command
		manager.recordKeyDown(8)  // C
		manager.recordButtonDown(.left)

		// User pause/takeover immediately revokes lease A, bumps epoch, stops capture, and returns held keys/buttons.
		let releasePlan = manager.userTakeoverOrPause(pause: true)
		XCTAssertEqual(releasePlan.revokedHolderId, "agent-a")
		XCTAssertGreaterThan(releasePlan.newEpoch, leaseA.epoch)
		XCTAssertEqual(releasePlan.keysToRelease, [8, 55])
		XCTAssertEqual(releasePlan.buttonsToRelease, [.left])
		XCTAssertFalse(manager.shouldCaptureLiveStream)

		// Stale in-flight/queued call from agent A is fenced immediately.
		XCTAssertThrowsError(try manager.validateMutation(leaseToken: leaseA.token, epoch: leaseA.epoch)) { error in
			XCTAssertEqual(error as? DesktopLeaseError, .paused)
		}

		// After resuming, old epoch/lease token is STILL fenced!
		let resumedEpoch = manager.resumeFromPause()
		XCTAssertGreaterThan(resumedEpoch, releasePlan.newEpoch)
		XCTAssertThrowsError(try manager.validateMutation(leaseToken: leaseA.token, epoch: leaseA.epoch)) { error in
			XCTAssertEqual(error as? DesktopLeaseError, .staleEpoch(expected: leaseA.epoch, current: resumedEpoch))
		}

		// New lease can now be acquired at the new epoch, and expires past TTL.
		let leaseB = try manager.acquireMutationLease(holderId: "agent-b", expectedEpoch: resumedEpoch)
		nowMs += 6_000
		XCTAssertThrowsError(try manager.validateMutation(leaseToken: leaseB.token, epoch: leaseB.epoch)) { error in
			XCTAssertEqual(error as? DesktopLeaseError, .leaseExpired)
		}

		// Detaching all viewers stops capture (no idle surveillance).
		XCTAssertFalse(manager.detachViewer("v1"))
		XCTAssertTrue(manager.detachViewer("v2"))
		XCTAssertFalse(manager.shouldCaptureLiveStream)
	}

	// MARK: - Media Plane Framing (`rcdp.v2`) & Priority / Backpressure

	func testBinaryVideoPacketRoundTripAndH264CodecExtraction() throws {
		// Synthetic SPS (NAL type 7: 0x67, profile 0x42, constraints 0xE0, level 0x1F) + PPS + IDR slice in AVCC format.
		let sps = Data([0x67, 0x42, 0xE0, 0x1F, 0xDA, 0x01])
		let pps = Data([0x68, 0xCE, 0x38, 0x80])
		let idrSlice = Data([0x65, 0x88, 0x84, 0x00, 0x10])
		var avcc = Data()
		var lenBE = UInt32(idrSlice.count).bigEndian
		withUnsafeBytes(of: &lenBE) { avcc.append(contentsOf: $0) }
		avcc.append(idrSlice)

		let annexB = MediaPlaneFraming.avccToAnnexB(avcc: avcc, spsList: [sps], ppsList: [pps], isKeyframe: true)
		XCTAssertEqual(MediaPlaneFraming.extractH264CodecString(from: annexB), "avc1.42E01F")

		let header = VideoFrameHeader(
			session_id: "sess-1",
			sequence: 42,
			codec_epoch: 1,
			width_px: 2880,
			height_px: 1800,
			capture_timestamp_us: 123_456_789,
			codec: "h264",
			keyframe: true
		)
		let packet = try MediaPlaneFraming.encodeVideoPacket(frame: header, payload: annexB)
		let decoded = try MediaPlaneFraming.decodeVideoPacket(packet)
		XCTAssertEqual(decoded.frame, header)
		XCTAssertEqual(decoded.payload, annexB)

		// Oversized packet rejected.
		XCTAssertThrowsError(try MediaPlaneFraming.encodeVideoPacket(frame: header, payload: Data(repeating: 0, count: 1024), maxPacketBytes: 128)) { error in
			guard case MediaFramingError.packetTooLarge = error else {
				return XCTFail("Expected packetTooLarge, got \(error)")
			}
		}

		XCTAssertTrue(MediaPlaneFraming.helloJSON().contains("frame_ack.v1"))
		XCTAssertTrue(MediaPlaneFraming.sessionOpenedJSON(sessionId: "sess-1", widthPx: 1440, heightPx: 900).contains("session_opened"))
	}

	func testMediaSchedulerPrioritizesControlOverVideoAndEnforcesBackpressure() {
		let scheduler = MediaStreamScheduler(maxQueuedVideoFrames: 2, maxInFlightFrames: 2, maxMessageBytes: 1024)

		// Enqueue video frames first, then a stop/revoke control message.
		XCTAssertEqual(scheduler.enqueueVideo(sequence: 1, keyframe: true, packet: Data([1, 2, 3])), .queued)
		XCTAssertEqual(scheduler.enqueueVideo(sequence: 2, keyframe: false, packet: Data([4, 5, 6])), .queued)
		XCTAssertTrue(scheduler.enqueueControl("{\"type\":\"revoke\"}"))

		// Control message MUST dequeue BEFORE queued video frames.
		XCTAssertEqual(scheduler.dequeueNext(), .control("{\"type\":\"revoke\"}"))

		// Drain both video frames (now 2 in-flight == maxInFlightFrames).
		XCTAssertEqual(scheduler.dequeueNext(), .video(sequence: 1, keyframe: true, packet: Data([1, 2, 3])))
		XCTAssertEqual(scheduler.dequeueNext(), .video(sequence: 2, keyframe: false, packet: Data([4, 5, 6])))

		// Next delta frame under backpressure is dropped and triggers keyframe recovery.
		XCTAssertEqual(scheduler.enqueueVideo(sequence: 3, keyframe: false, packet: Data([7])), .droppedBackpressure)
		XCTAssertTrue(scheduler.needsKeyframe)
		XCTAssertEqual(scheduler.enqueueVideo(sequence: 4, keyframe: false, packet: Data([8])), .droppedAwaitingKeyframe)

		// Viewer acknowledges frame 2, and next keyframe resets cleanly.
		scheduler.recordFrameAck(sequence: 2)
		XCTAssertEqual(scheduler.enqueueVideo(sequence: 5, keyframe: true, packet: Data([9, 10])), .queued)
		XCTAssertFalse(scheduler.needsKeyframe)

		// Oversized message rejected.
		XCTAssertEqual(scheduler.enqueueVideo(sequence: 6, keyframe: true, packet: Data(repeating: 0, count: 2048)), .rejectedTooLarge)
		XCTAssertFalse(scheduler.enqueueControl(String(repeating: "x", count: 2048)))
	}

	func testMacOSKeyMapAndDriverFailClosedEnforcement() async {
		let cmdC = MacOSKeyMap.parseChord(["cmd", "c"])
		XCTAssertEqual(cmdC?.keyCode, 8)
		XCTAssertEqual(cmdC?.flags, .maskCommand)

		let ctrlShiftTab = MacOSKeyMap.parseKeyString("ctrl+shift+tab")
		XCTAssertEqual(ctrlShiftTab?.keyCode, 48)
		XCTAssertTrue(ctrlShiftTab?.flags.contains(.maskControl) == true)
		XCTAssertTrue(ctrlShiftTab?.flags.contains(.maskShift) == true)
		XCTAssertNil(MacOSKeyMap.parseChord(["cmd"])) // modifier alone without primary key

		// Driver refuses desktop_act when paused, permission-blocked, or wrong outpost.
		let cfg = OutpostConfiguration(outpostId: "pc_mac", name: "Mac", pimOrigin: "https://pim.example.test", grantedRoots: ["/tmp"])
		let sm = OutpostStateMachine(config: cfg, permissions: PermissionSnapshot(screenRecording: false, accessibility: false, appManagement: false, chromePath: nil))
		sm.setConnected(true)
		let driver = MacOSDesktopDriver(bridge: MacOSDesktopBridge(), stateMachine: sm)

		let noPerm = await driver.call(tool: "get_desktop_state", args: [:], outpostId: "pc_mac")
		XCTAssertTrue(noPerm.isError)
		XCTAssertTrue(noPerm.content.first?.text?.contains("permission_blocked") == true)

		let wrongDevice = await driver.call(tool: "click", args: ["x": .int(10), "y": .int(20)], outpostId: "pc_other")
		XCTAssertTrue(wrongDevice.isError)
		XCTAssertTrue(wrongDevice.content.first?.text?.contains("wrong_outpost") == true)

		sm.updatePermissions(PermissionSnapshot(screenRecording: true, accessibility: true, appManagement: true, chromePath: nil))
		sm.setPaused(true)
		let paused = await driver.call(tool: "click", args: ["x": .int(10), "y": .int(20)], outpostId: "pc_mac")
		XCTAssertTrue(paused.isError)
		XCTAssertTrue(paused.content.first?.text?.contains("outpost_paused") == true)
	}

	func testDesktopDriverAcceptsCurrentEpochAfterRestartAndReconnect() async {
		// Simulate app restart (new incarnation): OutpostStateMachine starts at epoch 1 and
		// setConnected(true) advances it to epoch 2, while DesktopLeaseManager starts at epoch 1.
		let cfg = OutpostConfiguration(outpostId: "pc_mac", name: "Mac", pimOrigin: "https://pim.example.test", grantedRoots: ["/tmp"])
		let sm = OutpostStateMachine(config: cfg, permissions: PermissionSnapshot(screenRecording: true, accessibility: true, appManagement: true, chromePath: nil))
		let bridge = MacOSDesktopBridge()
		let driver = MacOSDesktopDriver(bridge: bridge, stateMachine: sm)

		XCTAssertEqual(sm.currentEpoch, 1)
		sm.setConnected(true)
		XCTAssertEqual(sm.currentEpoch, 2)

		// Prior epoch 1 is fenced as stale_epoch.
		let staleRead = await driver.call(tool: "list_apps", args: [:], outpostId: "pc_mac", expectedEpoch: 1)
		XCTAssertTrue(staleRead.isError)
		XCTAssertTrue(staleRead.content.first?.text?.contains("stale_epoch") == true)

		// Current epoch 2 succeeds for read calls (no persistent stale_epoch).
		let okRead = await driver.call(tool: "list_apps", args: [:], outpostId: "pc_mac", expectedEpoch: sm.currentEpoch)
		XCTAssertFalse(okRead.isError)

		// Current epoch 2 also acquires the desktop mutation lease instead of failing with DesktopLeaseError.staleEpoch
		// due to DesktopLeaseManager having an independent epoch counter still at 1.
		let mutationCheck = await driver.call(tool: "click", args: [:], outpostId: "pc_mac", expectedEpoch: sm.currentEpoch)
		XCTAssertTrue(mutationCheck.isError)
		XCTAssertTrue(mutationCheck.content.first?.text?.contains("click requires numeric x and y") == true)
		XCTAssertFalse(mutationCheck.content.first?.text?.contains("staleEpoch") == true)

		// Simulate disconnect + reconnect (new incarnation): epoch advances to 4; old epoch 2 is fenced, epoch 4 succeeds.
		sm.setConnected(false)
		sm.setConnected(true)
		XCTAssertEqual(sm.currentEpoch, 4)

		let staleAfterReconnect = await driver.call(tool: "list_apps", args: [:], outpostId: "pc_mac", expectedEpoch: 2)
		XCTAssertTrue(staleAfterReconnect.isError)
		XCTAssertTrue(staleAfterReconnect.content.first?.text?.contains("stale_epoch") == true)

		let okAfterReconnect = await driver.call(tool: "list_apps", args: [:], outpostId: "pc_mac", expectedEpoch: sm.currentEpoch)
		XCTAssertFalse(okAfterReconnect.isError)
	}

	func testLiveStreamSessionControlAndHubUnknownSessionHandling() async {
		let bridge = MacOSDesktopBridge()
		let scheduler = MediaStreamScheduler(maxInFlightFrames: 2, maxMessageBytes: 1024)
		let session = MacOSLiveStreamSession(sessionId: "s-ctl", bridge: bridge, scheduler: scheduler) { _ in }
		XCTAssertEqual(scheduler.enqueueVideo(sequence: 1, keyframe: true, packet: Data([1, 2])), .queued)
		_ = scheduler.dequeueNext()
		session.handleViewerControl("{\"type\":\"request_keyframe\",\"payload\":{\"session_id\":\"s-ctl\"}}")
		XCTAssertTrue(scheduler.needsKeyframe)
		session.handleViewerControl("{\"type\":\"frame_ack\",\"payload\":{\"sequence\":1}}")
		XCTAssertEqual(scheduler.enqueueVideo(sequence: 2, keyframe: true, packet: Data([3, 4])), .queued)
		XCTAssertFalse(scheduler.needsKeyframe)

		let hub = MacOSLiveStreamHub(bridge: bridge, maxBufferedVideoFrames: 2)
		let unknownPoll = hub.poll(sessionId: "does-not-exist", timeoutMs: 20)
		XCTAssertTrue(unknownPoll.closed)
		XCTAssertTrue(unknownPoll.frames.isEmpty)
		XCTAssertFalse(hub.sendInput(sessionId: "does-not-exist", json: "{}"))
		await hub.stopAll()
	}

	func testMacOSAppResolverSearchesSystemUtilitiesCryptexAndFallbacks() throws {
		let fm = FileManager.default
		let tmp = fm.temporaryDirectory.appendingPathComponent("pim-app-resolver-\(UUID().uuidString)")
		defer { try? fm.removeItem(at: tmp) }

		let appsDir = tmp.appendingPathComponent("Applications")
		let appsUtilsDir = appsDir.appendingPathComponent("Utilities")
		let homeAppsDir = tmp.appendingPathComponent("Home/Applications")
		let sysAppsDir = tmp.appendingPathComponent("System/Applications")
		let sysUtilsDir = sysAppsDir.appendingPathComponent("Utilities")
		let cryptexAppsDir = tmp.appendingPathComponent("System/Cryptexes/App/System/Applications")

		let chromeApp = appsDir.appendingPathComponent("Google Chrome.app")
		let customUtilApp = appsUtilsDir.appendingPathComponent("Disk Helper.app")
		let userApp = homeAppsDir.appendingPathComponent("My Tool.app")
		let textEditApp = sysAppsDir.appendingPathComponent("TextEdit.app")
		let calculatorApp = sysAppsDir.appendingPathComponent("Calculator.app")
		let terminalApp = sysUtilsDir.appendingPathComponent("Terminal.app")
		let safariApp = cryptexAppsDir.appendingPathComponent("Safari.app")
		let plistNamedApp = appsDir.appendingPathComponent("InternalCodeName.app")
		let plistContentsDir = plistNamedApp.appendingPathComponent("Contents")

		for dir in [chromeApp, customUtilApp, userApp, textEditApp, calculatorApp, terminalApp, safariApp, plistContentsDir] {
			try fm.createDirectory(at: dir, withIntermediateDirectories: true)
		}
		let plistData = try PropertyListSerialization.data(
			fromPropertyList: ["CFBundleDisplayName": "Friendly Editor"],
			format: .xml,
			options: 0
		)
		try plistData.write(to: plistContentsDir.appendingPathComponent("Info.plist"))

		let searchDirs = [
			appsDir.path,
			appsUtilsDir.path,
			homeAppsDir.path,
			sysAppsDir.path,
			sysUtilsDir.path,
			cryptexAppsDir.path,
		]
		let noBundleId: (String) -> URL? = { _ in nil }
		let noRunning: (String) -> URL? = { _ in nil }
		let noWorkspace: (String) -> String? = { _ in nil }

		// /System/Applications display names (case-insensitive, with or without .app).
		XCTAssertEqual(
			MacOSAppResolver.resolve(name: "TextEdit", searchDirectories: searchDirs, bundleIdLookup: noBundleId, runningAppLookup: noRunning, workspacePathLookup: noWorkspace)?.path,
			textEditApp.path
		)
		XCTAssertEqual(
			MacOSAppResolver.resolve(name: "textedit", searchDirectories: searchDirs, bundleIdLookup: noBundleId, runningAppLookup: noRunning, workspacePathLookup: noWorkspace)?.path,
			textEditApp.path
		)
		XCTAssertEqual(
			MacOSAppResolver.resolve(name: "TextEdit.app", searchDirectories: searchDirs, bundleIdLookup: noBundleId, runningAppLookup: noRunning, workspacePathLookup: noWorkspace)?.path,
			textEditApp.path
		)
		XCTAssertEqual(
			MacOSAppResolver.resolve(name: "CALCULATOR", searchDirectories: searchDirs, bundleIdLookup: noBundleId, runningAppLookup: noRunning, workspacePathLookup: noWorkspace)?.path,
			calculatorApp.path
		)

		// /System/Applications/Utilities, /Applications/Utilities, ~/Applications, /System/Cryptexes/App/System/Applications.
		XCTAssertEqual(
			MacOSAppResolver.resolve(name: "Terminal", searchDirectories: searchDirs, bundleIdLookup: noBundleId, runningAppLookup: noRunning, workspacePathLookup: noWorkspace)?.path,
			terminalApp.path
		)
		XCTAssertEqual(
			MacOSAppResolver.resolve(name: "Disk Helper", searchDirectories: searchDirs, bundleIdLookup: noBundleId, runningAppLookup: noRunning, workspacePathLookup: noWorkspace)?.path,
			customUtilApp.path
		)
		XCTAssertEqual(
			MacOSAppResolver.resolve(name: "My Tool.app", searchDirectories: searchDirs, bundleIdLookup: noBundleId, runningAppLookup: noRunning, workspacePathLookup: noWorkspace)?.path,
			userApp.path
		)
		XCTAssertEqual(
			MacOSAppResolver.resolve(name: "Safari", searchDirectories: searchDirs, bundleIdLookup: noBundleId, runningAppLookup: noRunning, workspacePathLookup: noWorkspace)?.path,
			safariApp.path
		)

		// Info.plist CFBundleDisplayName match.
		XCTAssertEqual(
			MacOSAppResolver.resolve(name: "friendly editor", searchDirectories: searchDirs, bundleIdLookup: noBundleId, runningAppLookup: noRunning, workspacePathLookup: noWorkspace)?.path,
			plistNamedApp.path
		)

		// Bundle identifier lookup and NSWorkspace fallback.
		XCTAssertEqual(
			MacOSAppResolver.resolve(
				name: "com.apple.TextEdit",
				searchDirectories: searchDirs,
				bundleIdLookup: { $0 == "com.apple.TextEdit" ? textEditApp : nil },
				runningAppLookup: noRunning,
				workspacePathLookup: noWorkspace
			)?.path,
			textEditApp.path
		)
		XCTAssertEqual(
			MacOSAppResolver.resolve(
				name: "FallbackApp",
				searchDirectories: searchDirs,
				bundleIdLookup: noBundleId,
				runningAppLookup: noRunning,
				workspacePathLookup: { $0 == "FallbackApp" ? chromeApp.path : nil }
			)?.path,
			chromeApp.path
		)

		// Unknown app returns nil.
		XCTAssertNil(
			MacOSAppResolver.resolve(name: "DefinitelyNotInstalledApp", searchDirectories: searchDirs, bundleIdLookup: noBundleId, runningAppLookup: noRunning, workspacePathLookup: noWorkspace)
		)

		// Verify defaultSearchDirectories includes all required macOS app locations.
		let defaults = MacOSAppResolver.defaultSearchDirectories(homeDirectory: "/Users/tester")
		XCTAssertTrue(defaults.contains("/System/Applications"))
		XCTAssertTrue(defaults.contains("/System/Applications/Utilities"))
		XCTAssertTrue(defaults.contains("/Applications"))
		XCTAssertTrue(defaults.contains("/Applications/Utilities"))
		XCTAssertTrue(defaults.contains("/Users/tester/Applications"))
		XCTAssertTrue(defaults.contains("/System/Cryptexes/App/System/Applications"))

		// On real macOS runners, verify built-in /System/Applications apps resolve by name and bundle id.
		if fm.fileExists(atPath: "/System/Applications/TextEdit.app") {
			XCTAssertEqual(MacOSAppResolver.resolve(name: "TextEdit")?.path, "/System/Applications/TextEdit.app")
			XCTAssertEqual(MacOSAppResolver.resolve(name: "textedit")?.path, "/System/Applications/TextEdit.app")
			XCTAssertEqual(MacOSAppResolver.resolve(name: "TextEdit.app")?.path, "/System/Applications/TextEdit.app")
			XCTAssertEqual(MacOSAppResolver.resolve(name: "com.apple.TextEdit")?.path, "/System/Applications/TextEdit.app")
		}
		if fm.fileExists(atPath: "/System/Applications/Calculator.app") {
			XCTAssertEqual(MacOSAppResolver.resolve(name: "Calculator")?.path, "/System/Applications/Calculator.app")
		}
	}

	func testDesktopDriverRecordsReceiptsWithoutTypedText() async throws {
		let fm = FileManager.default
		let tmp = fm.temporaryDirectory.appendingPathComponent("pim-drv-rcpt-\(UUID().uuidString)")
		defer { try? fm.removeItem(at: tmp) }
		let journalPath = tmp.appendingPathComponent("receipts.jsonl").path
		let journal = try ReceiptJournal(filePath: journalPath)

		let cfg = OutpostConfiguration(outpostId: "pc_mac", name: "Mac", pimOrigin: "https://pim.example.test", grantedRoots: [tmp.path])
		let sm = OutpostStateMachine(config: cfg, permissions: PermissionSnapshot(screenRecording: true, accessibility: false, appManagement: true, chromePath: nil))
		sm.setConnected(true)
		let driver = MacOSDesktopDriver(bridge: MacOSDesktopBridge(), stateMachine: sm, journal: journal)

		// Even when denied (accessibility false), a receipt is recorded and NEVER contains the typed secret text.
		let reply = await driver.call(tool: "type_text", args: ["text": .string("top-secret-passphrase")], outpostId: "pc_mac")
		XCTAssertTrue(reply.isError)
		let entries = journal.recent(limit: 10)
		XCTAssertEqual(entries.count, 1)
		XCTAssertEqual(entries[0].capability, "desktop_control")
		XCTAssertEqual(entries[0].summary, "desktop: type_text")
		XCTAssertFalse(entries[0].summary.contains("top-secret-passphrase"))
		XCTAssertFalse((entries[0].outcome ?? "").contains("top-secret-passphrase"))

		var st = Darwin.stat()
		XCTAssertEqual(Darwin.lstat(journalPath, &st), 0)
		XCTAssertEqual(st.st_mode & 0o777, 0o600)
	}
}
