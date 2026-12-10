import AppKit
import ApplicationServices
import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers
import VideoToolbox

public struct MacOSWindowInfo: Codable, Equatable, Sendable {
	public let id: Int
	public let pid: Int32
	public let appName: String
	public let title: String
	public let x: Int
	public let y: Int
	public let w: Int
	public let h: Int
	public let active: Bool
}

public struct MacOSAXElement: Codable, Equatable, Sendable {
	public let index: Int
	public let path: [Int]
	public let role: String
	public let name: String
	public let value: String?
	public let enabled: Bool
	public let focused: Bool
	public let actions: [String]
	public let x: Int
	public let y: Int
	public let w: Int
	public let h: Int
}

public enum DesktopBridgeError: Error, Equatable, Sendable {
	case permissionBlocked(String)
	case displayUnavailable(String)
	case invalidArgument(String)
	case elementNotFound(String)
	case leaseDenied(DesktopLeaseError)
	case captureFailed(String)
}

/// Real macOS desktop implementation using ScreenCaptureKit, Accessibility (`AXUIElement`),
/// `CGEvent`, and `VideoToolbox` H.264 encoding.
///
/// Compile-checked on macOS CI; interactive permission prompts, real screen frames, and live
/// `CGEvent` injection require manual verification on a real logged-in Mac session.
public final class MacOSDesktopBridge: @unchecked Sendable {
	public let leaseManager: DesktopLeaseManager
	private let snapshotLock = NSLock()
	private var snapshots: [String: (pid: Int32, elements: [MacOSAXElement])] = [:]
	private var snapshotCounter = 0

	public init(leaseManager: DesktopLeaseManager = DesktopLeaseManager()) {
		self.leaseManager = leaseManager
	}

	// MARK: - Display geometry

	public func currentGeometry() -> DisplayCoordinateMapper {
		var displayCount: UInt32 = 0
		CGGetActiveDisplayList(0, nil, &displayCount)
		guard displayCount > 0 else { return DisplayCoordinateMapper(displays: []) }
		var ids = [CGDirectDisplayID](repeating: 0, count: Int(displayCount))
		CGGetActiveDisplayList(displayCount, &ids, &displayCount)
		let mainId = CGMainDisplayID()
		let descriptors = ids.prefix(Int(displayCount)).map { id -> DisplayDescriptor in
			let bounds = CGDisplayBounds(id)
			let mode = CGDisplayCopyDisplayMode(id)
			let pixelW = Double(mode?.pixelWidth ?? Int(bounds.width))
			let scale = bounds.width > 0 ? max(1.0, pixelW / bounds.width) : 1.0
			return DisplayDescriptor(id: id, bounds: bounds, backingScaleFactor: scale, isMain: id == mainId)
		}
		return DisplayCoordinateMapper(displays: descriptors)
	}

	// MARK: - On-demand capture (ScreenCaptureKit)

	/// Captures a single PNG screenshot of the main (or specified) display on demand via ScreenCaptureKit.
	/// Fails closed if Screen Recording permission has not been granted.
	public func captureDesktopPNG(displayId: CGDirectDisplayID? = nil) async throws -> (png: Data, widthPx: Int, heightPx: Int, display: DisplayDescriptor) {
		guard PermissionInspector.hasScreenRecordingAccess() else {
			throw DesktopBridgeError.permissionBlocked("Screen Recording permission required in System Settings")
		}
		let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
		let targetId = displayId ?? CGMainDisplayID()
		guard let scDisplay = content.displays.first(where: { $0.displayID == targetId }) ?? content.displays.first else {
			throw DesktopBridgeError.displayUnavailable("No active display found")
		}

		let geometry = currentGeometry()
		let descriptor = geometry.displays.first(where: { $0.id == scDisplay.displayID })
			?? DisplayDescriptor(
				id: scDisplay.displayID,
				bounds: CGRect(x: 0, y: 0, width: scDisplay.width, height: scDisplay.height),
				backingScaleFactor: 1.0,
				isMain: true
			)

		let filter = SCContentFilter(display: scDisplay, excludingWindows: [])
		let config = SCStreamConfiguration()
		config.width = descriptor.backingPixelWidth
		config.height = descriptor.backingPixelHeight
		config.pixelFormat = kCVPixelFormatType_32BGRA
		config.showsCursor = true

		let cgImage: CGImage
		if #available(macOS 14.0, *) {
			cgImage = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
		} else {
			cgImage = try await captureSingleFrameFallback(filter: filter, configuration: config)
		}

