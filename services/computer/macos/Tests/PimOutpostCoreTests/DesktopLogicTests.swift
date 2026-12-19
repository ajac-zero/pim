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

	// MARK: - Targeted input: resolution, focus and dispatch-time verification

	private static let chromeWindow = MacOSWindowInfo(
		id: 1691, pid: 665, appName: "Google Chrome", title: "Example", x: 0, y: 0, w: 1440, h: 900, active: false
	)
	private static let pimWindow = MacOSWindowInfo(
		id: 2000, pid: 49782, appName: "Pim", title: "Pim", x: 0, y: 0, w: 1440, h: 900, active: true
	)
	private static let targetedWindows = [chromeWindow, pimWindow]
	private static let targetedRunning: Set<Int32> = [665, 49782]

	func testTargetResolverRejectsInvalidStaleAndConflictingTargets() throws {
		let windows = Self.targetedWindows
		let running = Self.targetedRunning

		// Untargeted stays untargeted, whatever foreground says.
		XCTAssertEqual(try DesktopTargetResolver.resolve(request: DesktopTargetRequest(), windows: windows, runningRegularPids: running), .untargeted)
		XCTAssertEqual(
			try DesktopTargetResolver.resolve(request: DesktopTargetRequest(foreground: true), windows: windows, runningRegularPids: running),
			.untargeted
		)

		// A pid+window pair that agrees resolves, foreground by default for a mutation
		// and in the background for a read.
		XCTAssertEqual(
			try DesktopTargetResolver.resolve(request: DesktopTargetRequest(pid: 665, windowId: 1691), windows: windows, runningRegularPids: running),
			.foreground(pid: 665, windowId: 1691)
		)
		XCTAssertEqual(
			try DesktopTargetResolver.resolve(
				request: DesktopTargetRequest(pid: 665, windowId: 1691),
				windows: windows, runningRegularPids: running, defaultForegroundWhenTargeted: false
			),
			.background(pid: 665, windowId: 1691)
		)

		// Explicit answers win, in either spelling.
		for request in [
			DesktopTargetRequest(pid: 665, foreground: false),
			DesktopTargetRequest(pid: 665, deliveryMode: "background"),
		] {
			XCTAssertEqual(
				try DesktopTargetResolver.resolve(request: request, windows: windows, runningRegularPids: running),
				.background(pid: 665, windowId: nil)
			)
		}
		XCTAssertEqual(
			try DesktopTargetResolver.resolve(
				request: DesktopTargetRequest(windowId: 1691, foreground: true),
				windows: windows, runningRegularPids: running
			),
			.foreground(pid: 665, windowId: 1691)
		)

		// Invalid, stale and conflicting targets are refused with the reason named.
		XCTAssertThrowsError(try DesktopTargetResolver.resolve(request: DesktopTargetRequest(pid: 0), windows: windows, runningRegularPids: running)) {
			XCTAssertTrue($0.localizedDescription.contains("not a process"), $0.localizedDescription)
		}
		XCTAssertThrowsError(try DesktopTargetResolver.resolve(request: DesktopTargetRequest(pid: 999999), windows: windows, runningRegularPids: running)) {
			XCTAssertTrue($0.localizedDescription.contains("not a running regular GUI app"), $0.localizedDescription)
		}
		XCTAssertThrowsError(try DesktopTargetResolver.resolve(request: DesktopTargetRequest(pid: 665, windowId: 424242), windows: windows, runningRegularPids: running)) {
			XCTAssertTrue($0.localizedDescription.contains("no longer exists"), $0.localizedDescription)
		}
		XCTAssertThrowsError(try DesktopTargetResolver.resolve(request: DesktopTargetRequest(pid: 665, windowId: 2000), windows: windows, runningRegularPids: running)) {
			XCTAssertTrue($0.localizedDescription.contains("Conflicting targets"), $0.localizedDescription)
			XCTAssertTrue($0.localizedDescription.contains("49782"), $0.localizedDescription)
		}
		XCTAssertThrowsError(try DesktopTargetResolver.resolve(
			request: DesktopTargetRequest(pid: 665, foreground: true, deliveryMode: "background"),
			windows: windows, runningRegularPids: running
		)) {
			XCTAssertTrue($0.localizedDescription.contains("Conflicting foreground"), $0.localizedDescription)
		}
		XCTAssertThrowsError(try DesktopTargetResolver.resolve(
			request: DesktopTargetRequest(pid: 665, deliveryMode: "sideways"),
			windows: windows, runningRegularPids: running
		)) {
			XCTAssertTrue($0.localizedDescription.contains("Unknown delivery_mode"), $0.localizedDescription)
		}
	}

	func testAXWindowSelectorNeverFallsBackToTheWrongWindow() throws {
		let a = AXWindowCandidate(title: "Alpha", frame: CGRect(x: 0, y: 0, width: 800, height: 600), pid: 10, isMain: true, isFocused: false)
		let b = AXWindowCandidate(title: "Beta", frame: CGRect(x: 900, y: 0, width: 800, height: 600), pid: 10, isMain: false, isFocused: true)

		// Unnamed: the main window, as before.
		XCTAssertEqual(try AXWindowSelector.select(candidates: [a, b], requestedTitle: nil, requestedFrame: nil), a)
		// Named by title, or by the frame desktop_look reported for the window_id.
		XCTAssertEqual(try AXWindowSelector.select(candidates: [a, b], requestedTitle: "Beta", requestedFrame: nil), b)
		XCTAssertEqual(try AXWindowSelector.select(candidates: [a, b], requestedTitle: nil, requestedFrame: b.frame), b)

		// A title the app does not expose fails and lists what it does expose; it must
		// not read the main/first window instead.
		XCTAssertThrowsError(try AXWindowSelector.select(candidates: [a, b], requestedTitle: "Gamma", requestedFrame: nil)) {
			XCTAssertTrue($0.localizedDescription.contains("Gamma"), $0.localizedDescription)
			XCTAssertTrue($0.localizedDescription.contains("Alpha"), $0.localizedDescription)
		}
		// Two windows with the requested title are ambiguous without a frame.
		let bTwin = AXWindowCandidate(title: "Beta", frame: CGRect(x: 0, y: 700, width: 800, height: 600), pid: 10, isMain: false, isFocused: false)
		XCTAssertThrowsError(try AXWindowSelector.select(candidates: [b, bTwin], requestedTitle: "Beta", requestedFrame: nil)) {
			XCTAssertTrue($0.localizedDescription.contains("ambiguous") || $0.localizedDescription.contains("give the window_id"), $0.localizedDescription)
		}
		XCTAssertEqual(try AXWindowSelector.select(candidates: [b, bTwin], requestedTitle: "Beta", requestedFrame: bTwin.frame), bTwin)
	}

	func testAXErrorsAreNamedInsteadOfOpaqueCodes() {
		XCTAssertEqual(AXErrorNames.describe(rawValue: -25205), "AXError -25205 (kAXErrorAttributeUnsupported)")
		XCTAssertEqual(AXErrorNames.describe(rawValue: -25208), "AXError -25208 (kAXErrorNotImplemented)")
		// The bridge error's description is its message, never `… error 3`.
		XCTAssertEqual(
			DesktopBridgeError.elementNotFound("no windows (AXError -25205)").localizedDescription,
			"no windows (AXError -25205)"
		)
	}

	/// Builds a driver whose focus, input and app opening are scripted fakes, so aimed
	/// input can be observed without touching the real desktop.
	private func targetedDriver(
		focus: FakeDesktopFocus,
		input: FakeDesktopInput,
		opener: FakeDesktopAppOpener = FakeDesktopAppOpener(),
		paused: Bool = false,
		windowsBox: WindowBox? = nil
	) -> MacOSDesktopDriver {
		if focus.hitWindow == nil { focus.hitWindow = Self.chromeWindow }
		let box = windowsBox ?? WindowBox(Self.targetedWindows)
		let cfg = OutpostConfiguration(outpostId: "pc_mac", name: "Mac", pimOrigin: "https://pim.example.test", grantedRoots: ["/tmp"])
		let sm = OutpostStateMachine(
			config: cfg,
			permissions: PermissionSnapshot(screenRecording: true, accessibility: true, appManagement: true, chromePath: nil)
		)
		sm.setConnected(true)
		if paused { sm.setPaused(true) }
		return MacOSDesktopDriver(
			bridge: MacOSDesktopBridge(),
			stateMachine: sm,
			input: input,
			focus: focus,
			appOpener: opener,
			windowsProvider: { box.windows },
			focusTimeout: .milliseconds(120),
			focusPollInterval: .milliseconds(10)
		)
	}

	func testForegroundTypeTextWaitsForTheTargetAndPostsToIt() async {
		let focus = FakeDesktopFocus(frontmost: 49782, running: Self.targetedRunning)
		let input = FakeDesktopInput()
		let driver = targetedDriver(focus: focus, input: input)

		let reply = await driver.call(
			tool: "type_text",
			args: ["text": .string("hello"), "pid": .int(665), "window_id": .int(1691), "foreground": .bool(true)],
			outpostId: "pc_mac"
		)
		XCTAssertFalse(reply.isError, reply.content.first?.text ?? "")
		XCTAssertEqual(focus.activatedPids, [665])
		// Foreground delivery verifies focus, then still posts to the pid only, so no
		// check-to-post race can redirect the text to another app.
		XCTAssertEqual(input.texts.count, 1)
		XCTAssertEqual(input.texts[0].deliverToPid, 665)
		XCTAssertEqual(input.texts[0].requireFrontmostPid, 665)
	}

	func testTargetedTypeTextDefaultsToForegroundDelivery() async {
		let focus = FakeDesktopFocus(frontmost: 49782, running: Self.targetedRunning)
		let input = FakeDesktopInput()
		let driver = targetedDriver(focus: focus, input: input)

		let reply = await driver.call(tool: "press_key", args: ["key": .string("return"), "pid": .int(665)], outpostId: "pc_mac")
		XCTAssertFalse(reply.isError, reply.content.first?.text ?? "")
		XCTAssertEqual(focus.activatedPids, [665])
		XCTAssertEqual(input.keys[0].deliverToPid, 665)
		XCTAssertEqual(input.keys[0].requireFrontmostPid, 665)
	}

	func testBackgroundTypeTextIsPidDirectedAndStealsNoFocus() async {
		let focus = FakeDesktopFocus(frontmost: 49782, running: Self.targetedRunning)
		let input = FakeDesktopInput()
		let driver = targetedDriver(focus: focus, input: input)

		let reply = await driver.call(
			tool: "type_text",
			args: ["text": .string("hello"), "pid": .int(665), "foreground": .bool(false)],
			outpostId: "pc_mac"
		)
		XCTAssertFalse(reply.isError, reply.content.first?.text ?? "")
		XCTAssertTrue(focus.activatedPids.isEmpty)
		XCTAssertEqual(input.texts[0].deliverToPid, 665)
		XCTAssertNil(input.texts[0].requireFrontmostPid)
	}

	func testBackgroundClickFailsClosedWhenTargetIsNotInFront() async {
		let focus = FakeDesktopFocus(frontmost: 49782, running: Self.targetedRunning)
		let input = FakeDesktopInput()
		let driver = targetedDriver(focus: focus, input: input)

		let reply = await driver.call(
			tool: "click",
			args: ["x": .int(10), "y": .int(10), "pid": .int(665), "delivery_mode": .string("background")],
			outpostId: "pc_mac"
		)
		XCTAssertTrue(reply.isError)
		XCTAssertTrue(reply.content.first?.text?.contains("background") == true, reply.content.first?.text ?? "")
		XCTAssertTrue(input.clicks.isEmpty)
		XCTAssertTrue(focus.activatedPids.isEmpty)

		// The same click with the target already in front goes ahead, aimed.
		focus.setFrontmost(665)
		let ok = await driver.call(
			tool: "click",
			args: ["x": .int(10), "y": .int(10), "pid": .int(665), "foreground": .bool(false)],
			outpostId: "pc_mac"
		)
		XCTAssertFalse(ok.isError, ok.content.first?.text ?? "")
		XCTAssertEqual(input.clicks[0].requireFrontmostPid, 665)
		XCTAssertEqual(input.clicks[0].expectedHitPid, 665)
		XCTAssertNil(input.clicks[0].expectedHitWindowId)
	}

	func testForegroundActivationThatNeverArrivesSendsNothing() async {
		let focus = FakeDesktopFocus(frontmost: 49782, running: Self.targetedRunning)
		focus.activateSetsFrontmost = false
		let input = FakeDesktopInput()
		let driver = targetedDriver(focus: focus, input: input)

		let reply = await driver.call(
			tool: "type_text",
			args: ["text": .string("hello"), "pid": .int(665), "foreground": .bool(true)],
			outpostId: "pc_mac"
		)
		XCTAssertTrue(reply.isError)
		XCTAssertTrue(reply.content.first?.text?.contains("did not become the frontmost") == true, reply.content.first?.text ?? "")
		XCTAssertTrue(input.texts.isEmpty)
	}

	func testFocusLeavingBetweenAuthorisationAndDispatchSendsNothing() async {
		let focus = FakeDesktopFocus(frontmost: 49782, running: Self.targetedRunning)
		// The first frontmost read after activation still sees the target (the bounded
		// wait passes); the read immediately before dispatch sees the user back in Pim.
		focus.frontmostScript = [665, 665, 49782]
		let input = FakeDesktopInput()
		let driver = targetedDriver(focus: focus, input: input)

		let reply = await driver.call(
			tool: "type_text",
			args: ["text": .string("hello"), "pid": .int(665), "window_id": .int(1691), "foreground": .bool(true)],
			outpostId: "pc_mac"
		)
		XCTAssertTrue(reply.isError)
		XCTAssertTrue(reply.content.first?.text?.contains("before dispatch") == true, reply.content.first?.text ?? "")
		XCTAssertTrue(input.texts.isEmpty)
	}

	func testStaleAndConflictingTargetsSendNothing() async {
		let focus = FakeDesktopFocus(frontmost: 665, running: Self.targetedRunning)
		let input = FakeDesktopInput()
		let driver = targetedDriver(focus: focus, input: input)

		let stalePid = await driver.call(
			tool: "type_text",
			args: ["text": .string("hello"), "pid": .int(999999)],
			outpostId: "pc_mac"
		)
		XCTAssertTrue(stalePid.isError)
		XCTAssertTrue(stalePid.content.first?.text?.contains("not a running regular GUI app") == true, stalePid.content.first?.text ?? "")

		let staleWindow = await driver.call(
			tool: "press_key",
			args: ["key": .string("return"), "window_id": .int(424242)],
			outpostId: "pc_mac"
		)
		XCTAssertTrue(staleWindow.isError)
		XCTAssertTrue(staleWindow.content.first?.text?.contains("no longer exists") == true, staleWindow.content.first?.text ?? "")

		let conflicting = await driver.call(
			tool: "hotkey",
			args: ["keys": .array([.string("cmd"), .string("t")]), "pid": .int(665), "window_id": .int(2000)],
			outpostId: "pc_mac"
		)
		XCTAssertTrue(conflicting.isError)
		XCTAssertTrue(conflicting.content.first?.text?.contains("Conflicting targets") == true, conflicting.content.first?.text ?? "")

		let conflictingModes = await driver.call(
			tool: "type_text",
			args: ["text": .string("hello"), "pid": .int(665), "foreground": .bool(true), "delivery_mode": .string("background")],
			outpostId: "pc_mac"
		)
		XCTAssertTrue(conflictingModes.isError)
		XCTAssertTrue(conflictingModes.content.first?.text?.contains("Conflicting foreground") == true, conflictingModes.content.first?.text ?? "")

		XCTAssertTrue(input.texts.isEmpty && input.keys.isEmpty && input.clicks.isEmpty)
		XCTAssertTrue(focus.activatedPids.isEmpty)
	}

	func testUntargetedInputKeepsFrontmostBehaviour() async {
		let focus = FakeDesktopFocus(frontmost: 49782, running: Self.targetedRunning)
		let input = FakeDesktopInput()
		let driver = targetedDriver(focus: focus, input: input)

		let reply = await driver.call(tool: "type_text", args: ["text": .string("hello")], outpostId: "pc_mac")
		XCTAssertFalse(reply.isError, reply.content.first?.text ?? "")
		XCTAssertTrue(focus.activatedPids.isEmpty)
		XCTAssertNil(input.texts[0].deliverToPid)
		XCTAssertNil(input.texts[0].requireFrontmostPid)
	}

	func testPausedAndLeasedOutDesktopSendsNoTargetedInput() async {
		let focus = FakeDesktopFocus(frontmost: 665, running: Self.targetedRunning)
		let input = FakeDesktopInput()

		let pausedDriver = targetedDriver(focus: focus, input: input, paused: true)
		let paused = await pausedDriver.call(
			tool: "type_text",
			args: ["text": .string("hello"), "pid": .int(665), "foreground": .bool(true)],
			outpostId: "pc_mac"
		)
		XCTAssertTrue(paused.isError)
		XCTAssertTrue(input.texts.isEmpty)

		// Another holder's lease fences the call before any target work.
		let bridge = MacOSDesktopBridge()
		_ = try? bridge.leaseManager.acquireMutationLease(holderId: "someone-else")
		let cfg = OutpostConfiguration(outpostId: "pc_mac", name: "Mac", pimOrigin: "https://pim.example.test", grantedRoots: ["/tmp"])
		let sm = OutpostStateMachine(
			config: cfg,
			permissions: PermissionSnapshot(screenRecording: true, accessibility: true, appManagement: true, chromePath: nil)
		)
		sm.setConnected(true)
		let leasedDriver = MacOSDesktopDriver(
			bridge: bridge, stateMachine: sm, input: input, focus: focus,
			windowsProvider: { Self.targetedWindows }
		)
		let leased = await leasedDriver.call(
			tool: "type_text",
			args: ["text": .string("hello"), "pid": .int(665), "foreground": .bool(true)],
			outpostId: "pc_mac"
		)
		XCTAssertTrue(leased.isError)
		XCTAssertTrue(leased.content.first?.text?.contains("lease") == true, leased.content.first?.text ?? "")
		XCTAssertTrue(input.texts.isEmpty)
	}

	func testLaunchAppOpensUrlsInTheNamedAppNotTheDefaultBrowser() async throws {
		guard MacOSAppResolver.resolve(name: "TextEdit") != nil else { throw XCTSkip("TextEdit is not installed here") }
		let focus = FakeDesktopFocus(frontmost: 49782, running: Self.targetedRunning)
		let input = FakeDesktopInput()
		let opener = FakeDesktopAppOpener()
		let driver = targetedDriver(focus: focus, input: input, opener: opener)

		let urls: [IPCJSONValue] = [.string("https://example.com/")]
		let reply = await driver.call(
			tool: "launch_app",
			args: ["name": .string("TextEdit"), "urls": .array(urls)],
			outpostId: "pc_mac"
		)
		XCTAssertFalse(reply.isError, reply.content.first?.text ?? "")
		XCTAssertEqual(opener.openedApps.count, 1)
		XCTAssertEqual(opener.openedApps[0].appURL.lastPathComponent, "TextEdit.app")
		XCTAssertEqual(opener.openedApps[0].urls.map(\.absoluteString), ["https://example.com/"])
		XCTAssertTrue(opener.openedApps[0].activates)
		XCTAssertTrue(opener.openedDefaultUrls.isEmpty)

		// foreground:false is handed to the opener, not dropped.
		let background = await driver.call(
			tool: "launch_app",
			args: ["name": .string("TextEdit"), "foreground": .bool(false)],
			outpostId: "pc_mac"
		)
		XCTAssertFalse(background.isError, background.content.first?.text ?? "")
		XCTAssertEqual(opener.openedApps.count, 2)
		XCTAssertFalse(opener.openedApps[1].activates)

		// An unresolvable app name opens nothing — least of all the urls, in the
		// default browser.
		let missing = await driver.call(
			tool: "launch_app",
			args: ["name": .string("DefinitelyNotInstalledApp"), "urls": .array(urls)],
			outpostId: "pc_mac"
		)
		XCTAssertTrue(missing.isError)
		XCTAssertTrue(missing.content.first?.text?.contains("Nothing was opened") == true, missing.content.first?.text ?? "")
		XCTAssertEqual(opener.openedApps.count, 2)
		XCTAssertTrue(opener.openedDefaultUrls.isEmpty)

		// No app named: urls alone keep the old default-handler behaviour.
		let urlOnly = await driver.call(tool: "launch_app", args: ["urls": .array(urls)], outpostId: "pc_mac")
		XCTAssertFalse(urlOnly.isError, urlOnly.content.first?.text ?? "")
		XCTAssertEqual(opener.openedDefaultUrls.map(\.absoluteString), ["https://example.com/"])
	}
	// MARK: - Malformed targets, vanishing windows and hit-testing

	func testAXTreeHeuristicRecognisesShellOnlyTrees() {
		XCTAssertTrue(AXTreeHeuristic.isShellOnly(roles: ["AXWindow", "AXGroup", "AXButton", "AXButton"]))
		XCTAssertFalse(AXTreeHeuristic.isShellOnly(roles: ["AXWindow", "AXWebArea"]))
		XCTAssertFalse(AXTreeHeuristic.isShellOnly(roles: Array(repeating: "AXStaticText", count: 25)))
	}

	func testMalformedExplicitTargetsAreRejectedNotDowngradedToUntargeted() async {
		let focus = FakeDesktopFocus(frontmost: 49782, running: Self.targetedRunning)
		let input = FakeDesktopInput()
		let driver = targetedDriver(focus: focus, input: input)

		// A pid past Int32.max must be refused, not silently read as "no pid".
		let outOfRange = await driver.call(
			tool: "type_text",
			args: ["text": .string("hello"), "pid": .int(2_147_483_648)],
			outpostId: "pc_mac"
		)
		XCTAssertTrue(outOfRange.isError)
		XCTAssertTrue(outOfRange.content.first?.text?.contains("out of range") == true, outOfRange.content.first?.text ?? "")

		let stringPid = await driver.call(
			tool: "type_text",
			args: ["text": .string("hello"), "pid": .string("665")],
			outpostId: "pc_mac"
		)
		XCTAssertTrue(stringPid.isError)
		XCTAssertTrue(stringPid.content.first?.text?.contains("must be an integer") == true, stringPid.content.first?.text ?? "")

		let fractionalWindow = await driver.call(
			tool: "press_key",
			args: ["key": .string("return"), "window_id": .double(1691.5)],
			outpostId: "pc_mac"
		)
		XCTAssertTrue(fractionalWindow.isError)
		XCTAssertTrue(fractionalWindow.content.first?.text?.contains("not an integer") == true, fractionalWindow.content.first?.text ?? "")

		let stringForeground = await driver.call(
			tool: "type_text",
			args: ["text": .string("hello"), "pid": .int(665), "foreground": .string("yes")],
			outpostId: "pc_mac"
		)
		XCTAssertTrue(stringForeground.isError)
		XCTAssertTrue(stringForeground.content.first?.text?.contains("foreground must be true or false") == true, stringForeground.content.first?.text ?? "")

		// Reads reject malformed targets at the same boundary.
		let read = await driver.call(
			tool: "get_window_state",
			args: ["pid": .string("665")],
			outpostId: "pc_mac"
		)
		XCTAssertTrue(read.isError)
		XCTAssertTrue(read.content.first?.text?.contains("must be an integer") == true, read.content.first?.text ?? "")

		XCTAssertTrue(input.texts.isEmpty && input.keys.isEmpty)
		XCTAssertTrue(focus.activatedPids.isEmpty)
	}

	func testBackgroundDeliveryToASpecificWindowIsRejected() async {
		let focus = FakeDesktopFocus(frontmost: 665, running: Self.targetedRunning)
		let input = FakeDesktopInput()
		let driver = targetedDriver(focus: focus, input: input)

		// Even with Chrome frontmost, background key/text addressed to one window would
		// land in whichever of its windows has focus: refused, explicitly.
		let typing = await driver.call(
			tool: "type_text",
			args: ["text": .string("hello"), "pid": .int(665), "window_id": .int(1691), "foreground": .bool(false)],
			outpostId: "pc_mac"
		)
		XCTAssertTrue(typing.isError)
		XCTAssertTrue(typing.content.first?.text?.contains("Background delivery to window_id 1691 is not supported") == true, typing.content.first?.text ?? "")

		let clicking = await driver.call(
			tool: "click",
			args: ["x": .int(10), "y": .int(10), "pid": .int(665), "window_id": .int(1691), "delivery_mode": .string("background")],
			outpostId: "pc_mac"
		)
		XCTAssertTrue(clicking.isError)
		XCTAssertTrue(input.texts.isEmpty && input.clicks.isEmpty)
		XCTAssertTrue(focus.activatedPids.isEmpty)
	}

	func testWindowVanishingOrChangingOwnerDuringActivationSendsNothing() async {
		// Vanishing: the window is gone between resolution and the focus wait.
		let vanishBox = WindowBox(Self.targetedWindows)
		let vanishFocus = FakeDesktopFocus(frontmost: 49782, running: Self.targetedRunning)
		vanishFocus.onActivate = { vanishBox.remove(id: 1691) }
		let vanishInput = FakeDesktopInput()
		let vanishDriver = targetedDriver(focus: vanishFocus, input: vanishInput, windowsBox: vanishBox)
		let vanished = await vanishDriver.call(
			tool: "type_text",
			args: ["text": .string("hello"), "pid": .int(665), "window_id": .int(1691), "foreground": .bool(true)],
			outpostId: "pc_mac"
		)
		XCTAssertTrue(vanished.isError)
		XCTAssertTrue(vanished.content.first?.text?.contains("vanished") == true, vanished.content.first?.text ?? "")
		XCTAssertTrue(vanishInput.texts.isEmpty)

		// Owner change: the same window_id now belongs to the Pim app.
		let ownerBox = WindowBox(Self.targetedWindows)
		let ownerFocus = FakeDesktopFocus(frontmost: 49782, running: Self.targetedRunning)
		ownerFocus.onActivate = {
			ownerBox.set([
				MacOSWindowInfo(id: 1691, pid: 49782, appName: "Pim", title: "Pim", x: 0, y: 0, w: 1440, h: 900, active: true),
				Self.pimWindow,
			])
		}
		let ownerInput = FakeDesktopInput()
		let ownerDriver = targetedDriver(focus: ownerFocus, input: ownerInput, windowsBox: ownerBox)
		let changed = await ownerDriver.call(
			tool: "type_text",
			args: ["text": .string("hello"), "pid": .int(665), "window_id": .int(1691), "foreground": .bool(true)],
			outpostId: "pc_mac"
		)
		XCTAssertTrue(changed.isError)
		XCTAssertTrue(changed.content.first?.text?.contains("changed owner") == true, changed.content.first?.text ?? "")
		XCTAssertTrue(ownerInput.texts.isEmpty)
	}

	func testWindowVanishingBeforeDispatchSendsNothing() async {
		let box = WindowBox(Self.targetedWindows)
		let focus = FakeDesktopFocus(frontmost: 49782, running: Self.targetedRunning)
		// The window is still there while it is brought forward, then vanishes before
		// the dispatch-time re-read.
		var frontmostChecks = 0
		focus.windowFrontmostHandler = { _ in
			frontmostChecks += 1
			if frontmostChecks >= 2 {
				box.remove(id: 1691)
			}
			return true
		}
		let input = FakeDesktopInput()
		let driver = targetedDriver(focus: focus, input: input, windowsBox: box)

		let reply = await driver.call(
			tool: "type_text",
			args: ["text": .string("hello"), "pid": .int(665), "window_id": .int(1691), "foreground": .bool(true)],
			outpostId: "pc_mac"
		)
		XCTAssertTrue(reply.isError)
		XCTAssertTrue(reply.content.first?.text?.contains("vanished between authorisation and dispatch") == true, reply.content.first?.text ?? "")
		XCTAssertTrue(input.texts.isEmpty)
	}

	func testClickHitTestingRejectsTheWrongWindowAtThePoint() async {
		let otherChromeWindow = MacOSWindowInfo(
			id: 1692, pid: 665, appName: "Google Chrome", title: "Other", x: 0, y: 0, w: 1440, h: 900, active: false
		)
		let box = WindowBox(Self.targetedWindows + [otherChromeWindow])
		let focus = FakeDesktopFocus(frontmost: 49782, running: Self.targetedRunning)
		let input = FakeDesktopInput()
		let driver = targetedDriver(focus: focus, input: input, windowsBox: box)

		// Chrome becomes frontmost, but the point is on its other window: a pid check
		// alone would have clicked the wrong window.
		focus.hitWindow = otherChromeWindow
		let wrongWindow = await driver.call(
			tool: "click",
			args: ["x": .int(10), "y": .int(10), "pid": .int(665), "window_id": .int(1691), "foreground": .bool(true)],
			outpostId: "pc_mac"
		)
		XCTAssertTrue(wrongWindow.isError)
		XCTAssertTrue(wrongWindow.content.first?.text?.contains("not window_id 1691") == true, wrongWindow.content.first?.text ?? "")
		XCTAssertTrue(input.clicks.isEmpty)

		// Pid-only: the point is on the Pim window while Chrome is frontmost.
		focus.hitWindow = Self.pimWindow
		let wrongApp = await driver.call(
			tool: "click",
			args: ["x": .int(10), "y": .int(10), "pid": .int(665), "foreground": .bool(true)],
			outpostId: "pc_mac"
		)
		XCTAssertTrue(wrongApp.isError)
		XCTAssertTrue(wrongApp.content.first?.text?.contains("not pid 665") == true, wrongApp.content.first?.text ?? "")
		XCTAssertTrue(input.clicks.isEmpty)

		// The right window at the point: the click goes ahead, aimed at that window.
		focus.hitWindow = Self.chromeWindow
		let ok = await driver.call(
			tool: "click",
			args: ["x": .int(10), "y": .int(10), "pid": .int(665), "window_id": .int(1691), "foreground": .bool(true)],
			outpostId: "pc_mac"
		)
		XCTAssertFalse(ok.isError, ok.content.first?.text ?? "")
		XCTAssertEqual(input.clicks[0].expectedHitWindowId, 1691)
		XCTAssertEqual(input.clicks[0].expectedHitPid, 665)
	}

	func testScrollHitTestingUsesThePointerPoint() async {
		let focus = FakeDesktopFocus(frontmost: 49782, running: Self.targetedRunning)
		let input = FakeDesktopInput()
		let driver = targetedDriver(focus: focus, input: input)

		focus.hitWindow = Self.pimWindow
		let wrong = await driver.call(
			tool: "scroll",
			args: ["direction": .string("down"), "pid": .int(665), "window_id": .int(1691), "foreground": .bool(true)],
			outpostId: "pc_mac"
		)
		XCTAssertTrue(wrong.isError)
		XCTAssertTrue(input.scrolls.isEmpty)

		focus.hitWindow = Self.chromeWindow
		let ok = await driver.call(
			tool: "scroll",
			args: ["direction": .string("down"), "pid": .int(665), "window_id": .int(1691), "foreground": .bool(true)],
			outpostId: "pc_mac"
		)
		XCTAssertFalse(ok.isError, ok.content.first?.text ?? "")
		XCTAssertEqual(input.scrolls[0].expectedHitWindowId, 1691)
	}

	func testFocusedWindowIdentityIsAuthoritativeOverMainWindow() {
		// The requested window is its app's main window, but another window of the
		// same app holds keyboard focus: window-targeted input must be refused, even
		// though the old main-or-focused check would have passed it.
		let requestedFrame = CGRect(x: 0, y: 0, width: 800, height: 600)
		let otherFocused = AXWindowCandidate(
			title: "Modal", frame: CGRect(x: 900, y: 0, width: 400, height: 300),
			pid: 665, isMain: false, isFocused: true
		)
		XCTAssertFalse(AXWindowFocusDecision.decide(
			focused: otherFocused, focusedStatusRaw: 0,
			requestedTitle: "Main", requestedFrame: requestedFrame, requestedPid: 665,
			mainIsRequested: true
		))

		// The focused window is the requested one: passes, main or not.
		let requestedFocused = AXWindowCandidate(
			title: "Main", frame: requestedFrame, pid: 665, isMain: false, isFocused: true
		)
		XCTAssertTrue(AXWindowFocusDecision.decide(
			focused: requestedFocused, focusedStatusRaw: 0,
			requestedTitle: "Main", requestedFrame: requestedFrame, requestedPid: 665,
			mainIsRequested: false
		))

		// A focused window belonging to another app never passes for this pid.
		let foreignFocused = AXWindowCandidate(
			title: "Main", frame: requestedFrame, pid: 49782, isMain: true, isFocused: true
		)
		XCTAssertFalse(AXWindowFocusDecision.decide(
			focused: foreignFocused, focusedStatusRaw: 0,
			requestedTitle: "Main", requestedFrame: requestedFrame, requestedPid: 665,
			mainIsRequested: true
		))

		// No focused window reported / attribute unsupported: the main fallback applies.
		for status: Int32 in [0, -25205, -25212] {
			XCTAssertTrue(AXWindowFocusDecision.decide(
				focused: nil, focusedStatusRaw: status,
				requestedTitle: "Main", requestedFrame: requestedFrame, requestedPid: 665,
				mainIsRequested: true
			))
			XCTAssertFalse(AXWindowFocusDecision.decide(
				focused: nil, focusedStatusRaw: status,
				requestedTitle: "Main", requestedFrame: requestedFrame, requestedPid: 665,
				mainIsRequested: false
			))
		}

		// A transient read error is not "genuinely unavailable": refuse.
		XCTAssertFalse(AXWindowFocusDecision.decide(
			focused: nil, focusedStatusRaw: -25204,
			requestedTitle: "Main", requestedFrame: requestedFrame, requestedPid: 665,
			mainIsRequested: true
		))
	}

	// MARK: - GUI child environment and cross-Space windows

	func testChildEnvironmentAugmentsLaunchServicesPathAndScrubsCredentials() {
		// What a Finder/Dock-launched app inherits: LaunchServices' short PATH, none
		// of the user's bin or Homebrew, plus credential-adjacent variables that must
		// never reach the engine child.
		let env: [String: String] = [
			"PATH": "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
			"HOME": "/Users/anibal",
			"USER": "anibal",
			"PIM_COMPUTER_TOKEN": "pimc_secret",
			"PIM_COMPUTER_TOKEN_FILE": "/tmp/token",
			"PIM_MACOS_HELPER_BIN": "/Applications/PimOutpost.app/Contents/MacOS/pim-outpost-helper",
			"PIM_OUTPOST_IPC_SOCKET": "/tmp/outpost.sock",
			"PIM_KEYCHAIN_ACCOUNT": "pc_mac1",
		]
		let child = OutpostChildEnvironment.childEnvironment(from: env, homeDirectory: "/Users/anibal")
		let entries = (child["PATH"] ?? "").split(separator: ":").map(String.init)
		// Explicit entries first, in order; additions appended without duplicates.
		XCTAssertEqual(Array(entries.prefix(5)), ["/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"])
		XCTAssertTrue(entries.contains("/Users/anibal/.local/bin"))
		XCTAssertTrue(entries.contains("/opt/homebrew/bin"))
		XCTAssertEqual(Set(entries).count, entries.count)
		// Credential scrubbing preserved; unrelated variables kept.
		for key in OutpostChildEnvironment.scrubbedKeys {
			XCTAssertNil(child[key], key)
		}
		XCTAssertEqual(child["HOME"], "/Users/anibal")
		XCTAssertEqual(child["USER"], "anibal")
	}

	func testChildEnvironmentPathAugmentationIsIdempotentAndPreservesExplicitOrder() {
		let once = OutpostChildEnvironment.augmentedPath(existing: "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin", homeDirectory: "/Users/anibal")
		let twice = OutpostChildEnvironment.augmentedPath(existing: once, homeDirectory: "/Users/anibal")
		XCTAssertEqual(twice, once)

		let custom = OutpostChildEnvironment.augmentedPath(existing: "/custom/a:/custom/b", homeDirectory: "/Users/anibal")
		XCTAssertTrue(custom.hasPrefix("/custom/a:/custom/b:"))
		XCTAssertTrue(custom.split(separator: ":").contains("/Users/anibal/.local/bin"))

		// Relative and absolute entries are distinct: only trailing slashes are
		// normalised for duplicate comparison, never leading ones.
		let relative = OutpostChildEnvironment.augmentedPath(existing: "foo/bin:/foo/bin:/usr/bin", homeDirectory: "/Users/anibal")
		XCTAssertEqual(Array(relative.split(separator: ":").prefix(3).map(String.init)), ["foo/bin", "/foo/bin", "/usr/bin"])

		// A trailing-slash spelling of a standard addition is kept once, verbatim,
		// and the plain addition is not appended again.
		let slashed = OutpostChildEnvironment.augmentedPath(existing: "/opt/homebrew/bin/:/usr/bin", homeDirectory: "/Users/anibal")
		let slashedEntries = slashed.split(separator: ":").map(String.init)
		XCTAssertTrue(slashedEntries.contains("/opt/homebrew/bin/"))
		XCTAssertFalse(slashedEntries.contains("/opt/homebrew/bin"))

		// Whitespace is part of an entry's name and is never trimmed away.
		let spaced = OutpostChildEnvironment.augmentedPath(existing: " spaced/bin:/usr/bin", homeDirectory: "/Users/anibal")
		XCTAssertTrue(spaced.hasPrefix(" spaced/bin:"))

		// No PATH at all (and a trailing-slash home) still yields the standard set.
		let bare = OutpostChildEnvironment.augmentedPath(existing: nil, homeDirectory: "/Users/anibal/")
		XCTAssertTrue(bare.hasPrefix("/Users/anibal/.local/bin:/opt/homebrew/bin:"))
		XCTAssertTrue(bare.split(separator: ":").contains("/opt/homebrew/bin"))
	}

	func testOffSpaceWindowResolvesAndActivatesExactlyButTrulyStaleFails() async {
		// The identity list (all Spaces) contains Chrome's fullscreen window even
		// though the on-screen list (current Space only) does not: it resolves and
		// activates exactly. The real bridge's all-windows list is a superset of the
		// on-screen list on any machine with windows.
		let realBridge = MacOSDesktopBridge()
		XCTAssertGreaterThanOrEqual(realBridge.listAllWindows().count, realBridge.listWindows().count)

		let focus = FakeDesktopFocus(frontmost: 49782, running: Self.targetedRunning)
		let input = FakeDesktopInput()
		let driver = targetedDriver(focus: focus, input: input)

		let reply = await driver.call(
			tool: "type_text",
			args: ["text": .string("hello"), "pid": .int(665), "window_id": .int(1691), "foreground": .bool(true)],
			outpostId: "pc_mac"
		)
		XCTAssertFalse(reply.isError, reply.content.first?.text ?? "")
		XCTAssertEqual(focus.activatedPids, [665])
		XCTAssertEqual(input.texts[0].deliverToPid, 665)

		// A window that does not exist on any Space is still refused as stale.
		let stale = await driver.call(
			tool: "type_text",
			args: ["text": .string("hello"), "pid": .int(665), "window_id": .int(999999), "foreground": .bool(true)],
			outpostId: "pc_mac"
		)
		XCTAssertTrue(stale.isError)
		XCTAssertTrue(stale.content.first?.text?.contains("no longer exists") == true, stale.content.first?.text ?? "")
		XCTAssertEqual(input.texts.count, 1)
	}

	func testAXTreeStabilitySignatureDetectsChange() {
		let element = MacOSAXElement(
			index: 1, path: [0], role: "AXTextField", name: "Address and search bar",
			value: "example.com/#before", enabled: true, focused: true, actions: [],
			x: 0, y: 0, w: 100, h: 20
		)
		let changed = MacOSAXElement(
			index: 1, path: [0], role: "AXTextField", name: "Address and search bar",
			value: "example.com/#after", enabled: true, focused: true, actions: [],
			x: 0, y: 0, w: 100, h: 20
		)
		XCTAssertEqual(AXTreeStability.signature([element]), AXTreeStability.signature([element]))
		XCTAssertNotEqual(AXTreeStability.signature([element]), AXTreeStability.signature([changed]))
	}

}

