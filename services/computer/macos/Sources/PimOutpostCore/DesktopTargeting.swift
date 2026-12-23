import CoreGraphics
import Foundation

/// What kind of input a desktop mutation sends, for target-delivery decisions: keyboard and
/// unicode text can be posted to one pid without stealing focus (`CGEvent.postToPid`); mouse
/// and scroll events act at a screen point, so they cannot be aimed at a background app.
public enum DesktopInputKind: Sendable {
	case keyboard
	case mouse
	case scroll
}

/// The window/app one desktop call names, as the caller wrote it. `nil` means unspecified,
/// which is not the same as an explicit answer.
public struct DesktopTargetRequest: Equatable, Sendable {
	public var pid: Int32?
	public var windowId: Int?
	public var foreground: Bool?
	public var deliveryMode: String?

	public init(pid: Int32? = nil, windowId: Int? = nil, foreground: Bool? = nil, deliveryMode: String? = nil) {
		self.pid = pid
		self.windowId = windowId
		self.foreground = foreground
		self.deliveryMode = deliveryMode
	}

	/// The explicit foreground answer, if either spelling gave one. Throws when the two
	/// spellings disagree or the delivery mode is not one this driver understands.
	public func explicitForeground() throws -> Bool? {
		let fromMode: Bool?
		switch deliveryMode?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
		case nil, "":
			fromMode = nil
		case "foreground":
			fromMode = true
		case "background":
			fromMode = false
		case let other:
			throw DesktopBridgeError.invalidArgument(
				"Unknown delivery_mode \"\(other)\": use \"foreground\" or \"background\". Nothing was sent."
			)
		}
		if let foreground, let fromMode, foreground != fromMode {
			throw DesktopBridgeError.invalidArgument(
				"Conflicting foreground (\(foreground)) and delivery_mode (\"\(deliveryMode ?? "")\") targets: name one. Nothing was sent."
			)
		}
		return foreground ?? fromMode
	}
}

/// A call's target, resolved against the windows and running apps there actually are.
/// Untargeted calls keep the driver's original behaviour (input goes to the frontmost app);
/// targeted calls are either brought to the front or delivered to their pid only, never
/// silently sent wherever focus happens to be.
public enum ResolvedDesktopTarget: Equatable, Sendable {
	case untargeted
	case foreground(pid: Int32, windowId: Int?)
	case background(pid: Int32, windowId: Int?)

	public var pid: Int32? {
		switch self {
		case .untargeted: return nil
		case .foreground(let pid, _), .background(let pid, _): return pid
		}
	}

	public var windowId: Int? {
		switch self {
		case .untargeted: return nil
		case .foreground(_, let windowId), .background(_, let windowId): return windowId
		}
	}

	public var isForeground: Bool {
		if case .foreground = self { return true }
		return false
	}
}

/// Pure target resolution, separated from AppKit/AX so the stale, conflicting and
/// focus-mismatch cases are unit-testable without a real desktop.
public enum DesktopTargetResolver {
	/// Resolves `request` against `windows` (as `desktop_look` lists them) and the pids of
	/// the running regular GUI apps. `defaultForegroundWhenTargeted` is true for mutations
	/// (a targeted call names where input must land, so the target is brought to the front,
	/// matching the engine's own foreground default) and false for reads (reading a
	/// background window's tree must not steal focus).
	public static func resolve(
		request: DesktopTargetRequest,
		windows: [MacOSWindowInfo],
		runningRegularPids: Set<Int32>,
		defaultForegroundWhenTargeted: Bool = true
	) throws -> ResolvedDesktopTarget {
		if let pid = request.pid, pid <= 0 {
			throw DesktopBridgeError.invalidArgument("pid \(pid) is not a process: desktop_look lists the running apps. Nothing was sent.")
		}
		if let windowId = request.windowId, windowId <= 0 {
			throw DesktopBridgeError.invalidArgument("window_id \(windowId) is not a window: desktop_look lists the windows. Nothing was sent.")
		}

		var window: MacOSWindowInfo?
		if let windowId = request.windowId {
			guard let found = windows.first(where: { $0.id == windowId }) else {
				throw DesktopBridgeError.elementNotFound(
					"window_id \(windowId) no longer exists: desktop_look lists the current windows; read or look again before acting. Nothing was sent."
				)
			}
			window = found
		}
		if let pid = request.pid, let window, window.pid != pid {
			throw DesktopBridgeError.invalidArgument(
				"Conflicting targets: window_id \(window.id) belongs to pid \(window.pid) (\(window.appName)), not pid \(pid). Nothing was sent."
			)
		}

		guard let pid = request.pid ?? window?.pid else {
			// A foreground answer with no target has nothing to bring forward; the call
			// stays untargeted, exactly as it behaved before targets were honoured.
			_ = try request.explicitForeground()
			return .untargeted
		}
		guard runningRegularPids.contains(pid) else {
			throw DesktopBridgeError.elementNotFound(
				"pid \(pid) is not a running regular GUI app on this desktop: list_apps shows what is running. Nothing was sent."
			)
		}

		let foreground = try request.explicitForeground() ?? defaultForegroundWhenTargeted
		/// `window` as a value, for the window id the target carries.
		let windowId = window?.id
		return foreground ? .foreground(pid: pid, windowId: windowId) : .background(pid: pid, windowId: windowId)
	}
}