		guard let pngData = encodePNG(cgImage) else {
			throw DesktopBridgeError.captureFailed("Could not encode PNG screenshot")
		}
		return (pngData, cgImage.width, cgImage.height, descriptor)
	}

	private func captureSingleFrameFallback(filter: SCContentFilter, configuration: SCStreamConfiguration) async throws -> CGImage {
		final class SingleFrameOutput: NSObject, SCStreamOutput, @unchecked Sendable {
			private let lock = NSLock()
			private var continuation: CheckedContinuation<CGImage, Error>?

			init(continuation: CheckedContinuation<CGImage, Error>) {
				self.continuation = continuation
			}

			func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
				guard type == .screen, let pixelBuffer = sampleBuffer.imageBuffer else { return }
				let ciImage = CIImage(cvPixelBuffer: pixelBuffer)
				let context = CIContext()
				guard let image = context.createCGImage(ciImage, from: ciImage.extent) else { return }
				lock.lock()
				let cont = continuation
				continuation = nil
				lock.unlock()
				cont?.resume(returning: image)
			}

			func fail(_ error: Error) {
				lock.lock()
				let cont = continuation
				continuation = nil
				lock.unlock()
				cont?.resume(throwing: error)
			}
		}

		let stream = SCStream(filter: filter, configuration: configuration, delegate: nil)
		let queue = DispatchQueue(label: "dev.pim.outpost.capture.single")
		let image: CGImage = try await withCheckedThrowingContinuation { continuation in
			let output = SingleFrameOutput(continuation: continuation)
			do {
				try stream.addStreamOutput(output, type: .screen, sampleHandlerQueue: queue)
				stream.startCapture { error in
					if let error { output.fail(error) }
				}
			} catch {
				output.fail(error)
			}
		}
		try? await stream.stopCapture()
		return image
	}

	private func encodePNG(_ image: CGImage) -> Data? {
		let data = NSMutableData()
		guard let dest = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil) else {
			return nil
		}
		CGImageDestinationAddImage(dest, image, nil)
		guard CGImageDestinationFinalize(dest) else { return nil }
		return data as Data
	}

	// MARK: - Windows & Accessibility (`AXUIElement`)

	public func listWindows() -> [MacOSWindowInfo] {
		let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
		guard let rawList = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
			return []
		}
		let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
		var windows: [MacOSWindowInfo] = []
		for item in rawList {
			let layer = item[kCGWindowLayer as String] as? Int ?? -1
			if layer != 0 { continue }
			guard let id = item[kCGWindowNumber as String] as? Int,
				let pid = item[kCGWindowOwnerPID as String] as? Int32,
				let boundsDict = item[kCGWindowBounds as String] as? NSDictionary,
				let bounds = CGRect(dictionaryRepresentation: boundsDict)
			else {
				continue
			}
			let appName = item[kCGWindowOwnerName as String] as? String ?? ""
			let title = item[kCGWindowName as String] as? String ?? ""
			windows.append(MacOSWindowInfo(
				id: id,
				pid: pid,
				appName: appName,
				title: title,
				x: Int(bounds.origin.x.rounded()),
				y: Int(bounds.origin.y.rounded()),
				w: Int(bounds.width.rounded()),
				h: Int(bounds.height.rounded()),
				active: pid == frontPid
			))
		}
		return windows
	}

	public func readWindowAccessibilityTree(
		pid: Int32,
		windowTitle: String? = nil,
		limit: Int = 400
	) throws -> (snapshotId: String, windowTitle: String, elements: [MacOSAXElement], truncated: Bool) {
		guard PermissionInspector.hasAccessibilityAccess(prompt: false) else {
			throw DesktopBridgeError.permissionBlocked("Accessibility permission required in System Settings")
		}
		let appElement = AXUIElementCreateApplication(pid)
		var windowsRef: CFTypeRef?
		let status = AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute as CFString, &windowsRef)
		guard status == .success, let axWindows = windowsRef as? [AXUIElement], !axWindows.isEmpty else {
			throw DesktopBridgeError.elementNotFound("No accessible windows for pid \(pid)")
		}

		let chosenWindow: AXUIElement
		if let wanted = windowTitle, !wanted.isEmpty {
			chosenWindow = axWindows.first { axString($0, kAXTitleAttribute) == wanted } ?? axWindows[0]
		} else {
			chosenWindow = axWindows[0]
		}
		let resolvedTitle = axString(chosenWindow, kAXTitleAttribute) ?? ""

		let geometry = currentGeometry()
		let mainDisplay = geometry.mainDisplay ?? DisplayDescriptor(id: 0, bounds: CGRect(x: 0, y: 0, width: 1440, height: 900), backingScaleFactor: 1.0, isMain: true)
		let captureW = mainDisplay.backingPixelWidth
		let captureH = mainDisplay.backingPixelHeight

		var collected: [MacOSAXElement] = []
		var truncated = false

		func walk(_ el: AXUIElement, path: [Int]) {
			if collected.count >= limit {
				truncated = true
				return
			}
			let role = axString(el, kAXRoleAttribute) ?? "AXUnknown"
			let title = axString(el, kAXTitleAttribute) ?? axString(el, kAXDescriptionAttribute) ?? ""
			let value = axString(el, kAXValueAttribute)
			let enabled = axBool(el, kAXEnabledAttribute) ?? true
			let focused = axBool(el, kAXFocusedAttribute) ?? false
			let actions = axActions(el)
			let frame = axFrame(el)
			let mapped = geometry.quartzRectToCapturePixels(
				rect: frame,
				display: mainDisplay,
				captureWidthPx: captureW,
				captureHeightPx: captureH
			)
			collected.append(MacOSAXElement(
				index: collected.count + 1,
				path: path,
				role: role,
				name: title,
				value: value,
				enabled: enabled,
				focused: focused,
				actions: actions,
				x: mapped.x,
				y: mapped.y,
				w: mapped.w,
				h: mapped.h
			))

			var childrenRef: CFTypeRef?
			if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &childrenRef) == .success,
				let children = childrenRef as? [AXUIElement]
			{
				for (idx, child) in children.enumerated() {
					if collected.count >= limit {
						truncated = true
						break
					}
					walk(child, path: path + [idx])
				}
			}
		}

		walk(chosenWindow, path: [0])

		snapshotLock.lock()
		snapshotCounter += 1
		let snapshotId = "s\(snapshotCounter)"
		snapshots[snapshotId] = (pid: pid, elements: collected)
		if snapshots.count > 20, let oldest = snapshots.keys.sorted().first {
			snapshots.removeValue(forKey: oldest)
		}
		snapshotLock.unlock()

		return (snapshotId, resolvedTitle, collected, truncated)
	}

	// MARK: - Input Injection (`CGEvent`, guarded by exclusive lease + epoch)

	public func postMouseClick(
		leaseToken: String,
		epoch: UInt64,
		quartzPoint: CGPoint,
		button: MouseButtonKind = .left,
		clickCount: Int = 1
	) throws {
		try verifyInputAccess(leaseToken: leaseToken, epoch: epoch)
		let (downType, upType, cgButton): (CGEventType, CGEventType, CGMouseButton) = {
			switch button {
			case .left: return (.leftMouseDown, .leftMouseUp, .left)
			case .right: return (.rightMouseDown, .rightMouseUp, .right)
			case .middle: return (.otherMouseDown, .otherMouseUp, .center)
			}
		}()

		for step in 1...max(1, clickCount) {
			guard let down = CGEvent(mouseEventSource: nil, mouseType: downType, mouseCursorPosition: quartzPoint, mouseButton: cgButton),
				let up = CGEvent(mouseEventSource: nil, mouseType: upType, mouseCursorPosition: quartzPoint, mouseButton: cgButton)
			else {
				throw DesktopBridgeError.captureFailed("Could not create mouse CGEvent")
			}
			down.setIntegerValueField(.mouseEventClickState, value: Int64(step))
			up.setIntegerValueField(.mouseEventClickState, value: Int64(step))
			leaseManager.recordButtonDown(button)
			down.post(tap: .cghidEventTap)
			up.post(tap: .cghidEventTap)
			leaseManager.recordButtonUp(button)
		}
	}

	public func postUnicodeText(leaseToken: String, epoch: UInt64, text: String) throws {
		try verifyInputAccess(leaseToken: leaseToken, epoch: epoch)
		let utf16 = Array(text.utf16)
		guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
			let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
		else {
			throw DesktopBridgeError.captureFailed("Could not create keyboard CGEvent")
		}
		down.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
		up.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
		down.post(tap: .cghidEventTap)
		up.post(tap: .cghidEventTap)
	}

	public func postKey(leaseToken: String, epoch: UInt64, keyCode: UInt16, flags: CGEventFlags = []) throws {
		try verifyInputAccess(leaseToken: leaseToken, epoch: epoch)
		guard let down = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: true),
			let up = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: false)
		else {
			throw DesktopBridgeError.captureFailed("Could not create key CGEvent")
		}
		down.flags = flags
		up.flags = flags
		leaseManager.recordKeyDown(keyCode)
		down.post(tap: .cghidEventTap)
		up.post(tap: .cghidEventTap)
		leaseManager.recordKeyUp(keyCode)
	}

	public func postScroll(leaseToken: String, epoch: UInt64, deltaX: Int32, deltaY: Int32) throws {
		try verifyInputAccess(leaseToken: leaseToken, epoch: epoch)
		guard let event = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: deltaY, wheel2: deltaX, wheel3: 0) else {
			throw DesktopBridgeError.captureFailed("Could not create scroll CGEvent")
		}
		event.post(tap: .cghidEventTap)
	}

	/// Preempts any active agent desktop control lease when the signed-in owner interacts via the live viewer.
	public func preemptAgentForViewerInput() {
		if leaseManager.currentLease != nil {
			let plan = leaseManager.userTakeoverOrPause(pause: false)
			applyReleasePlan(plan)
		}
	}

	/// Posts an owner interactive viewer pointer event (move, down, up, wheel) in Quartz coordinates.
	public func postViewerPointerEvent(
		phase: String,
		button: MouseButtonKind,
		quartzPoint: CGPoint,
		deltaX: Int32 = 0,
		deltaY: Int32 = 0
	) {
		guard PermissionInspector.hasAccessibilityAccess(prompt: false) else { return }
		preemptAgentForViewerInput()
		if phase == "wheel" {
			if let event = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: deltaY, wheel2: deltaX, wheel3: 0) {
				event.post(tap: .cghidEventTap)
			}
			return
		}
		let cgButton: CGMouseButton = {
			switch button {
			case .left: return .left
			case .right: return .right
			case .middle: return .center
			}
		}()
		let eventType: CGEventType = {
			switch (phase, button) {
			case ("down", .left): return .leftMouseDown
			case ("up", .left): return .leftMouseUp
			case ("down", .right): return .rightMouseDown
			case ("up", .right): return .rightMouseUp
			case ("down", .middle): return .otherMouseDown
			case ("up", .middle): return .otherMouseUp
			default: return .mouseMoved
			}
		}()
		if let event = CGEvent(mouseEventSource: nil, mouseType: eventType, mouseCursorPosition: quartzPoint, mouseButton: cgButton) {
			event.post(tap: .cghidEventTap)
		}
	}

	/// Posts an owner interactive viewer keyboard event.
	public func postViewerKeyEvent(keyCode: UInt16, down: Bool, flags: CGEventFlags = []) {
		guard PermissionInspector.hasAccessibilityAccess(prompt: false) else { return }
		preemptAgentForViewerInput()
		if let event = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: down) {
			event.flags = flags
			event.post(tap: .cghidEventTap)
		}
	}

	/// Posts owner interactive viewer Unicode text input.
	public func postViewerUnicodeText(_ text: String) {
		guard PermissionInspector.hasAccessibilityAccess(prompt: false), !text.isEmpty else { return }
		preemptAgentForViewerInput()
		let utf16 = Array(text.utf16)
		if let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
			let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
		{
			down.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
			up.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
			down.post(tap: .cghidEventTap)
			up.post(tap: .cghidEventTap)
		}
	}

	/// Immediately posts synthetic key-up and mouse-up events for everything in a takeover release plan.
	public func applyReleasePlan(_ plan: TakeoverReleasePlan) {
		guard PermissionInspector.hasAccessibilityAccess(prompt: false) else { return }
		for keyCode in plan.keysToRelease {
			if let up = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: false) {
				up.post(tap: .cghidEventTap)
			}
		}
		let loc = CGEvent(source: nil)?.location ?? .zero
		for button in plan.buttonsToRelease {
			let (upType, cgButton): (CGEventType, CGMouseButton) = {
				switch button {
				case .left: return (.leftMouseUp, .left)
				case .right: return (.rightMouseUp, .right)
				case .middle: return (.otherMouseUp, .center)
				}
			}()
			if let up = CGEvent(mouseEventSource: nil, mouseType: upType, mouseCursorPosition: loc, mouseButton: cgButton) {
				up.post(tap: .cghidEventTap)
			}
		}
	}

	private func verifyInputAccess(leaseToken: String, epoch: UInt64) throws {
		guard PermissionInspector.hasAccessibilityAccess(prompt: false) else {
			throw DesktopBridgeError.permissionBlocked("Accessibility permission required in System Settings")
		}
		do {
			try leaseManager.validateMutation(leaseToken: leaseToken, epoch: epoch)
		} catch let leaseError as DesktopLeaseError {
			throw DesktopBridgeError.leaseDenied(leaseError)
		}
	}

	// MARK: - AX helpers

	private func axString(_ el: AXUIElement, _ attr: String) -> String? {
		var value: CFTypeRef?
		guard AXUIElementCopyAttributeValue(el, attr as CFString, &value) == .success else { return nil }
		return value as? String
	}

	private func axBool(_ el: AXUIElement, _ attr: String) -> Bool? {
		var value: CFTypeRef?
		guard AXUIElementCopyAttributeValue(el, attr as CFString, &value) == .success else { return nil }
		return (value as? NSNumber)?.boolValue
	}

	private func axActions(_ el: AXUIElement) -> [String] {
		var names: CFArray?
		guard AXUIElementCopyActionNames(el, &names) == .success, let list = names as? [String] else { return [] }
		return list
	}

	private func axFrame(_ el: AXUIElement) -> CGRect {
		var posRef: CFTypeRef?
		var sizeRef: CFTypeRef?
		var pos = CGPoint.zero
		var size = CGSize.zero
		if AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posRef) == .success,
			let pv = posRef, CFGetTypeID(pv) == AXValueGetTypeID()
		{
			AXValueGetValue(pv as! AXValue, .cgPoint, &pos)
		}
		if AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &sizeRef) == .success,
			let sv = sizeRef, CFGetTypeID(sv) == AXValueGetTypeID()
		{
			AXValueGetValue(sv as! AXValue, .cgSize, &size)
		}
		return CGRect(origin: pos, size: size)
	}
}

