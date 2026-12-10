import Foundation

/// Truthful high-level availability state shown in the macOS menu-bar app and advertised to Pim.
public enum OutpostStatus: String, Codable, Equatable, Sendable {
	case unpaired
	case connecting
	case online
	case paused
	case permissionBlocked = "permission_blocked"
	case locked
	case sleeping
	case offline
}

/// Distinct capabilities advertised separately by a Pim Outpost.
public enum OutpostCapability: String, CaseIterable, Codable, Equatable, Hashable, Sendable {
	case files
	case exec
	case terminal
	case browser
	case desktopRead = "desktop_read"
	case desktopControl = "desktop_control"
	case desktopStream = "desktop_stream"
	case apps
	case triggers
}

/// Separate truthfulness states for each capability so Pim never confuses unsupported, disabled,
/// permission-blocked, and temporarily unavailable.
public enum CapabilityStatus: String, Codable, Equatable, Sendable {
	case supported
	case enabled
	case permissionBlocked = "permission_blocked"
	case temporarilyUnavailable = "temporarily_unavailable"
	case disabled
	case unsupported
}

public struct CapabilityEntry: Codable, Equatable, Sendable {
	public let status: CapabilityStatus
	public let reason: String?

	public init(status: CapabilityStatus, reason: String? = nil) {
		self.status = status
		self.reason = reason
	}
}

public struct PermissionSnapshot: Codable, Equatable, Sendable {
	public var screenRecording: Bool
	public var accessibility: Bool
	public var chromePath: String?

	public init(screenRecording: Bool = false, accessibility: Bool = false, chromePath: String? = nil) {
		self.screenRecording = screenRecording
		self.accessibility = accessibility
		self.chromePath = chromePath
	}
}

public struct ActiveTaskSummary: Codable, Equatable, Sendable {
	public let taskId: String
	public let agentName: String
	public let description: String
	public let startedAtMs: Int64

	public init(taskId: String, agentName: String, description: String, startedAtMs: Int64) {
		self.taskId = taskId
		self.agentName = agentName
		self.description = description
		self.startedAtMs = startedAtMs
	}
}

/// Non-secret Outpost configuration persisted with `0600` permissions.
/// Never stores `pimc_` device credentials (those live exclusively in Keychain).
public struct OutpostConfiguration: Codable, Equatable, Sendable {
	public var outpostId: String
	public var name: String
	public var pimOrigin: String
	/// User-selected folder roots explicitly granted to agents. Never auto-exports the home directory.
	public var grantedRoots: [String]
	public var enabledCapabilities: Set<OutpostCapability>
	public var headless: Bool

	public init(
		outpostId: String,
		name: String,
		pimOrigin: String,
		grantedRoots: [String] = [],
		enabledCapabilities: Set<OutpostCapability> = [
			.files, .exec, .terminal, .browser, .desktopRead, .desktopControl, .desktopStream, .apps, .triggers,
		],
		headless: Bool = false
	) {
		self.outpostId = outpostId
		self.name = name
		self.pimOrigin = pimOrigin
		self.grantedRoots = grantedRoots
		self.enabledCapabilities = enabledCapabilities
		self.headless = headless
	}

	/// Rejects granting the bare home directory or `/` accidentally unless explicitly confirmed outside default setup.
	public static func isDisallowedAutoRoot(_ path: String, homeDirectory: String = NSHomeDirectory()) -> Bool {
		let normalized = (path as NSString).standardizingPath
		let normalizedHome = (homeDirectory as NSString).standardizingPath
		return normalized == "/" || normalized == normalizedHome
	}
}

/// Authoritative local state machine for an Outpost: tracks connection, user pause, screen lock,
/// sleep/wake, logout, permissions, local revocations, and monotonic session epoch.
public final class OutpostStateMachine: @unchecked Sendable {
	private let lock = NSLock()

	private var config: OutpostConfiguration?
	private var connected = false
	private var connecting = false
	private var paused = false
	private var screenLocked = false
	private var sleeping = false
	private var loggedOut = false
	private var permissions: PermissionSnapshot
	private var localRevocations = Set<OutpostCapability>()
	private var activeTask: ActiveTaskSummary?
	private var sessionEpoch: UInt64 = 1

