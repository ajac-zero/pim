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

	public init(id: Int, pid: Int32, appName: String, title: String, x: Int, y: Int, w: Int, h: Int, active: Bool) {
		self.id = id
		self.pid = pid
		self.appName = appName
		self.title = title
		self.x = x
		self.y = y
		self.w = w
		self.h = h
		self.active = active
	}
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

	public init(index: Int, path: [Int], role: String, name: String, value: String?, enabled: Bool, focused: Bool, actions: [String], x: Int, y: Int, w: Int, h: Int) {
		self.index = index
		self.path = path
		self.role = role
		self.name = name
		self.value = value
		self.enabled = enabled
		self.focused = focused
		self.actions = actions
		self.x = x
		self.y = y
		self.w = w
		self.h = h
	}
}

public enum DesktopBridgeError: Error, Equatable, Sendable {
	case permissionBlocked(String)
	case displayUnavailable(String)
	case invalidArgument(String)
	case elementNotFound(String)
	case leaseDenied(DesktopLeaseError)
	case captureFailed(String)
	/// The app or window input was aimed at is not the one in front, or does not exist any
	/// more: the input was not sent anywhere.
	case targetMismatch(String)
}

extension DesktopBridgeError: LocalizedError {
	/// The case's own message. Without this, `localizedDescription` renders an enum as
	/// `PimOutpostCore.DesktopBridgeError error 3`, which hides why anything failed.
	public var errorDescription: String? {
		switch self {
		case .permissionBlocked(let message), .displayUnavailable(let message), .invalidArgument(let message),
			.elementNotFound(let message), .captureFailed(let message), .targetMismatch(let message):
			return message
		case .leaseDenied(let leaseError):
			return "Desktop control lease denied: \(leaseError)"
		}
	}
}

/// Real macOS desktop implementation using ScreenCaptureKit, Accessibility (`AXUIElement`),
/// `CGEvent`, and `VideoToolbox` H.264 encoding.
///
/// Compile-checked on macOS CI; interactive permission prompts, real screen frames, and live
/// `CGEvent` injection require manual verification on a real logged-in Mac session.
public final class MacOSDesktopBridge: @unchecked Sendable, DesktopInputPosting {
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

	/// Windows on the current Space (what a screenshot can show, and what pointer
	/// hit-testing may aim at).
	public func listWindows() -> [MacOSWindowInfo] {
		windowsList(option: [.optionOnScreenOnly, .excludeDesktopElements])
	}

	/// Every normal-layer window that exists, on any Space — including a fullscreen
	/// window on another Space, which `.optionOnScreenOnly` omits entirely. This is
	/// the identity lookup for targeted calls: a window on another Space exists and
	/// can be activated/raised exactly; one absent from *this* list is truly stale.
	/// Never used for pointer hit-testing (a point can only be on the current Space).
	public func listAllWindows() -> [MacOSWindowInfo] {
		windowsList(option: [.optionAll, .excludeDesktopElements])
	}

	private func windowsList(option options: CGWindowListOption) -> [MacOSWindowInfo] {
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
		try readWindowAccessibilityTree(pid: pid, windowId: nil, windowTitle: windowTitle, limit: limit)
	}