/// Scripted focus: activation brings `pid` forward unless told not to, and
/// `frontmostScript` answers the next frontmost reads in order (a focus change landing
/// between authorisation and dispatch).
private final class FakeDesktopFocus: DesktopFocusControlling, @unchecked Sendable {
	private let lock = NSLock()
	private var frontmost: Int32?
	private let running: Set<Int32>
	var activateSetsFrontmost = true
	var frontmostScript: [Int32?] = []
	var onActivate: (() -> Void)?
	var hitWindow: MacOSWindowInfo?
	var windowFrontmostValue = true
	var windowFrontmostHandler: ((MacOSWindowInfo) -> Bool)?
	var cursorPoint = CGPoint(x: 100, y: 100)
	private(set) var activatedPids: [Int32] = []

	init(frontmost: Int32?, running: Set<Int32>) {
		self.frontmost = frontmost
		self.running = running
	}

	func setFrontmost(_ pid: Int32?) {
		lock.lock()
		defer { lock.unlock() }
		frontmost = pid
		frontmostScript = []
	}

	func frontmostPid() -> Int32? {
		lock.lock()
		defer { lock.unlock() }
		if !frontmostScript.isEmpty { return frontmostScript.removeFirst() }
		return frontmost
	}

	func runningRegularPids() -> Set<Int32> { running }