	public init(config: OutpostConfiguration? = nil, permissions: PermissionSnapshot = PermissionSnapshot()) {
		self.config = config
		self.permissions = permissions
	}

	public var currentEpoch: UInt64 {
		lock.lock()
		defer { lock.unlock() }
		return sessionEpoch
	}

	public var currentConfig: OutpostConfiguration? {
		lock.lock()
		defer { lock.unlock() }
		return config
	}

	public var currentTask: ActiveTaskSummary? {
		lock.lock()
		defer { lock.unlock() }
		return activeTask
	}

	public var isPaused: Bool {
		lock.lock()
		defer { lock.unlock() }
		return paused
	}

	public func setConfig(_ newConfig: OutpostConfiguration?) {
		lock.lock()
		config = newConfig
		sessionEpoch &+= 1
		if newConfig == nil {
			connected = false
			connecting = false
			activeTask = nil
		}
		lock.unlock()
	}

	public func setConnecting(_ value: Bool) {
		lock.lock()
		connecting = value
		if value { connected = false }
		lock.unlock()
	}

	public func setConnected(_ value: Bool) {
		lock.lock()
		connected = value
		if value { connecting = false }
		// Reconnecting starts a new session epoch so stale in-flight desktop/input commands cannot replay.
		sessionEpoch &+= 1
		lock.unlock()
	}

	public func setPaused(_ value: Bool) {
		lock.lock()
		if paused != value {
			paused = value
			sessionEpoch &+= 1
		}
		lock.unlock()
	}

	public func setScreenLocked(_ value: Bool) {
		lock.lock()
		if screenLocked != value {
			screenLocked = value
			sessionEpoch &+= 1
		}
		lock.unlock()
	}

	public func setSleeping(_ value: Bool) {
		lock.lock()
		if sleeping != value {
			sleeping = value
			sessionEpoch &+= 1
		}
		lock.unlock()
	}

	public func setLoggedOut(_ value: Bool) {
		lock.lock()
		if loggedOut != value {
			loggedOut = value
			sessionEpoch &+= 1
		}
		lock.unlock()
	}

	public func updatePermissions(_ snapshot: PermissionSnapshot) {
		lock.lock()
		let lostDesktopPermission = (permissions.screenRecording && !snapshot.screenRecording)
			|| (permissions.accessibility && !snapshot.accessibility)
		permissions = snapshot
		if lostDesktopPermission {
			sessionEpoch &+= 1
		}
		lock.unlock()
	}

	/// Local revocation ALWAYS wins over any cached server approval or grant.
	public func revokeLocally(_ capability: OutpostCapability) {
		lock.lock()
		localRevocations.insert(capability)
		sessionEpoch &+= 1
		lock.unlock()
	}

	public func restoreLocalGrant(_ capability: OutpostCapability) {
		lock.lock()
		localRevocations.remove(capability)
		lock.unlock()
	}

	public func setActiveTask(_ task: ActiveTaskSummary?) {
		lock.lock()
		activeTask = task
		lock.unlock()
	}

	public func status() -> OutpostStatus {
		lock.lock()
		defer { lock.unlock() }
		guard let cfg = config else { return .unpaired }
		if paused { return .paused }
		if sleeping { return .sleeping }
		if screenLocked || loggedOut { return .locked }
		if connecting { return .connecting }
		if !connected { return .offline }
		if !cfg.headless {
			let wantsDesktopRead = cfg.enabledCapabilities.contains(.desktopRead) || cfg.enabledCapabilities.contains(.desktopStream)
			let wantsDesktopControl = cfg.enabledCapabilities.contains(.desktopControl)
			if (wantsDesktopRead && !permissions.screenRecording) || (wantsDesktopControl && !permissions.accessibility) {
				return .permissionBlocked
			}
		}
		return .online
	}

	/// Computes per-capability advertisement reflecting enabled/supported/permission-blocked/temporarily-unavailable honestly.
	public func capabilityAdvertisement() -> [String: CapabilityEntry] {
		lock.lock()
		defer { lock.unlock() }
		var result: [String: CapabilityEntry] = [:]
		for cap in OutpostCapability.allCases {
			result[cap.rawValue] = evaluateCapabilityLocked(cap)
		}
		return result
	}