	/// Reads one window's accessibility tree: the window `windowId` (as `desktop_look`
	/// listed it) or `windowTitle` names, or the app's main window when neither is given.
	/// A named window that cannot be matched fails instead of reading a different one.
	public func readWindowAccessibilityTree(
		pid: Int32,
		windowId: Int?,
		windowTitle: String? = nil,
		limit: Int = 400
	) throws -> (snapshotId: String, windowTitle: String, elements: [MacOSAXElement], truncated: Bool) {
		guard PermissionInspector.hasAccessibilityAccess(prompt: false) else {
			throw DesktopBridgeError.permissionBlocked("Accessibility permission required in System Settings")
		}
		let appElement = AXUIElementCreateApplication(pid)
		AXUIElementSetMessagingTimeout(appElement, 2.0)

		var requestedFrame: CGRect?
		var requestedTitle = windowTitle
		if let windowId {
			guard let reported = listAllWindows().first(where: { $0.id == windowId }) else {
				throw DesktopBridgeError.elementNotFound(
					"window_id \(windowId) no longer exists: desktop_look lists the current windows; look or read again. Nothing was read."
				)
			}
			guard reported.pid == pid else {
				throw DesktopBridgeError.targetMismatch(
					"Conflicting targets: window_id \(windowId) (\"\(reported.title)\") belongs to pid \(reported.pid) (\(reported.appName)), not pid \(pid). Nothing was read."
				)
			}
			requestedFrame = CGRect(x: reported.x, y: reported.y, width: reported.w, height: reported.h)
			if requestedTitle == nil { requestedTitle = reported.title }
		}

		// Chromium exposes `AXWindows` as an empty list (a successful read) until its
		// accessibility tree is switched on, and its renderer content stays out of the
		// tree until then; the focused/main window node exists either way. Ask for the
		// tree the documented way — the `AXEnhancedUserInterface` handshake assistive
		// technology uses — then read again, bounded. The actual AXError is kept either
		// way, so a failure says what macOS answered instead of an opaque code.
		var windowsRef: CFTypeRef?
		var status = AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute as CFString, &windowsRef)
		guard status == .success else {
			throw DesktopBridgeError.elementNotFound(
				"Could not read the windows of pid \(pid): \(AXErrorNames.describe(rawValue: status.rawValue)). "
					+ "The app may not be running, may have no windows, or may not expose accessibility."
			)
		}
		var axWindows = windowsRef as? [AXUIElement] ?? []
		if axWindows.isEmpty {
			enableChromiumAccessibility(appElement: appElement)
			for _ in 0..<10 where axWindows.isEmpty {
				Thread.sleep(forTimeInterval: 0.15)
				windowsRef = nil
				status = AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute as CFString, &windowsRef)
				axWindows = windowsRef as? [AXUIElement] ?? []
			}
		}

		/// Each candidate beside the element it came from, so selection never has to
		/// re-find its window.
		var pairs: [(candidate: AXWindowCandidate, element: AXUIElement)] = axWindows.map {
			(candidate: axCandidate($0, pid: pid), element: $0)
		}
		if pairs.isEmpty {
			// Keep the actual AXError from the windows read in the message, and fall back
			// only to the app's own focused/main window node — verified to belong to pid.
			var focusedRef: CFTypeRef?
			if AXUIElementCopyAttributeValue(appElement, kAXFocusedWindowAttribute as CFString, &focusedRef) == .success,
				let focused = axElement(focusedRef), axPid(focused) == pid
			{
				pairs = [(candidate: axCandidate(focused, pid: pid), element: focused)]
			} else if AXUIElementCopyAttributeValue(appElement, kAXMainWindowAttribute as CFString, &focusedRef) == .success,
				let main = axElement(focusedRef), axPid(main) == pid
			{
				pairs = [(candidate: axCandidate(main, pid: pid), element: main)]
			}
		}
		guard !pairs.isEmpty else {
			throw DesktopBridgeError.elementNotFound(
				"Pid \(pid) exposes no accessible windows (AXWindows read \(AXErrorNames.describe(rawValue: status.rawValue)) with no windows, and no focused/main window). "
					+ "For Chrome, its accessibility tree is off until an assistive client asks for it; if it stays off, act by x and y from desktop_look instead."
			)
		}
		let chosen = try AXWindowSelector.select(
			candidates: pairs.map(\.candidate),
			requestedTitle: requestedTitle,
			requestedFrame: requestedFrame
		)
		guard chosen.pid == pid, let index = pairs.firstIndex(where: { $0.candidate == chosen }) else {
			throw DesktopBridgeError.targetMismatch(
				"The accessible window \"\(chosen.title)\" belongs to pid \(chosen.pid), not pid \(pid): refusing to read a different app's window."
			)
		}
		let chosenWindow = pairs[index].element
		let resolvedTitle = chosen.title
		AXUIElementSetMessagingTimeout(chosenWindow, 2.0)

		let geometry = currentGeometry()
		let mainDisplay = geometry.mainDisplay ?? DisplayDescriptor(id: 0, bounds: CGRect(x: 0, y: 0, width: 1440, height: 900), backingScaleFactor: 1.0, isMain: true)
		let captureW = mainDisplay.backingPixelWidth
		let captureH = mainDisplay.backingPixelHeight

		func collectElements() -> (elements: [MacOSAXElement], truncated: Bool) {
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
			return (collected, truncated)
		}

		// Nudge Chromium's renderer tree: reading the focused element is what makes
		// some builds refresh the tree they then hand out. Bounded and read-only
		// (the accessibility handshake above is the exposure-changing step, and it
		// is named as such where it happens).
		var focusedUIRef: CFTypeRef?
		if AXUIElementCopyAttributeValue(appElement, kAXFocusedUIElementAttribute as CFString, &focusedUIRef) == .success,
			let focusedUI = axElement(focusedUIRef)
		{
			_ = axString(focusedUI, kAXValueAttribute)
			_ = axString(focusedUI, kAXTitleAttribute)
		}

		var (collected, truncated) = collectElements()
		// `AXWindows` can already be populated while Chromium's renderer exposure is
		// still off, leaving only the native shell (a handful of buttons, no web
		// content). That is the same handshake as the empty-windows case: ask once,
		// then re-walk boundedly until the real tree appears or the tries run out.
		if AXTreeHeuristic.isShellOnly(roles: collected.map(\.role)) {
			enableChromiumAccessibility(appElement: appElement)
			for _ in 0..<6 where AXTreeHeuristic.isShellOnly(roles: collected.map(\.role)) {
				Thread.sleep(forTimeInterval: 0.15)
				(collected, truncated) = collectElements()
			}
		}
		// Freshness: a renderer tree can lag the navigation/edit it describes (the
		// omnibox showing typed text under the previous page's title is the observed
		// shape). Re-walk boundedly until two consecutive walks agree, and return
		// the agreeing walk — a single walk's success is not presented as proof its
		// contents are current.
		var previousSignature = AXTreeStability.signature(collected)
		for _ in 0..<4 {
			Thread.sleep(forTimeInterval: 0.12)
			let again = collectElements()
			let signature = AXTreeStability.signature(again.elements)
			collected = again.elements
			truncated = again.truncated
			if signature == previousSignature { break }
			previousSignature = signature
		}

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

	/// The pid an accessibility element belongs to, when it will say.
	private func axPid(_ element: AXUIElement) -> Int32? {
		var pid: pid_t = 0
		return AXUIElementGetPid(element, &pid) == .success ? pid : nil
	}

	private func axCandidate(_ element: AXUIElement, pid: Int32) -> AXWindowCandidate {
		AXWindowCandidate(
			title: axString(element, kAXTitleAttribute) ?? "",
			frame: axFrame(element),
			pid: axPid(element) ?? pid,
			isMain: axBool(element, kAXMainAttribute) ?? false,
			isFocused: axBool(element, kAXFocusedAttribute) ?? false
		)
	}

	/// Chromium (and Electron) keep their accessibility tree off until an assistive
	/// client asks for it with the `AXEnhancedUserInterface` attribute — the handshake
	/// VoiceOver itself uses. This is not a read-only query: setting the attribute
	/// changes the app's accessibility exposure for as long as it stays set, which is
	/// the point of the handshake (the app builds and exposes its tree). Chrome refuses
	/// it on the app and window elements (`kAXErrorNotImplemented`/
	/// `kAXErrorAttributeUnsupported`, ignored here) and accepts it on the window's
	/// children, after which its windows and renderer tree appear. No relaunch, flag or
	/// settings change is involved; apps that do not support the attribute simply refuse
	/// it and nothing changes.
	private func enableChromiumAccessibility(appElement: AXUIElement) {
		var targets: [AXUIElement] = [appElement]
		for attribute in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
			var ref: CFTypeRef?
			guard AXUIElementCopyAttributeValue(appElement, attribute as CFString, &ref) == .success,
				let window = axElement(ref)
			else { continue }
			targets.append(window)
			var childrenRef: CFTypeRef?
			if AXUIElementCopyAttributeValue(window, kAXChildrenAttribute as CFString, &childrenRef) == .success,
				let children = childrenRef as? [AXUIElement]
			{
				targets.append(contentsOf: children)
			}
		}
		for target in targets {
			_ = AXUIElementSetAttributeValue(target, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
		}
	}

	/// Raises the one window `window` (as `desktop_look` listed it) names, for a foreground
	/// activation. Fails rather than raising a different window of the app.
	public func raiseWindow(_ window: MacOSWindowInfo) throws {
		guard PermissionInspector.hasAccessibilityAccess(prompt: false) else {
			throw DesktopBridgeError.permissionBlocked("Accessibility permission required in System Settings")
		}
		let appElement = AXUIElementCreateApplication(window.pid)
		AXUIElementSetMessagingTimeout(appElement, 2.0)
		var windowsRef: CFTypeRef?
		var status = AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute as CFString, &windowsRef)
		var axWindows = windowsRef as? [AXUIElement] ?? []
		if status == .success, axWindows.isEmpty {
			enableChromiumAccessibility(appElement: appElement)
			for _ in 0..<10 where axWindows.isEmpty {
				Thread.sleep(forTimeInterval: 0.15)
				windowsRef = nil
				status = AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute as CFString, &windowsRef)
				axWindows = windowsRef as? [AXUIElement] ?? []
			}
		}
		guard status == .success, !axWindows.isEmpty else {
			throw DesktopBridgeError.elementNotFound(
				"Could not read the windows of pid \(window.pid) to raise window_id \(window.id): \(AXErrorNames.describe(rawValue: status.rawValue))."
			)
		}
		let frame = CGRect(x: window.x, y: window.y, width: window.w, height: window.h)
		let candidates = axWindows.map { axCandidate($0, pid: window.pid) }
		let chosen = try AXWindowSelector.select(candidates: candidates, requestedTitle: window.title, requestedFrame: frame)
		guard let index = candidates.firstIndex(of: chosen) else {
			throw DesktopBridgeError.targetMismatch("window_id \(window.id) could not be matched to an accessible window. Nothing was raised.")
		}
		let raiseStatus = AXUIElementPerformAction(axWindows[index], kAXRaiseAction as CFString)
		guard raiseStatus == .success else {
			throw DesktopBridgeError.targetMismatch(
				"Raising window_id \(window.id) (\"\(window.title)\") failed: \(AXErrorNames.describe(rawValue: raiseStatus.rawValue)). Nothing was sent."
			)
		}
	}

	/// The pid of the app currently in front, when there is one.
	public func frontmostPid() -> Int32? {
		NSWorkspace.shared.frontmostApplication?.processIdentifier
	}

	/// The frontmost on-screen window at a Quartz point, as `desktop_look` would list
	/// it, when a normal-layer window is there.
	public func windowInfoAtPoint(_ point: CGPoint) -> MacOSWindowInfo? {
		let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
		guard let rawList = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
			return nil
		}
		let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1
		for item in rawList {
			let layer = item[kCGWindowLayer as String] as? Int ?? -1
			if layer != 0 { continue }
			guard let id = item[kCGWindowNumber as String] as? Int,
				let pid = item[kCGWindowOwnerPID as String] as? Int32,
				let boundsDict = item[kCGWindowBounds as String] as? NSDictionary,
				let bounds = CGRect(dictionaryRepresentation: boundsDict),
				bounds.contains(point)
			else { continue }
			return MacOSWindowInfo(
				id: id,
				pid: pid,
				appName: item[kCGWindowOwnerName as String] as? String ?? "",
				title: item[kCGWindowName as String] as? String ?? "",
				x: Int(bounds.origin.x.rounded()),
				y: Int(bounds.origin.y.rounded()),
				w: Int(bounds.width.rounded()),
				h: Int(bounds.height.rounded()),
				active: pid == frontPid
			)
		}
		return nil
	}

	/// Whether `window` is the window that has keyboard focus right now. The app's
	/// `AXFocusedWindow` is authoritative when readable (see `AXWindowFocusDecision`):
	/// being the main window is not enough, because another window of the same app can
	/// hold focus while this one stays main. The focused element's pid must verify as
	/// the requested app's; an element that will not say its pid is refused.
	public func isWindowMainOrFocused(_ window: MacOSWindowInfo) -> Bool {
		guard PermissionInspector.hasAccessibilityAccess(prompt: false) else { return false }
		let appElement = AXUIElementCreateApplication(window.pid)
		AXUIElementSetMessagingTimeout(appElement, 2.0)
		let frame = CGRect(x: window.x, y: window.y, width: window.w, height: window.h)

		var focusedRef: CFTypeRef?
		let focusedStatus = AXUIElementCopyAttributeValue(appElement, kAXFocusedWindowAttribute as CFString, &focusedRef)
		var focused: AXWindowCandidate?
		if focusedStatus == .success, let focusedElement = axElement(focusedRef) {
			focused = AXWindowCandidate(
				title: axString(focusedElement, kAXTitleAttribute) ?? "",
				frame: axFrame(focusedElement),
				// -1 when the element will not say its pid: ownership unverified, refused.
				pid: axPid(focusedElement) ?? -1,
				isMain: axBool(focusedElement, kAXMainAttribute) ?? false,
				isFocused: true
			)
		}

		/// Only consulted when focus is unavailable (see the decision's fallback rules).
		var mainIsRequested = false
		if focused == nil {
			var windowsRef: CFTypeRef?
			if AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute as CFString, &windowsRef) == .success,
				let axWindows = windowsRef as? [AXUIElement], !axWindows.isEmpty
			{
				let candidates = axWindows.map { axCandidate($0, pid: window.pid) }
				mainIsRequested = (try? AXWindowSelector.select(
					candidates: candidates,
					requestedTitle: window.title,
					requestedFrame: frame
				))?.isMain ?? false
			}
		}

		return AXWindowFocusDecision.decide(
			focused: focused,
			focusedStatusRaw: focusedStatus.rawValue,
			requestedTitle: window.title,
			requestedFrame: frame,
			requestedPid: window.pid,
			mainIsRequested: mainIsRequested
		)
	}

	// MARK: - Input Injection (`CGEvent`, guarded by exclusive lease + epoch)

	public func postMouseClick(
		leaseToken: String,
		epoch: UInt64,
		quartzPoint: CGPoint,
		button: MouseButtonKind = .left,
		clickCount: Int = 1,
		requireFrontmostPid: Int32? = nil,
		expectedHitWindowId: Int? = nil,
		expectedHitPid: Int32? = nil
	) throws {
		try verifyInputAccess(leaseToken: leaseToken, epoch: epoch)
		try verifyFrontmost(requireFrontmostPid)
		try verifyHit(point: quartzPoint, expectedWindowId: expectedHitWindowId, expectedPid: expectedHitPid)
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

	public func postUnicodeText(
		leaseToken: String,
		epoch: UInt64,
		text: String,
		deliverToPid: Int32? = nil,
		requireFrontmostPid: Int32? = nil
	) throws {
		try verifyInputAccess(leaseToken: leaseToken, epoch: epoch)
		try verifyFrontmost(requireFrontmostPid)
		let utf16 = Array(text.utf16)
		guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
			let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
		else {
			throw DesktopBridgeError.captureFailed("Could not create keyboard CGEvent")
		}
		down.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
		up.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
		postKeyEvents(down: down, up: up, deliverToPid: deliverToPid)
	}

	public func postKey(
		leaseToken: String,
		epoch: UInt64,
		keyCode: UInt16,
		flags: CGEventFlags = [],
		deliverToPid: Int32? = nil,
		requireFrontmostPid: Int32? = nil
	) throws {
		try verifyInputAccess(leaseToken: leaseToken, epoch: epoch)
		try verifyFrontmost(requireFrontmostPid)
		guard let down = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: true),
			let up = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: false)
		else {
			throw DesktopBridgeError.captureFailed("Could not create key CGEvent")
		}
		down.flags = flags
		up.flags = flags
		leaseManager.recordKeyDown(keyCode)
		postKeyEvents(down: down, up: up, deliverToPid: deliverToPid)
		leaseManager.recordKeyUp(keyCode)
	}

	public func postScroll(
		leaseToken: String,
		epoch: UInt64,
		deltaX: Int32,
		deltaY: Int32,
		requireFrontmostPid: Int32? = nil,
		expectedHitWindowId: Int? = nil,
		expectedHitPid: Int32? = nil
	) throws {
		try verifyInputAccess(leaseToken: leaseToken, epoch: epoch)
		try verifyFrontmost(requireFrontmostPid)
		// Scroll acts at the pointer, so the hit test is at the pointer's position now.
		let cursor = CGEvent(source: nil)?.location ?? .zero
		try verifyHit(point: cursor, expectedWindowId: expectedHitWindowId, expectedPid: expectedHitPid)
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

	/// The last check before posting: aimed input goes only to the app that is actually in
	/// front now, so a focus change after authorisation fails closed instead of typing
	/// into whatever the user happened to switch to.
	private func verifyFrontmost(_ requiredPid: Int32?) throws {
		guard let requiredPid else { return }
		let frontmost = frontmostPid()
		guard frontmost == requiredPid else {
			throw DesktopBridgeError.targetMismatch(
				"Input was aimed at pid \(requiredPid), but pid \(frontmost.map(String.init) ?? "none") is in front now: nothing was sent. "
					+ "Bring the target forward (foreground) or aim the call at the app in front."
			)
		}
	}

	/// The window actually at `point` must be the expected one. A frontmost-pid check
	/// alone is not enough for mouse/scroll: the target app can be frontmost while
	/// another app's window covers the point (or a second window of the same app does).
	private func verifyHit(point: CGPoint, expectedWindowId: Int?, expectedPid: Int32?) throws {
		guard expectedWindowId != nil || expectedPid != nil else { return }
		guard let hit = windowInfoAtPoint(point) else {
			throw DesktopBridgeError.targetMismatch(
				"No normal window is at (\(Int(point.x)), \(Int(point.y))) now: nothing was sent."
			)
		}
		if let expectedWindowId, hit.id != expectedWindowId {
			throw DesktopBridgeError.targetMismatch(
				"Window_id \(hit.id) (\"\(hit.title)\", pid \(hit.pid)) is at the point now, not window_id \(expectedWindowId): nothing was sent."
			)
		}
		if let expectedPid, hit.pid != expectedPid {
			throw DesktopBridgeError.targetMismatch(
				"Pid \(hit.pid) (\"\(hit.title)\") is at the point now, not pid \(expectedPid): nothing was sent."
			)
		}
	}

	/// Posts a key down/up pair either to the frontmost app (the HID tap) or only to
	/// `deliverToPid` (`postToPid`, which needs no focus change). Never both.
	private func postKeyEvents(down: CGEvent, up: CGEvent, deliverToPid: Int32?) {
		if let deliverToPid {
			down.postToPid(deliverToPid)
			up.postToPid(deliverToPid)
		} else {
			down.post(tap: .cghidEventTap)
			up.post(tap: .cghidEventTap)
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

	/// The element a copied attribute value holds, when it holds one (a conditional
	/// downcast to `AXUIElement` is rejected by the compiler, so check the type id).
	private func axElement(_ ref: CFTypeRef?) -> AXUIElement? {
		guard let ref, CFGetTypeID(ref) == AXUIElementGetTypeID() else { return nil }
		return (ref as! AXUIElement)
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