	func activate(pid: Int32, window: MacOSWindowInfo?) throws {
		lock.lock()
		activatedPids.append(pid)
		if activateSetsFrontmost { frontmost = pid }
		let hook = onActivate
		lock.unlock()
		hook?()
	}

	func isWindowFrontmost(_ window: MacOSWindowInfo) -> Bool {
		windowFrontmostHandler?(window) ?? windowFrontmostValue
	}

	func windowAtPoint(_ point: CGPoint) -> MacOSWindowInfo? {
		hitWindow
	}

	func cursorLocation() -> CGPoint {
		cursorPoint
	}
}

/// The windows a test's driver sees, mutable so a window can vanish or change owner
/// between resolution, preparation and dispatch.
private final class WindowBox: @unchecked Sendable {
	private let lock = NSLock()
	private var value: [MacOSWindowInfo]

	init(_ windows: [MacOSWindowInfo]) {
		value = windows
	}

	var windows: [MacOSWindowInfo] {
		lock.lock()
		defer { lock.unlock() }
		return value
	}

	func set(_ windows: [MacOSWindowInfo]) {
		lock.lock()
		defer { lock.unlock() }
		value = windows
	}

	func remove(id: Int) {
		set(windows.filter { $0.id != id })
	}
}

/// Records posted input instead of sending any; each record carries how the post was aimed.
private final class FakeDesktopInput: DesktopInputPosting, @unchecked Sendable {
	struct MouseCall { let requireFrontmostPid: Int32?; let expectedHitWindowId: Int?; let expectedHitPid: Int32? }
	struct TextCall { let text: String; let deliverToPid: Int32?; let requireFrontmostPid: Int32? }
	struct KeyCall { let keyCode: UInt16; let deliverToPid: Int32?; let requireFrontmostPid: Int32? }
	struct ScrollCall { let requireFrontmostPid: Int32?; let expectedHitWindowId: Int?; let expectedHitPid: Int32? }