/// Hardware-accelerated H.264 encoder wrapper (`VideoToolbox`) producing Annex-B NAL units
/// compatible with `web/src/lib/computer-screen.ts` WebCodecs `VideoDecoder`.
public final class MacOSH264Encoder: @unchecked Sendable {
	private var session: VTCompressionSession?
	private let onEncodedFrame: @Sendable (Data, Bool, Int64) -> Void

	public init(
		width: Int,
		height: Int,
		bitrateBps: Int = 3_000_000,
		onEncodedFrame: @escaping @Sendable (Data, Bool, Int64) -> Void
	) throws {
		self.onEncodedFrame = onEncodedFrame
		var created: VTCompressionSession?
		let status = VTCompressionSessionCreate(
			allocator: kCFAllocatorDefault,
			width: Int32(width),
			height: Int32(height),
			codecType: kCMVideoCodecType_H264,
			encoderSpecification: nil,
			imageBufferAttributes: nil,
			compressedDataAllocator: nil,
			outputCallback: nil,
			refcon: nil,
			compressionSessionOut: &created
		)
		guard status == noErr, let vtSession = created else {
			throw DesktopBridgeError.captureFailed("VTCompressionSessionCreate failed (\(status))")
		}
		VTSessionSetProperty(vtSession, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
		VTSessionSetProperty(vtSession, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_H264_Baseline_AutoLevel)
		VTSessionSetProperty(vtSession, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
		VTSessionSetProperty(vtSession, key: kVTCompressionPropertyKey_AverageBitRate, value: NSNumber(value: bitrateBps))
		VTSessionSetProperty(vtSession, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: NSNumber(value: 60))
		VTCompressionSessionPrepareToEncodeFrames(vtSession)
		self.session = vtSession
	}

	deinit {
		invalidate()
	}

	public func encode(pixelBuffer: CVPixelBuffer, timestampUs: Int64, forceKeyframe: Bool = false) {
		guard let session else { return }
		let pts = CMTime(value: timestampUs, timescale: 1_000_000)
		let frameProps: CFDictionary? = forceKeyframe
			? ([kVTEncodeFrameOptionKey_ForceKeyFrame as String: true] as CFDictionary)
			: nil
		let callback = self.onEncodedFrame
		VTCompressionSessionEncodeFrame(
			session,
			imageBuffer: pixelBuffer,
			presentationTimeStamp: pts,
			duration: .invalid,
			frameProperties: frameProps,
			infoFlagsOut: nil
		) { status, _, sampleBuffer in
			guard status == noErr, let sampleBuffer else { return }
			guard let (annexB, isKey) = Self.extractAnnexB(from: sampleBuffer) else { return }
			callback(annexB, isKey, timestampUs)
		}
	}

	public func invalidate() {
		if let session {
			VTCompressionSessionInvalidate(session)
		}
		session = nil
	}

	private static func extractAnnexB(from sampleBuffer: CMSampleBuffer) -> (Data, Bool)? {
		let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[CFString: Any]]
		let notSync = attachments?.first?[kCMSampleAttachmentKey_NotSync] as? Bool ?? false
		let isKeyframe = !notSync

		var spsList: [Data] = []
		var ppsList: [Data] = []
		if isKeyframe, let formatDesc = CMSampleBufferGetFormatDescription(sampleBuffer) {
			var spsPtr: UnsafePointer<UInt8>?
			var spsSize = 0
			var ppsPtr: UnsafePointer<UInt8>?
			var ppsSize = 0
			if CMVideoFormatDescriptionGetH264ParameterSetAtIndex(formatDesc, parameterSetIndex: 0, parameterSetPointerOut: &spsPtr, parameterSetSizeOut: &spsSize, parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil) == noErr,
				let spsPtr
			{
				spsList.append(Data(bytes: spsPtr, count: spsSize))
			}
			if CMVideoFormatDescriptionGetH264ParameterSetAtIndex(formatDesc, parameterSetIndex: 1, parameterSetPointerOut: &ppsPtr, parameterSetSizeOut: &ppsSize, parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil) == noErr,
				let ppsPtr
			{
				ppsList.append(Data(bytes: ppsPtr, count: ppsSize))
			}
		}

		guard let dataBuffer = CMSampleBufferGetDataBuffer(sampleBuffer) else { return nil }
		var lengthAtOffset = 0
		var totalLength = 0
		var dataPointer: UnsafeMutablePointer<Int8>?
		guard CMBlockBufferGetDataPointer(dataBuffer, atOffset: 0, lengthAtOffsetOut: &lengthAtOffset, totalLengthOut: &totalLength, dataPointerOut: &dataPointer) == kCMBlockBufferNoErr,
			let dataPointer
		else {
			return nil
		}
		let avcc = Data(bytes: dataPointer, count: totalLength)
		let annexB = MediaPlaneFraming.avccToAnnexB(avcc: avcc, spsList: spsList, ppsList: ppsList, isKeyframe: isKeyframe)
		return (annexB, isKeyframe)
	}
}