/// One accessibility window, reduced to the fields selection needs.
public struct AXWindowCandidate: Equatable, Sendable {
	public let title: String
	public let frame: CGRect
	public let pid: Int32
	public let isMain: Bool
	public let isFocused: Bool

	public init(title: String, frame: CGRect, pid: Int32, isMain: Bool, isFocused: Bool) {
		self.title = title
		self.frame = frame
		self.pid = pid
		self.isMain = isMain
		self.isFocused = isFocused
	}
}

/// Chooses the one accessibility window a read (or a raise) means. When the caller named a
/// window — by title, or by the frame `desktop_look` reported for its window_id — the choice
/// must match that naming or fail; falling back to some other window of the app would
/// silently read the wrong window.
public enum AXWindowSelector {
	/// How far an accessibility frame may drift from the reported window frame and still be
	/// the same window, in points.
	public static let frameTolerance: CGFloat = 2

	public static func select(
		candidates: [AXWindowCandidate],
		requestedTitle: String?,
		requestedFrame: CGRect?
	) throws -> AXWindowCandidate {
		guard !candidates.isEmpty else {
			throw DesktopBridgeError.elementNotFound("No accessible windows to choose from.")
		}
		let named = (requestedTitle != nil && !(requestedTitle ?? "").isEmpty) || requestedFrame != nil
		if named {
			let matches = candidates.filter { candidate in
				if let requestedTitle, !requestedTitle.isEmpty, candidate.title != requestedTitle { return false }
				if let requestedFrame {
					let f = candidate.frame
					if abs(f.origin.x - requestedFrame.origin.x) > frameTolerance
						|| abs(f.origin.y - requestedFrame.origin.y) > frameTolerance
						|| abs(f.size.width - requestedFrame.size.width) > frameTolerance
						|| abs(f.size.height - requestedFrame.size.height) > frameTolerance
					{ return false }
				}
				return true
			}
			if matches.count == 1 { return matches[0] }
			let wanted = requestedTitle.map { "titled \"\($0)\"" } ?? "at the reported frame"
			if matches.isEmpty {
				let available = candidates.map { "\"\($0.title)\"" }.joined(separator: ", ")
				throw DesktopBridgeError.elementNotFound(
					"No accessible window \(wanted): the app exposes \(available). Nothing was read from a different window."
				)
			}
			throw DesktopBridgeError.elementNotFound(
				"\(matches.count) accessible windows match \(wanted): give the window_id from desktop_look to name one. Nothing was read."
			)
		}
		if let main = candidates.first(where: \.isMain) { return main }
		if let focused = candidates.first(where: \.isFocused) { return focused }
		return candidates[0]
	}
}

/// The `AXError` names, so an accessibility failure says what macOS actually answered
/// instead of an opaque enum index.
public enum AXErrorNames {
	public static func name(forRawValue raw: Int32) -> String {
		switch raw {
		case 0: return "kAXErrorSuccess"
		case -25200: return "kAXErrorFailure"
		case -25201: return "kAXErrorIllegalArgument"
		case -25202: return "kAXErrorInvalidUIElement"
		case -25203: return "kAXErrorInvalidUIElementObserver"
		case -25204: return "kAXErrorCannotComplete"
		case -25205: return "kAXErrorAttributeUnsupported"
		case -25206: return "kAXErrorActionUnsupported"
		case -25207: return "kAXErrorNotificationUnsupported"
		case -25208: return "kAXErrorNotImplemented"
		case -25209: return "kAXErrorNotificationAlreadyRegistered"
		case -25210: return "kAXErrorNotificationNotRegistered"
		case -25211: return "kAXErrorAPIDisabled"
		case -25212: return "kAXErrorNoValue"
		case -25213: return "kAXErrorParameterizedAttributeUnsupported"
		case -25214: return "kAXErrorNotEnoughPrecision"
		default: return "kAXErrorUnknown"
		}
	}

	/// `AXError -25205 (kAXErrorAttributeUnsupported)`, for error messages.
	public static func describe(rawValue: Int32) -> String {
		"AXError \(rawValue) (\(name(forRawValue: rawValue)))"
	}
}