	private let lock = NSLock()
	private(set) var clicks: [MouseCall] = []
	private(set) var texts: [TextCall] = []
	private(set) var keys: [KeyCall] = []
	private(set) var scrolls: [ScrollCall] = []

	func postMouseClick(leaseToken: String, epoch: UInt64, quartzPoint: CGPoint, button: MouseButtonKind, clickCount: Int, requireFrontmostPid: Int32?, expectedHitWindowId: Int?, expectedHitPid: Int32?) throws {
		lock.lock()
		defer { lock.unlock() }
		clicks.append(MouseCall(requireFrontmostPid: requireFrontmostPid, expectedHitWindowId: expectedHitWindowId, expectedHitPid: expectedHitPid))
	}

	func postUnicodeText(leaseToken: String, epoch: UInt64, text: String, deliverToPid: Int32?, requireFrontmostPid: Int32?) throws {
		lock.lock()
		defer { lock.unlock() }
		texts.append(TextCall(text: text, deliverToPid: deliverToPid, requireFrontmostPid: requireFrontmostPid))
	}

	func postKey(leaseToken: String, epoch: UInt64, keyCode: UInt16, flags: CGEventFlags, deliverToPid: Int32?, requireFrontmostPid: Int32?) throws {
		lock.lock()
		defer { lock.unlock() }
		keys.append(KeyCall(keyCode: keyCode, deliverToPid: deliverToPid, requireFrontmostPid: requireFrontmostPid))
	}