	/// Authorizes execution of a capability bound to an immutable `outpostId` and optional `expectedEpoch`.
	/// Local revocation, pause, lock, sleep, logout, and epoch mismatch ALWAYS override cached server grants.
	public func authorizeExecution(
		outpostId: String,
		capability: OutpostCapability,
		expectedEpoch: UInt64? = nil
	) -> Result<UInt64, OutpostExecutionDenial> {
		lock.lock()
		defer { lock.unlock() }
		guard let cfg = config else {
			return .failure(OutpostExecutionDenial(code: "unpaired", message: "Outpost is not paired"))
		}
		guard cfg.outpostId == outpostId else {
			return .failure(OutpostExecutionDenial(code: "wrong_outpost", message: "Approval is bound to a different outpost device"))
		}
		if let expectedEpoch, expectedEpoch != sessionEpoch {
			return .failure(OutpostExecutionDenial(code: "stale_epoch", message: "Stale session epoch \(expectedEpoch); current epoch is \(sessionEpoch)"))
		}
		if paused {
			return .failure(OutpostExecutionDenial(code: "outpost_paused", message: "Outpost access is paused locally"))
		}
		if localRevocations.contains(capability) {
			return .failure(OutpostExecutionDenial(code: "permission_revoked", message: "Local permission for \(capability.rawValue) was revoked"))
		}
		let entry = evaluateCapabilityLocked(capability)
		guard entry.status == .enabled else {
			return .failure(OutpostExecutionDenial(
				code: entry.status.rawValue,
				message: entry.reason ?? "Capability \(capability.rawValue) is \(entry.status.rawValue)"
			))
		}
		return .success(sessionEpoch)
	}

	private func evaluateCapabilityLocked(_ capability: OutpostCapability) -> CapabilityEntry {
		guard let cfg = config else {
			return CapabilityEntry(status: .temporarilyUnavailable, reason: "Outpost is not paired")
		}
		if localRevocations.contains(capability) {
			return CapabilityEntry(status: .permissionBlocked, reason: "Revoked locally on this Mac")
		}
		if !cfg.enabledCapabilities.contains(capability) {
			return CapabilityEntry(status: .disabled, reason: "Disabled in Outpost settings")
		}
		if paused {
			return CapabilityEntry(status: .temporarilyUnavailable, reason: "Paused by user in menu bar")
		}
		if sleeping {
			return CapabilityEntry(status: .temporarilyUnavailable, reason: "Mac is asleep")
		}
		if loggedOut {
			return CapabilityEntry(status: .temporarilyUnavailable, reason: "User session is logged out")
		}

		switch capability {
		case .files:
			if cfg.grantedRoots.isEmpty {
				return CapabilityEntry(status: .permissionBlocked, reason: "No folders granted; select folders in Outpost settings")
			}
			return CapabilityEntry(status: .enabled)
		case .exec, .terminal, .apps, .triggers:
			return CapabilityEntry(status: .enabled)
		case .browser:
			guard permissions.chromePath != nil else {
				return CapabilityEntry(status: .unsupported, reason: "Google Chrome or Chromium not found (Safari is desktop-control only)")
			}
			return CapabilityEntry(status: .enabled, reason: "Agent-owned Chrome profile")
		case .desktopRead, .desktopStream:
			if cfg.headless {
				return CapabilityEntry(status: .unsupported, reason: "Headless outpost mode")
			}
			if screenLocked {
				return CapabilityEntry(status: .temporarilyUnavailable, reason: "Screen is locked")
			}
			if !permissions.screenRecording {
				return CapabilityEntry(status: .permissionBlocked, reason: "Screen Recording permission required in System Settings")
			}
			return CapabilityEntry(status: .enabled)
		case .desktopControl:
			if cfg.headless {
				return CapabilityEntry(status: .unsupported, reason: "Headless outpost mode")
			}
			if screenLocked {
				return CapabilityEntry(status: .temporarilyUnavailable, reason: "Screen is locked")
			}
			if !permissions.accessibility {
				return CapabilityEntry(status: .permissionBlocked, reason: "Accessibility permission required in System Settings")
			}
			return CapabilityEntry(status: .enabled)
		}
	}
}

public struct OutpostExecutionDenial: Error, Codable, Equatable, Sendable {
	public let code: String
	public let message: String

	public init(code: String, message: String) {
		self.code = code
		self.message = message
	}
}