/// Key/text input posted to one pid, or to the frontmost app; mouse/scroll input aimed
/// at a point on screen. Targeted key/text is PID-directed (`deliverToPid`) even when
/// foreground delivery was verified, so a focus change after the check cannot redirect
/// it to another app. Mouse/scroll cannot be PID-directed: they carry
/// `requireFrontmostPid` plus a hit expectation, both re-verified inside the bridge
/// immediately before posting — the window actually at the point must be the target
/// window (or belong to the target pid), because a frontmost app's window need not be
/// the one under the point.
public protocol DesktopInputPosting: Sendable {
	func postMouseClick(
		leaseToken: String,
		epoch: UInt64,
		quartzPoint: CGPoint,
		button: MouseButtonKind,
		clickCount: Int,
		requireFrontmostPid: Int32?,
		expectedHitWindowId: Int?,
		expectedHitPid: Int32?
	) throws
	func postUnicodeText(leaseToken: String, epoch: UInt64, text: String, deliverToPid: Int32?, requireFrontmostPid: Int32?) throws
	func postKey(leaseToken: String, epoch: UInt64, keyCode: UInt16, flags: CGEventFlags, deliverToPid: Int32?, requireFrontmostPid: Int32?) throws
	func postScroll(
		leaseToken: String,
		epoch: UInt64,
		deltaX: Int32,
		deltaY: Int32,
		requireFrontmostPid: Int32?,
		expectedHitWindowId: Int?,
		expectedHitPid: Int32?
	) throws
}

/// Focus and running-app facts the driver needs to aim input, behind a seam so tests can
/// script focus changes (including one landing between authorisation and dispatch) without
/// a real desktop.
public protocol DesktopFocusControlling: Sendable {
	func frontmostPid() -> Int32?
	func runningRegularPids() -> Set<Int32>
	/// Brings the app (and the named window, when there is one) forward. Activation is not
	/// proof of focus: the driver still waits for the frontmost pid to become the target.
	func activate(pid: Int32, window: MacOSWindowInfo?) throws
	/// Whether `window` currently holds keyboard focus — the difference between
	/// "Chrome is frontmost", "this Chrome window is main" and "this Chrome window is
	/// the one receiving keys". Focused-window identity is authoritative when readable.
	func isWindowFrontmost(_ window: MacOSWindowInfo) -> Bool
	/// The on-screen window at a Quartz point, frontmost first, when there is one.
	func windowAtPoint(_ point: CGPoint) -> MacOSWindowInfo?
	/// Where the pointer is, for hit-testing scroll input (which acts at the pointer).
	func cursorLocation() -> CGPoint
}

/// Whether the requested window is the one that has keyboard focus. The app's focused
/// window is authoritative when it can be read: a window can stay *main* while a
/// different window (or a modal in another window) holds focus, so "main OR focused"
/// on the requested window would pass key/text aimed at this window while another
/// window of the same app receives it. The main-window fallback applies only when
/// focus is genuinely unavailable (no focused window reported, or the attribute is
/// unsupported/has no value) — never when a different window is focused, and never on
/// a transient read error.
public enum AXWindowFocusDecision {
	public static func decide(
		focused: AXWindowCandidate?,
		focusedStatusRaw: Int32,
		requestedTitle: String,
		requestedFrame: CGRect,
		requestedPid: Int32,
		mainIsRequested: Bool
	) -> Bool {
		if let focused {
			guard focused.pid == requestedPid else { return false }
			return (try? AXWindowSelector.select(
				candidates: [focused],
				requestedTitle: requestedTitle,
				requestedFrame: requestedFrame
			)) != nil
		}
		guard focusedStatusRaw == 0 || focusedStatusRaw == -25205 || focusedStatusRaw == -25212 else {
			return false
		}
		return mainIsRequested
	}
}

/// A comparable fingerprint of one accessibility-tree walk, for the read path's
/// bounded freshness check: Chromium's renderer tree can lag a navigation or text
/// edit, so consecutive walks are compared (roles, names, values, focus and frames)
/// and the read returns the first walk that repeats — never a single possibly-stale
/// snapshot presented as current. (A tree Chromium itself keeps stale is returned
/// as-is after the bounded tries; this does not claim freshness it cannot observe.)
public enum AXTreeStability {
	public static func signature(_ elements: [MacOSAXElement]) -> [String] {
		elements.map { "\($0.role)|\($0.name)|\($0.value ?? "")|\($0.focused)|\($0.x),\($0.y),\($0.w)x\($0.h)" }
	}
}

/// A tree that is only an app's native shell: too few elements to contain any web
/// content, and no `AXWebArea`. Chromium produces exactly this while its renderer
/// accessibility exposure is off, even though `AXWindows` is already non-empty.
public enum AXTreeHeuristic {
	public static func isShellOnly(roles: [String]) -> Bool {
		roles.count < 20 && !roles.contains("AXWebArea")
	}
}

/// Opens an app, and the URLs it was given, in that app — never in whichever app happens to
/// be the default handler. Behind a seam so routing is testable without launching anything.
public protocol DesktopAppOpening: Sendable {
	func open(appURL: URL, urls: [URL], activates: Bool) async throws -> (name: String?, pid: Int32)
	/// No app was named: the urls go to the system's default handler, as before.
	func open(urls: [URL]) async throws
}