	func postScroll(leaseToken: String, epoch: UInt64, deltaX: Int32, deltaY: Int32, requireFrontmostPid: Int32?, expectedHitWindowId: Int?, expectedHitPid: Int32?) throws {
		lock.lock()
		defer { lock.unlock() }
		scrolls.append(ScrollCall(requireFrontmostPid: requireFrontmostPid, expectedHitWindowId: expectedHitWindowId, expectedHitPid: expectedHitPid))
	}
}

/// Records app/URL opens instead of launching anything.
private final class FakeDesktopAppOpener: DesktopAppOpening, @unchecked Sendable {
	struct AppCall { let appURL: URL; let urls: [URL]; let activates: Bool }

	private let lock = NSLock()
	private(set) var openedApps: [AppCall] = []
	private(set) var openedDefaultUrls: [URL] = []

	func open(appURL: URL, urls: [URL], activates: Bool) async throws -> (name: String?, pid: Int32) {
		recordApp(appURL: appURL, urls: urls, activates: activates)
		return (appURL.deletingPathExtension().lastPathComponent, 4242)
	}

	func open(urls: [URL]) async throws {
		recordDefault(urls: urls)
	}

	private func recordApp(appURL: URL, urls: [URL], activates: Bool) {
		lock.lock()
		defer { lock.unlock() }
		openedApps.append(AppCall(appURL: appURL, urls: urls, activates: activates))
	}

	private func recordDefault(urls: [URL]) {
		lock.lock()
		defer { lock.unlock() }
		openedDefaultUrls.append(contentsOf: urls)
	}
}
