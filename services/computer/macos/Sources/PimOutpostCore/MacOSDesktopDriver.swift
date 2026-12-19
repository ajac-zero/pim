import AppKit
import ApplicationServices
import CoreGraphics
import CoreMedia
import Foundation
import ScreenCaptureKit

/// Maps Pim / Cua Driver key names and modifier names to macOS Carbon virtual key codes and `CGEventFlags`.
public enum MacOSKeyMap {
	public struct KeyChord: Equatable, Sendable {
		public let keyCode: UInt16
		public let flags: CGEventFlags

		public init(keyCode: UInt16, flags: CGEventFlags) {
			self.keyCode = keyCode
			self.flags = flags
		}
	}

	private static let specialKeys: [String: UInt16] = [
		"return": 36, "enter": 36,
		"tab": 48,
		"space": 49, " ": 49,
		"backspace": 51, "delete": 117, "del": 117,
		"escape": 53, "esc": 53,
		"left": 123, "arrowleft": 123,
		"right": 124, "arrowright": 124,
		"down": 125, "arrowdown": 125,
		"up": 126, "arrowup": 126,
		"home": 115, "end": 119,
		"pageup": 116, "page_up": 116,
		"pagedown": 121, "page_down": 121,
		"f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
		"f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
		"a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
		"b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
		"1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29,
		"]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35,
		"l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "`": 50,
	]

	private static let modifierFlags: [String: CGEventFlags] = [
		"cmd": .maskCommand, "command": .maskCommand, "meta": .maskCommand, "super": .maskCommand,
		"ctrl": .maskControl, "control": .maskControl,
		"alt": .maskAlternate, "option": .maskAlternate,
		"shift": .maskShift,
	]

	/// Parses a key combination like `["cmd", "shift", "p"]` or `"ctrl+c"` into a virtual key code and modifier flags.
	public static func parseChord(_ keys: [String]) -> KeyChord? {
		var flags: CGEventFlags = []
		var primaryKeyCode: UInt16?
		for raw in keys {
			let normalized = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
			if normalized.isEmpty { continue }
			if let mod = modifierFlags[normalized] {
				flags.insert(mod)
			} else if let code = specialKeys[normalized] {
				primaryKeyCode = code
			} else {
				return nil
			}
		}
		guard let keyCode = primaryKeyCode else { return nil }
		return KeyChord(keyCode: keyCode, flags: flags)
	}

	public static func parseKeyString(_ raw: String) -> KeyChord? {
		let parts = raw.split(separator: "+").map(String.init)
		return parseChord(parts)
	}
}

public struct DriverContentPart: Codable, Equatable, Sendable {
	public let type: String
	public let text: String?
	public let data: String?
	public let mimeType: String?

	public static func text(_ value: String) -> DriverContentPart {
		DriverContentPart(type: "text", text: value, data: nil, mimeType: nil)
	}

	public static func image(base64: String, mimeType: String) -> DriverContentPart {
		DriverContentPart(type: "image", text: nil, data: base64, mimeType: mimeType)
	}
}

public struct DriverToolResponse: Codable, Equatable, Sendable {
	public let content: [DriverContentPart]
	public let isError: Bool

	public init(content: [DriverContentPart], isError: Bool = false) {
		self.content = content
		self.isError = isError
	}
}

/// Resolves macOS application display names and bundle identifiers across standard, system,
/// utilities, user, and Cryptex application directories.
public enum MacOSAppResolver {
	public static func defaultSearchDirectories(homeDirectory: String = NSHomeDirectory()) -> [String] {
		[
			"/Applications",
			"/Applications/Utilities",
			(homeDirectory as NSString).appendingPathComponent("Applications"),
			"/System/Applications",
			"/System/Applications/Utilities",
			"/System/Cryptexes/App/System/Applications",
		]
	}

	public static func resolve(
		name: String,
		searchDirectories: [String]? = nil,
		homeDirectory: String = NSHomeDirectory(),
		fileManager: FileManager = .default,
		bundleIdLookup: (String) -> URL? = { NSWorkspace.shared.urlForApplication(withBundleIdentifier: $0) },
		runningAppLookup: (String) -> URL? = { target in
			NSWorkspace.shared.runningApplications.first(where: {
				$0.activationPolicy == .regular && ($0.localizedName?.caseInsensitiveCompare(target) == .orderedSame)
			})?.bundleURL
		},
		workspacePathLookup: (String) -> String? = { NSWorkspace.shared.fullPath(forApplication: $0) }
	) -> URL? {
		let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
		guard !trimmed.isEmpty else { return nil }

		// 1. Explicit filesystem path to an .app bundle.
		if trimmed.hasPrefix("/") || trimmed.hasPrefix("~/") {
			let expanded = (trimmed as NSString).expandingTildeInPath
			var isDir: ObjCBool = false
			if fileManager.fileExists(atPath: expanded, isDirectory: &isDir), isDir.boolValue {
				return URL(fileURLWithPath: expanded)
			}
		}

		// 2. Bundle identifier lookup (e.g. com.apple.TextEdit, com.apple.calculator).
		if let byBundleId = bundleIdLookup(trimmed), fileManager.fileExists(atPath: byBundleId.path) {
			return byBundleId
		}

		let baseName: String
		if trimmed.lowercased().hasSuffix(".app") {
			baseName = String(trimmed.dropLast(4))
		} else {
			baseName = trimmed
		}
		guard !baseName.isEmpty else { return nil }
		let targetBaseLower = baseName.lowercased()
		let targetBundleLower = "\(targetBaseLower).app"

		let dirs = searchDirectories ?? defaultSearchDirectories(homeDirectory: homeDirectory)

		// 3. Exact (case-insensitive) bundle filename match across all search directories.
		// Always enumerate directory entries so case-insensitive APFS returns the canonical on-disk casing.
		for dir in dirs {
			guard let entries = try? fileManager.contentsOfDirectory(atPath: dir).sorted() else {
				continue
			}
			let exactTarget = "\(baseName).app"
			if let exactEntry = entries.first(where: { $0 == exactTarget }) {
				let fullPath = (dir as NSString).appendingPathComponent(exactEntry)
				var entryIsDir: ObjCBool = false
				if fileManager.fileExists(atPath: fullPath, isDirectory: &entryIsDir), entryIsDir.boolValue {
					return URL(fileURLWithPath: fullPath)
				}
			}
			for entry in entries where entry.lowercased() == targetBundleLower {
				let fullPath = (dir as NSString).appendingPathComponent(entry)
				var entryIsDir: ObjCBool = false
				if fileManager.fileExists(atPath: fullPath, isDirectory: &entryIsDir), entryIsDir.boolValue {
					return URL(fileURLWithPath: fullPath)
				}
			}
		}

		// 4. Info.plist CFBundleDisplayName / CFBundleName exact case-insensitive match.
		for dir in dirs {
			guard let entries = try? fileManager.contentsOfDirectory(atPath: dir).sorted() else {
				continue
			}
			for entry in entries where entry.lowercased().hasSuffix(".app") {
				let bundlePath = (dir as NSString).appendingPathComponent(entry)
				let plistPath = (bundlePath as NSString).appendingPathComponent("Contents/Info.plist")
				guard let data = try? Data(contentsOf: URL(fileURLWithPath: plistPath)),
					let dict = try? PropertyListSerialization.propertyList(from: data, options: [], format: nil) as? [String: Any]
				else {
					continue
				}
				let displayName = (dict["CFBundleDisplayName"] as? String)?.lowercased()
				let bundleName = (dict["CFBundleName"] as? String)?.lowercased()
				if displayName == targetBaseLower || bundleName == targetBaseLower {
					return URL(fileURLWithPath: bundlePath)
				}
			}
		}

		// 5. Fallback: running regular application localizedName or NSWorkspace / LaunchServices lookup.
		if let runningURL = runningAppLookup(baseName), fileManager.fileExists(atPath: runningURL.path) {
			return runningURL
		}
		for candidate in [trimmed, baseName] {
			if let wsPath = workspacePathLookup(candidate), !wsPath.isEmpty, fileManager.fileExists(atPath: wsPath) {
				return URL(fileURLWithPath: wsPath)
			}
		}

		return nil
	}
}

/// The real focus controller: brings an app (and its named window) forward through
/// NSWorkspace and the accessibility raise action. Activating an app on another Space
/// switches to that Space; the driver still waits for the frontmost pid to agree.
public struct NSWorkspaceFocusController: DesktopFocusControlling {
	private let bridge: MacOSDesktopBridge

	public init(bridge: MacOSDesktopBridge) {
		self.bridge = bridge
	}

	public func frontmostPid() -> Int32? {
		bridge.frontmostPid()
	}

	public func runningRegularPids() -> Set<Int32> {
		Set(NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }.map(\.processIdentifier))
	}

	public func activate(pid: Int32, window: MacOSWindowInfo?) throws {
		guard let app = NSWorkspace.shared.runningApplications.first(where: { $0.processIdentifier == pid }) else {
			throw DesktopBridgeError.elementNotFound("pid \(pid) is not running: nothing was brought forward and nothing was sent.")
		}
		app.activate(options: [.activateAllWindows])
		if let window {
			try bridge.raiseWindow(window)
		}
	}

	public func isWindowFrontmost(_ window: MacOSWindowInfo) -> Bool {
		bridge.isWindowMainOrFocused(window)
	}

	public func windowAtPoint(_ point: CGPoint) -> MacOSWindowInfo? {
		bridge.windowInfoAtPoint(point)
	}

	public func cursorLocation() -> CGPoint {
		CGEvent(source: nil)?.location ?? .zero
	}
}

/// The real app opener: urls given with an app open in that app
/// (`open(_:withApplicationAt:)`), never in the default handler; with no app named,
/// urls keep going to the default handler as they always have.
public struct NSWorkspaceAppOpener: DesktopAppOpening {
	public init() {}

	public func open(appURL: URL, urls: [URL], activates: Bool) async throws -> (name: String?, pid: Int32) {
		let config = NSWorkspace.OpenConfiguration()
		config.activates = activates
		let app = try await NSWorkspace.shared.openApplication(at: appURL, configuration: config)
		if !urls.isEmpty {
			let urlConfig = NSWorkspace.OpenConfiguration()
			urlConfig.activates = activates
			_ = try await NSWorkspace.shared.open(urls, withApplicationAt: appURL, configuration: urlConfig)
		}
		return (app.localizedName, app.processIdentifier)
	}

	public func open(urls: [URL]) async throws {
		for url in urls { NSWorkspace.shared.open(url) }
	}
}

/// High-level macOS desktop tool dispatcher answering Pim's `desktop_look`, `desktop_read`, and
/// `desktop_act` calls through `MacOSDesktopBridge`, guarded by `OutpostStateMachine`,
/// `DesktopLeaseManager`, and `ReceiptJournal`.
///
/// Targeted input is aimed, never sprayed at the frontmost app: a call naming a pid or
/// window is resolved against the windows there actually are, brought to the front when
/// foreground delivery is asked for (and waited on, boundedly, until it really is in
/// front) or delivered to its pid only when background delivery is asked for, and
/// re-checked immediately before posting so a late focus change fails closed.
public final class MacOSDesktopDriver: @unchecked Sendable {
	public let bridge: MacOSDesktopBridge
	public let stateMachine: OutpostStateMachine
	public let journal: ReceiptJournal?
	public let focus: any DesktopFocusControlling
	public let appOpener: any DesktopAppOpening
	private let input: any DesktopInputPosting
	private let windowsProvider: @Sendable () -> [MacOSWindowInfo]
	private let focusTimeout: Duration
	private let focusPollInterval: Duration

	public init(
		bridge: MacOSDesktopBridge,
		stateMachine: OutpostStateMachine,
		journal: ReceiptJournal? = nil,
		input: (any DesktopInputPosting)? = nil,
		focus: (any DesktopFocusControlling)? = nil,
		appOpener: (any DesktopAppOpening)? = nil,
		windowsProvider: (@Sendable () -> [MacOSWindowInfo])? = nil,
		focusTimeout: Duration = .seconds(2),
		focusPollInterval: Duration = .milliseconds(50)
	) {
		self.bridge = bridge
		self.stateMachine = stateMachine
		self.journal = journal
		self.input = input ?? bridge
		self.focus = focus ?? NSWorkspaceFocusController(bridge: bridge)
		self.appOpener = appOpener ?? NSWorkspaceAppOpener()
		// Identity lookups (resolve/currentTargetWindow) use every existing window on
		// any Space, so a fullscreen window on another Space resolves and can be
		// activated exactly. On-screen-only listing stays where it belongs:
		// desktop_look's screenshot listing and pointer hit-testing.
		self.windowsProvider = windowsProvider ?? { bridge.listAllWindows() }
		self.focusTimeout = focusTimeout
		self.focusPollInterval = focusPollInterval
	}

	/// Executes one Cua/Pim desktop tool name (`get_desktop_state`, `list_apps`, `get_window_state`,
	/// `click`, `double_click`, `right_click`, `type_text`, `press_key`, `hotkey`, `scroll`,
	/// `set_value`, `launch_app`, `kill_app`), enforcing permissions, exclusive mutation lease,
	/// and session epoch fencing.
	public func call(
		tool: String,
		args: [String: IPCJSONValue],
		outpostId: String,
		holderId: String = "agent",
		expectedEpoch: UInt64? = nil,
		recordReceipt: Bool = true
	) async -> DriverToolResponse {
		let isReadOnly = tool == "get_desktop_state" || tool == "list_apps" || tool == "get_window_state"
		let requiredCapability: OutpostCapability = isReadOnly ? .desktopRead : .desktopControl

		let receiptOpId: String?
		if recordReceipt, let journal {
			let opId = "desktop-\(UUID().uuidString)"
			let summary = Self.safeReceiptSummary(tool: tool, args: args)
			_ = try? journal.begin(operationId: opId, outpostId: outpostId, capability: requiredCapability.rawValue, summary: summary)
			receiptOpId = opId
		} else {
			receiptOpId = nil
		}

		let response: DriverToolResponse
		switch stateMachine.authorizeExecution(outpostId: outpostId, capability: requiredCapability, expectedEpoch: expectedEpoch) {
		case .failure(let denial):
			response = DriverToolResponse(content: [.text("\(denial.code): \(denial.message)")], isError: true)
		case .success:
			if isReadOnly {
				response = await runReadTool(tool: tool, args: args)
			} else {
				response = await runMutationTool(tool: tool, args: args, holderId: holderId)
			}
		}

		if let receiptOpId, let journal {
			let outcome: String
			if response.isError {
				let errText = response.content.first?.text ?? "Desktop action failed"
				outcome = String(errText.prefix(120))
			} else {
				outcome = "Completed"
			}
			try? journal.finish(operationId: receiptOpId, state: response.isError ? .failed : .completed, outcome: outcome)
		}
		return response
	}

	private static func safeReceiptSummary(tool: String, args: [String: IPCJSONValue]) -> String {
		// Never include typed text or sensitive input payloads in receipts.
		if tool == "launch_app", let rawName = args["name"]?.stringValue {
			let trimmed = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
			if !trimmed.isEmpty {
				return SecretRedactor.redact("desktop: launch \(String(trimmed.prefix(60)))")
			}
		}
		return "desktop: \(tool)"
	}

	private func runReadTool(tool: String, args: [String: IPCJSONValue]) async -> DriverToolResponse {
		do {
			switch tool {
			case "get_desktop_state":
				let shot = try await bridge.captureDesktopPNG()
				let windows = bridge.listWindows()
				let listing = windows.isEmpty
					? "- none"
					: windows.map { w in
						"- window_id \(w.id), pid \(w.pid): \"\(w.title)\" (\(w.appName)) at (\(w.x), \(w.y)), \(w.w)×\(w.h)\(w.active ? " (active)" : "")"
					}.joined(separator: "\n")
				return DriverToolResponse(content: [
					.image(base64: shot.png.base64EncodedString(), mimeType: "image/png"),
					.text("The macOS desktop, \(shot.widthPx)×\(shot.heightPx) (scale \(shot.display.backingScaleFactor)x); x and y in desktop_act are this screenshot's pixels.\nWindows:\n\(listing)"),
				])
			case "list_apps":
				let windows = bridge.listWindows()
				let apps = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }
				let lines = apps.map { app -> String in
					let name = app.localizedName ?? "(unnamed)"
					let appWins = windows.filter { $0.pid == app.processIdentifier }.map { "\"\($0.title)\"" }
					return "- \(name), pid \(app.processIdentifier): \(appWins.isEmpty ? "no visible windows" : appWins.joined(separator: ", "))"
				}
				return DriverToolResponse(content: [.text(lines.isEmpty ? "No GUI apps are open." : "Apps:\n\(lines.joined(separator: "\n"))")])
			case "get_window_state":
				guard args["pid"] != nil else {
					return DriverToolResponse(content: [.text("pid names the app: list_apps or desktop_look shows it.")], isError: true)
				}
				// A read never steals focus, but a stale or conflicting target must fail
				// before any window is read, and a named window must be the one read.
				// Malformed explicit pid/window values are rejected by targetRequest,
				// never read as "no target".
				let request = try targetRequest(from: args)
				guard let pid = request.pid else {
					return DriverToolResponse(content: [.text("pid names the app: list_apps or desktop_look shows it.")], isError: true)
				}
				let title = args["title"]?.stringValue
				_ = try DesktopTargetResolver.resolve(
					request: request,
					windows: windowsProvider(),
					runningRegularPids: focus.runningRegularPids(),
					defaultForegroundWhenTargeted: false
				)
				let query = args["query"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
				let tree = try bridge.readWindowAccessibilityTree(pid: pid, windowId: request.windowId, windowTitle: title)
				let lines = tree.elements.compactMap { el -> String? in
					if let q = query, !q.isEmpty {
						let hay = [el.role, el.name, el.value ?? ""].joined(separator: " ").lowercased()
						if !hay.contains(q) { return nil }
					}
					let val = (el.value != nil && el.value != el.name) ? " = \"\(String(el.value!.prefix(200)))\"" : ""
					var states: [String] = []
					if !el.enabled { states.append("disabled") }
					if el.focused { states.append("focused") }
					let stateStr = states.isEmpty ? "" : " (\(states.joined(separator: ", ")))"
					return "[\(el.index)] \(el.role) \"\(el.name)\"\(val)\(stateStr) at (\(el.x), \(el.y)) \(el.w)×\(el.h)"
				}
				let head = "Snapshot \(tree.snapshotId): \"\(tree.windowTitle)\", pid \(pid). An element's token is \(tree.snapshotId):N."
				let tail = tree.truncated ? "\n(Truncated to first 400 elements; pass a query to filter.)" : ""
				return DriverToolResponse(content: [.text("\(head)\n\(lines.isEmpty ? "No matching elements." : lines.joined(separator: "\n"))\(tail)")])
			default:
				return DriverToolResponse(content: [.text("Unknown read tool: \(tool)")], isError: true)
			}
		} catch {
			return DriverToolResponse(content: [.text(error.localizedDescription)], isError: true)
		}
	}

	/// How one prepared post is aimed. Targeted keyboard/text always carries
	/// `deliverToPid` (foreground delivery verifies focus first, then still posts to
	/// the pid only, so no check-to-post race can redirect it). Mouse/scroll carry the
	/// hit expectation for the window at the point.
	private struct PreparedInput {
		var deliverToPid: Int32?
		var requireFrontmostPid: Int32?
		var expectedHitWindowId: Int?
		var expectedHitPid: Int32?
	}

	/// Parses the call's explicit target. A value that is present but malformed —
	/// a string pid, a fractional window_id, a pid outside Int32, a non-boolean
	/// foreground — is rejected here; it is never silently read as "no target",
	/// which would downgrade an explicit target to untargeted frontmost input.
	private func targetRequest(from args: [String: IPCJSONValue]) throws -> DesktopTargetRequest {
		func integerValue(_ key: String) throws -> Int64? {
			guard let value = args[key] else { return nil }
			switch value {
			case .int(let i):
				return i
			case .double(let d):
				guard let i = Int64(exactly: d) else {
					throw DesktopBridgeError.invalidArgument("\(key) \(d) is not an integer: give the exact \(key) desktop_look or list_apps shows. Nothing was sent.")
				}
				return i
			default:
				throw DesktopBridgeError.invalidArgument("\(key) must be an integer: give the exact \(key) desktop_look or list_apps shows. Nothing was sent.")
			}
		}
		var pid: Int32?
		if let raw = try integerValue("pid") {
			guard let exact = Int32(exactly: raw) else {
				throw DesktopBridgeError.invalidArgument("pid \(raw) is out of range for a process id: list_apps shows the running apps. Nothing was sent.")
			}
			pid = exact
		}
		var windowId: Int?
		if let raw = try integerValue("window_id") {
			guard let exact = Int(exactly: raw) else {
				throw DesktopBridgeError.invalidArgument("window_id \(raw) is out of range: desktop_look lists the current windows. Nothing was sent.")
			}
			windowId = exact
		}
		var foreground: Bool?
		if let value = args["foreground"] {
			guard let bool = value.boolValue else {
				throw DesktopBridgeError.invalidArgument("foreground must be true or false. Nothing was sent.")
			}
			foreground = bool
		}
		var deliveryMode: String?
		if let value = args["delivery_mode"] {
			guard let mode = value.stringValue else {
				throw DesktopBridgeError.invalidArgument("delivery_mode must be \"foreground\" or \"background\". Nothing was sent.")
			}
			deliveryMode = mode
		}
		return DesktopTargetRequest(pid: pid, windowId: windowId, foreground: foreground, deliveryMode: deliveryMode)
	}

	/// The named window as it is right now, or a refusal: after resolution the window
	/// can vanish or change owner, and either must fail closed rather than aim the
	/// input at whatever remains.
	private func currentTargetWindow(pid: Int32, windowId: Int, phase: String) throws -> MacOSWindowInfo {
		guard let window = windowsProvider().first(where: { $0.id == windowId }) else {
			throw DesktopBridgeError.targetMismatch(
				"window_id \(windowId) vanished \(phase): desktop_look lists the current windows; look or read again. Nothing was sent."
			)
		}
		guard window.pid == pid else {
			throw DesktopBridgeError.targetMismatch(
				"window_id \(windowId) changed owner to pid \(window.pid) (\(window.appName)) \(phase), not pid \(pid): refusing to aim at a different app's window. Nothing was sent."
			)
		}
		return window
	}

	/// The window at `point` must be the target's. Checked here, again at dispatch,
	/// and again inside the bridge immediately before posting.
	private func verifyHit(windowId: Int?, pid: Int32?, point: CGPoint) throws {
		guard windowId != nil || pid != nil else { return }
		guard let hit = focus.windowAtPoint(point) else {
			throw DesktopBridgeError.targetMismatch(
				"No normal window is at (\(Int(point.x)), \(Int(point.y))) now: nothing was sent."
			)
		}
		if let windowId, hit.id != windowId {
			throw DesktopBridgeError.targetMismatch(
				"Window_id \(hit.id) (\"\(hit.title)\", pid \(hit.pid)) is at the point, not window_id \(windowId): nothing was sent. Look again and aim at the window that is there."
			)
		}
		if let pid, hit.pid != pid {
			throw DesktopBridgeError.targetMismatch(
				"Pid \(hit.pid) (\"\(hit.title)\") is at the point, not pid \(pid): nothing was sent. Look again and aim at the window that is there."
			)
		}
	}

	/// Brings the target forward (foreground) and waits, boundedly, until it really has
	/// focus — the named window itself when one was named, not just its app being
	/// frontmost or the window being main. Key/text then posts to the pid only;
	/// mouse/scroll additionally hit-test their point.
	/// Background delivery to a *specific window* is unsupported and refused: a pid has
	/// no single keyboard-focused window we can aim at without stealing focus, and
	/// key/text to a background pid lands in whichever of its windows has focus.
	/// Background pid-only key/text posts to the pid; background mouse/scroll fail
	/// closed unless the target app already is frontmost and owns the point.
	private func prepareInput(target: ResolvedDesktopTarget, kind: DesktopInputKind, point: CGPoint?) async throws -> PreparedInput {
		switch target {
		case .untargeted:
			return PreparedInput()
		case .foreground(let pid, let windowId):
			var window: MacOSWindowInfo?
			if let windowId {
				window = try currentTargetWindow(pid: pid, windowId: windowId, phase: "before it could be brought forward")
			}
			try focus.activate(pid: pid, window: window)
			var attempts = max(1, Int((focusTimeout / focusPollInterval).rounded()))
			// A window arriving from another Space (or being un-minimised) can still be
			// animating into place: require the same frame on two consecutive polls
			// before dispatch, so input is aimed at settled geometry, not a transition.
			var lastFrame: CGRect?
			var stableFrameSeen = false
			while true {
				if let windowId {
					window = try currentTargetWindow(pid: pid, windowId: windowId, phase: "while it was being brought forward")
					let frame = window.map { CGRect(x: $0.x, y: $0.y, width: $0.w, height: $0.h) }
					stableFrameSeen = frame != nil && frame == lastFrame
					lastFrame = frame
				}
				if focus.frontmostPid() == pid, window.map({ focus.isWindowFrontmost($0) }) ?? true, windowId == nil || stableFrameSeen { break }
				attempts -= 1
				guard attempts > 0 else {
					throw DesktopBridgeError.targetMismatch(
						"Pid \(pid)\(windowId.map { " window_id \($0)" } ?? "") did not become the frontmost window within \(focusTimeout): pid \(focus.frontmostPid().map(String.init) ?? "none") is in front. Nothing was sent."
					)
				}
				try await Task.sleep(for: focusPollInterval)
			}
			if kind == .keyboard {
				return PreparedInput(deliverToPid: pid, requireFrontmostPid: pid, expectedHitWindowId: nil, expectedHitPid: nil)
			}
			if let point {
				try verifyHit(windowId: windowId, pid: pid, point: point)
			}
			return PreparedInput(
				deliverToPid: nil, requireFrontmostPid: pid,
				expectedHitWindowId: windowId, expectedHitPid: pid
			)
		case .background(let pid, let windowId):
			if let windowId {
				throw DesktopBridgeError.invalidArgument(
					"Background delivery to window_id \(windowId) is not supported: without bringing it forward there is no way to aim at that specific window rather than whichever of pid \(pid)'s windows has focus. "
						+ "Ask for foreground delivery, or drop window_id to address the app as a whole. Nothing was sent."
				)
			}
			if kind == .keyboard {
				return PreparedInput(deliverToPid: pid, requireFrontmostPid: nil, expectedHitWindowId: nil, expectedHitPid: nil)
			}
			guard focus.frontmostPid() == pid else {
				throw DesktopBridgeError.targetMismatch(
					"Background \(kind == .mouse ? "click" : "scroll") delivery to pid \(pid) would need the pid in front, but pid \(focus.frontmostPid().map(String.init) ?? "none") is in front: "
						+ "mouse and scroll events act where the pointer is, so they cannot be aimed at a background app without stealing focus. Nothing was sent; ask for foreground delivery instead."
				)
			}
			if let point {
				try verifyHit(windowId: nil, pid: pid, point: point)
			}
			return PreparedInput(
				deliverToPid: nil, requireFrontmostPid: pid,
				expectedHitWindowId: nil, expectedHitPid: pid
			)
		}
	}

	/// The dispatch-time re-check, immediately before posting: the named window is
	/// re-read (vanished or owner-changed fails), frontmost/focused-window identity is
	/// re-read, and mouse/scroll points are hit-tested again. Pid-directed key/text
	/// would be safe without the focus re-checks, but they are kept so a
	/// window-targeted call still fails rather than typing into the app's other window.
	/// Limitation, stated plainly: PID-directed posting guarantees the *app*, not the
	/// window. The focused-window check narrows intra-app misdelivery to a focus change
	/// landing between this check and the post; it cannot make same-window delivery
	/// atomic, and no such claim is made.
	private func verifyBeforeDispatch(_ prepared: PreparedInput, target: ResolvedDesktopTarget, point: CGPoint?) throws {
		if let windowId = target.windowId, let pid = target.pid {
			_ = try currentTargetWindow(pid: pid, windowId: windowId, phase: "between authorisation and dispatch")
		}
		if let required = prepared.requireFrontmostPid {
			guard focus.frontmostPid() == required else {
				throw DesktopBridgeError.targetMismatch(
					"Focus left pid \(required) before dispatch (pid \(focus.frontmostPid().map(String.init) ?? "none") is in front now): nothing was sent. "
						+ "Ask again once the target app is in front."
				)
			}
			if let windowId = target.windowId, let pid = target.pid {
				let window = try currentTargetWindow(pid: pid, windowId: windowId, phase: "between authorisation and dispatch")
				guard focus.isWindowFrontmost(window) else {
					throw DesktopBridgeError.targetMismatch(
						"window_id \(windowId) is no longer the frontmost window of pid \(pid) before dispatch: nothing was sent. Ask again once it is in front."
					)
				}
			}
		}
		if let point, prepared.expectedHitWindowId != nil || prepared.expectedHitPid != nil {
			try verifyHit(windowId: prepared.expectedHitWindowId, pid: prepared.expectedHitPid, point: point)
		}
	}

	private func runMutationTool(
		tool: String,
		args: [String: IPCJSONValue],
		holderId: String
	) async -> DriverToolResponse {
		let lease: DesktopLease
		do {
			// `stateMachine.authorizeExecution` already fenced `expectedEpoch` against the Outpost
			// session epoch; `leaseManager` maintains its own exclusive-lease and takeover epoch.
			lease = try bridge.leaseManager.acquireMutationLease(holderId: holderId, expectedEpoch: nil)
		} catch let leaseError as DesktopLeaseError {
			return DriverToolResponse(content: [.text("Desktop control lease denied: \(leaseError)")], isError: true)
		} catch {
			return DriverToolResponse(content: [.text(error.localizedDescription)], isError: true)
		}

		let geometry = bridge.currentGeometry()
		let mainDisplay = geometry.mainDisplay ?? DisplayDescriptor(id: 0, bounds: CGRect(x: 0, y: 0, width: 1440, height: 900), backingScaleFactor: 1.0, isMain: true)

		do {
			// Input tools resolve their named target before anything is posted; a stale,
			// invalid or conflicting target fails here, with nothing sent. Untargeted
			// calls resolve to `.untargeted` and keep the original frontmost behaviour.
			let isInputTool = ["click", "double_click", "right_click", "type_text", "press_key", "hotkey", "scroll"].contains(tool)
			let target: ResolvedDesktopTarget = isInputTool
				? try DesktopTargetResolver.resolve(
					request: targetRequest(from: args),
					windows: windowsProvider(),
					runningRegularPids: focus.runningRegularPids()
				)
				: .untargeted

			switch tool {
			case "click", "double_click", "right_click":
				guard let px = args["x"]?.doubleValue, let py = args["y"]?.doubleValue else {
					return DriverToolResponse(content: [.text("click requires numeric x and y screenshot pixels.")], isError: true)
				}
				let pt = geometry.capturePixelToQuartzPoint(
					pixelX: px,
					pixelY: py,
					display: mainDisplay,
					captureWidthPx: mainDisplay.backingPixelWidth,
					captureHeightPx: mainDisplay.backingPixelHeight
				)
				let button: MouseButtonKind = tool == "right_click" ? .right : .left
				let count = tool == "double_click" ? 2 : 1
				let prepared = try await prepareInput(target: target, kind: .mouse, point: pt)
				try verifyBeforeDispatch(prepared, target: target, point: pt)
				try input.postMouseClick(
					leaseToken: lease.token, epoch: lease.epoch, quartzPoint: pt, button: button, clickCount: count,
					requireFrontmostPid: prepared.requireFrontmostPid,
					expectedHitWindowId: prepared.expectedHitWindowId, expectedHitPid: prepared.expectedHitPid
				)
				return DriverToolResponse(content: [.text("\(tool) at (\(Int(px)), \(Int(py))).")])

			case "type_text":
				guard let text = args["text"]?.stringValue, !text.isEmpty else {
					return DriverToolResponse(content: [.text("type_text requires non-empty text.")], isError: true)
				}
				let prepared = try await prepareInput(target: target, kind: .keyboard, point: nil)
				try verifyBeforeDispatch(prepared, target: target, point: nil)
				try input.postUnicodeText(
					leaseToken: lease.token, epoch: lease.epoch, text: text,
					deliverToPid: prepared.deliverToPid, requireFrontmostPid: prepared.requireFrontmostPid
				)
				return DriverToolResponse(content: [.text("Typed \(text.count) characters.")])

			case "press_key":
				guard let key = args["key"]?.stringValue, let chord = MacOSKeyMap.parseKeyString(key) else {
					return DriverToolResponse(content: [.text("Unsupported or missing key name.")], isError: true)
				}
				let prepared = try await prepareInput(target: target, kind: .keyboard, point: nil)
				try verifyBeforeDispatch(prepared, target: target, point: nil)
				try input.postKey(
					leaseToken: lease.token, epoch: lease.epoch, keyCode: chord.keyCode, flags: chord.flags,
					deliverToPid: prepared.deliverToPid, requireFrontmostPid: prepared.requireFrontmostPid
				)
				return DriverToolResponse(content: [.text("Pressed \(key).")])

			case "hotkey":
				let rawKeys = args["keys"]?.arrayValue?.compactMap(\.stringValue) ?? []
				guard let chord = MacOSKeyMap.parseChord(rawKeys) else {
					return DriverToolResponse(content: [.text("Invalid hotkey combination.")], isError: true)
				}
				let prepared = try await prepareInput(target: target, kind: .keyboard, point: nil)
				try verifyBeforeDispatch(prepared, target: target, point: nil)
				try input.postKey(
					leaseToken: lease.token, epoch: lease.epoch, keyCode: chord.keyCode, flags: chord.flags,
					deliverToPid: prepared.deliverToPid, requireFrontmostPid: prepared.requireFrontmostPid
				)
				return DriverToolResponse(content: [.text("Pressed \(rawKeys.joined(separator: "+")).")])

			case "scroll":
				let dir = args["direction"]?.stringValue ?? "down"
				let amount = Int32(min(50, max(1, args["amount"]?.intValue ?? 3)) * 40)
				let dx: Int32 = dir == "left" ? amount : dir == "right" ? -amount : 0
				let dy: Int32 = dir == "up" ? amount : dir == "down" ? -amount : 0
				let cursor = focus.cursorLocation()
				let prepared = try await prepareInput(target: target, kind: .scroll, point: cursor)
				try verifyBeforeDispatch(prepared, target: target, point: cursor)
				try input.postScroll(
					leaseToken: lease.token, epoch: lease.epoch, deltaX: dx, deltaY: dy,
					requireFrontmostPid: prepared.requireFrontmostPid,
					expectedHitWindowId: prepared.expectedHitWindowId, expectedHitPid: prepared.expectedHitPid
				)
				return DriverToolResponse(content: [.text("Scrolled \(dir).")])

			case "launch_app":
				let urls = (args["urls"]?.arrayValue?.compactMap(\.stringValue) ?? []).compactMap(URL.init(string:))
				let activates = try targetRequest(from: args).explicitForeground() ?? true
				if let name = args["name"]?.stringValue, !name.isEmpty {
					guard let appURL = MacOSAppResolver.resolve(name: name) else {
						return DriverToolResponse(content: [.text("App not found: \(name). Nothing was opened — urls are not sent to the default browser when an app is named.")], isError: true)
					}
					let opened = try await appOpener.open(appURL: appURL, urls: urls, activates: activates)
					return DriverToolResponse(content: [.text("Opened \(opened.name ?? name), pid \(opened.pid).")])
				}
				if !urls.isEmpty {
					try await appOpener.open(urls: urls)
					return DriverToolResponse(content: [.text("Opened \(urls.count) URL(s).")])
				}
				return DriverToolResponse(content: [.text("App not found and no URLs provided.")], isError: true)

			case "kill_app":
				guard let pidValue = args["pid"]?.intValue, let pid32 = Int32(exactly: pidValue) else {
					return DriverToolResponse(content: [.text("kill_app requires pid.")], isError: true)
				}
				let pid = Int(pid32)
				if let windowId = args["window_id"]?.intValue {
					guard let window = windowsProvider().first(where: { $0.id == windowId }) else {
						return DriverToolResponse(content: [.text("window_id \(windowId) no longer exists: desktop_look lists the current windows. Nothing was terminated.")], isError: true)
					}
					guard window.pid == pid32 else {
						return DriverToolResponse(content: [.text("Conflicting targets: window_id \(windowId) belongs to pid \(window.pid), not pid \(pid). Nothing was terminated.")], isError: true)
					}
				}
				// Restrict kill_app to regular GUI applications; never terminate system/background processes.
				guard let app = NSWorkspace.shared.runningApplications.first(where: {
					$0.processIdentifier == Int32(pid) && $0.activationPolicy == .regular
				}) else {
					return DriverToolResponse(content: [.text("pid \(pid) is not a regular GUI app on this desktop.")], isError: true)
				}
				app.terminate()
				return DriverToolResponse(content: [.text("Requested termination for \(app.localizedName ?? String(pid)) (pid \(pid)).")])

			default:
				return DriverToolResponse(content: [.text("Unsupported macOS desktop tool: \(tool)")], isError: true)
			}
		} catch {
			return DriverToolResponse(content: [.text(error.localizedDescription)], isError: true)
		}
	}
}

/// On-demand ScreenCaptureKit + VideoToolbox H.264 live stream session producing `rcdp.v2` frames
/// via `MediaStreamScheduler` (control priority + `frame_ack` backpressure).
public final class MacOSLiveStreamSession: NSObject, SCStreamOutput, @unchecked Sendable {
	public let sessionId: String
	public let scheduler: MediaStreamScheduler
	private let bridge: MacOSDesktopBridge
	private let captureQueue = DispatchQueue(label: "dev.pim.outpost.stream.capture", qos: .userInteractive)
	private let onOutbound: @Sendable (OutboundStreamMessage) -> Void

	private var stream: SCStream?
	private var encoder: MacOSH264Encoder?
	private var sequence: UInt64 = 0
	private var codecEpoch: Int = 1
	private var widthPx: Int = 0
	private var heightPx: Int = 0
	private var activeDisplay: DisplayDescriptor?
	private var running = false

	public init(
		sessionId: String = UUID().uuidString,
		bridge: MacOSDesktopBridge,
		scheduler: MediaStreamScheduler = MediaStreamScheduler(),
		onOutbound: @escaping @Sendable (OutboundStreamMessage) -> Void
	) {
		self.sessionId = sessionId
		self.bridge = bridge
		self.scheduler = scheduler
		self.onOutbound = onOutbound
	}

	public func start(displayId: CGDirectDisplayID? = nil) async throws {
		guard PermissionInspector.hasScreenRecordingAccess() else {
			throw DesktopBridgeError.permissionBlocked("Screen Recording permission required in System Settings")
		}
		let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
		let targetId = displayId ?? CGMainDisplayID()
		guard let scDisplay = content.displays.first(where: { $0.displayID == targetId }) ?? content.displays.first else {
			throw DesktopBridgeError.displayUnavailable("No active display found")
		}

		let geometry = bridge.currentGeometry()
		let desc = geometry.displays.first(where: { $0.id == scDisplay.displayID })
			?? DisplayDescriptor(id: scDisplay.displayID, bounds: CGRect(x: 0, y: 0, width: scDisplay.width, height: scDisplay.height), backingScaleFactor: 1.0, isMain: true)
		self.activeDisplay = desc
		// Cap live stream encoding resolution to 2560×1600 matching web/src/lib/computer-screen.ts MAX_DESKTOP_PX.
		let rawW = desc.backingPixelWidth
		let rawH = desc.backingPixelHeight
		let fit = min(1.0, 2560.0 / Double(max(1, rawW)), 1600.0 / Double(max(1, rawH)))
		self.widthPx = max(2, Int((Double(rawW) * fit).rounded()) & ~1)
		self.heightPx = max(2, Int((Double(rawH) * fit).rounded()) & ~1)

		scheduler.enqueueControl(MediaPlaneFraming.helloJSON())
		scheduler.enqueueControl(MediaPlaneFraming.sessionOpenedJSON(sessionId: sessionId, widthPx: widthPx, heightPx: heightPx))
		drainOutbound()

		let sid = self.sessionId
		let w = self.widthPx
		let h = self.heightPx
		let epoch = self.codecEpoch
		self.encoder = try MacOSH264Encoder(width: w, height: h) { [weak self] annexB, isKeyframe, tsUs in
			guard let self else { return }
			self.sequence &+= 1
			let header = VideoFrameHeader(
				session_id: sid,
				sequence: self.sequence,
				codec_epoch: epoch,
				width_px: w,
				height_px: h,
				capture_timestamp_us: tsUs,
				codec: "h264",
				keyframe: isKeyframe
			)
			guard let packet = try? MediaPlaneFraming.encodeVideoPacket(frame: header, payload: annexB) else { return }
			_ = self.scheduler.enqueueVideo(sequence: self.sequence, keyframe: isKeyframe, packet: packet)
			self.drainOutbound()
		}

		let filter = SCContentFilter(display: scDisplay, excludingWindows: [])
		let config = SCStreamConfiguration()
		config.width = widthPx
		config.height = heightPx
		config.minimumFrameInterval = CMTime(value: 1, timescale: 30)
		config.pixelFormat = kCVPixelFormatType_32BGRA
		config.showsCursor = true

		let scStream = SCStream(filter: filter, configuration: config, delegate: nil)
		try scStream.addStreamOutput(self, type: .screen, sampleHandlerQueue: captureQueue)
		try await scStream.startCapture()
		self.stream = scStream
		self.running = true
		bridge.leaseManager.attachViewer(sessionId)
	}

	public func stop() async {
		running = false
		bridge.leaseManager.detachViewer(sessionId)
		scheduler.dropAllVideo()
		if let scStream = stream {
			try? await scStream.stopCapture()
		}
		stream = nil
		encoder?.invalidate()
		encoder = nil
	}

	public func handleViewerControl(_ json: String) {
		guard let data = json.data(using: .utf8),
			let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
			let type = obj["type"] as? String
		else { return }
		let payload = obj["payload"] as? [String: Any] ?? [:]
		switch type {
		case "frame_ack":
			if let seq = payload["sequence"] as? UInt64 {
				scheduler.recordFrameAck(sequence: seq)
			} else if let seqInt = payload["sequence"] as? Int, seqInt >= 0 {
				scheduler.recordFrameAck(sequence: UInt64(seqInt))
			}
		case "request_keyframe":
			scheduler.requestKeyframe()
		case "interactive_input":
			guard let events = payload["events"] as? [[String: Any]] else { return }
			let geometry = bridge.currentGeometry()
			let display = activeDisplay ?? geometry.displays.first(where: { $0.isMain }) ?? geometry.displays.first
			for ev in events {
				let kind = ev["kind"] as? String ?? ""
				if kind == "pointer", let display {
					let phase = ev["phase"] as? String ?? "move"
					let xNorm = (ev["x"] as? NSNumber)?.doubleValue ?? 0
					let yNorm = (ev["y"] as? NSNumber)?.doubleValue ?? 0
					let quartz = geometry.normalizedToQuartzPoint(xNormalized: xNorm, yNormalized: yNorm, display: display)
					let btnStr = (ev["button"] as? String ?? "left").lowercased()
					let button: MouseButtonKind = btnStr == "right" ? .right : (btnStr == "middle" ? .middle : .left)
					let dx = Int32((ev["delta_x"] as? NSNumber)?.intValue ?? 0)
					let dy = Int32((ev["delta_y"] as? NSNumber)?.intValue ?? 0)
					bridge.postViewerPointerEvent(phase: phase, button: button, quartzPoint: quartz, deltaX: dx, deltaY: dy)
				} else if kind == "key" {
					let state = (ev["state"] as? String ?? "down").lowercased()
					let keyName = (ev["key"] as? String) ?? (ev["code"] as? String) ?? ""
					var parts = (ev["modifiers"] as? [String]) ?? []
					if !keyName.isEmpty { parts.append(keyName) }
					if let chord = MacOSKeyMap.parseChord(parts) {
						bridge.postViewerKeyEvent(keyCode: chord.keyCode, down: state == "down", flags: chord.flags)
					}
				} else if kind == "text", let text = ev["text"] as? String {
					bridge.postViewerUnicodeText(text)
				}
			}
		default:
			break
		}
	}

	public func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
		guard running, type == .screen, let pixelBuffer = sampleBuffer.imageBuffer else { return }
		let tsUs = Int64(Date().timeIntervalSince1970 * 1_000_000.0)
		let forceKey = scheduler.needsKeyframe || sequence == 0
		encoder?.encode(pixelBuffer: pixelBuffer, timestampUs: tsUs, forceKeyframe: forceKey)
	}

	private func drainOutbound() {
		while let next = scheduler.dequeueNext() {
			onOutbound(next)
		}
	}
}

/// Manages active on-demand macOS live stream sessions for local IPC polling with strict control priority
/// and bounded video buffering (never continuous surveillance when idle).
public final class MacOSLiveStreamHub: @unchecked Sendable {
	private final class SessionBox {
		let session: MacOSLiveStreamSession
		var controlQueue: [String] = []
		var videoQueue: [Data] = []
		var closed = false

		init(session: MacOSLiveStreamSession) {
			self.session = session
		}
	}

	private let bridge: MacOSDesktopBridge
	private let maxBufferedVideoFrames: Int
	private let condition = NSCondition()
	private var sessions: [String: SessionBox] = [:]

	public init(bridge: MacOSDesktopBridge, maxBufferedVideoFrames: Int = 6) {
		self.bridge = bridge
		self.maxBufferedVideoFrames = max(1, maxBufferedVideoFrames)
	}

	public func openSession(displayId: CGDirectDisplayID? = nil) async throws -> String {
		let sessionId = UUID().uuidString
		let session = MacOSLiveStreamSession(sessionId: sessionId, bridge: bridge) { [weak self] message in
			self?.enqueue(sessionId: sessionId, message: message)
		}
		condition.lock()
		sessions[sessionId] = SessionBox(session: session)
		condition.unlock()
		do {
			try await session.start(displayId: displayId)
			return sessionId
		} catch {
			condition.lock()
			sessions.removeValue(forKey: sessionId)
			condition.broadcast()
			condition.unlock()
			throw error
		}
	}

	public func enqueue(sessionId: String, message: OutboundStreamMessage) {
		condition.lock()
		defer {
			condition.broadcast()
			condition.unlock()
		}
		guard let box = sessions[sessionId], !box.closed else { return }
		switch message {
		case .control(let text):
			box.controlQueue.append(text)
		case .video(_, _, let packet):
			if box.videoQueue.count >= maxBufferedVideoFrames {
				box.videoQueue.removeFirst(box.videoQueue.count - maxBufferedVideoFrames + 1)
			}
			box.videoQueue.append(packet)
		}
	}

	public func poll(sessionId: String, timeoutMs: Int = 250) -> (closed: Bool, frames: [(isBinary: Bool, text: String?, binary: Data?)]) {
		let deadline = Date().addingTimeInterval(Double(max(10, min(timeoutMs, 2000))) / 1000.0)
		condition.lock()
		defer { condition.unlock() }
		while let box = sessions[sessionId], !box.closed, box.controlQueue.isEmpty, box.videoQueue.isEmpty {
			if !condition.wait(until: deadline) {
				break
			}
		}
		guard let box = sessions[sessionId] else {
			return (true, [])
		}
		var out: [(isBinary: Bool, text: String?, binary: Data?)] = []
		// Control messages ALWAYS drain before video frames.
		for text in box.controlQueue {
			out.append((false, text, nil))
		}
		box.controlQueue.removeAll(keepingCapacity: true)
		for packet in box.videoQueue {
			out.append((true, nil, packet))
		}
		box.videoQueue.removeAll(keepingCapacity: true)
		return (box.closed, out)
	}

	public func sendInput(sessionId: String, json: String) -> Bool {
		condition.lock()
		let box = sessions[sessionId]
		condition.unlock()
		guard let box, !box.closed else { return false }
		box.session.handleViewerControl(json)
		return true
	}

	public func closeSession(sessionId: String) async {
		condition.lock()
		let box = sessions.removeValue(forKey: sessionId)
		box?.closed = true
		condition.broadcast()
		condition.unlock()
		if let box {
			await box.session.stop()
		}
	}

	public func stopAll() async {
		condition.lock()
		let all = Array(sessions.values)
		sessions.removeAll()
		for box in all {
			box.closed = true
		}
		condition.broadcast()
		condition.unlock()
		for box in all {
			await box.session.stop()
		}
	}
}
