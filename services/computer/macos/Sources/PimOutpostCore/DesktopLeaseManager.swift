import Foundation

public struct DesktopLease: Equatable, Sendable {
	public let token: String
	public let holderId: String
	public let epoch: UInt64
	public let expiresAtMs: Int64

	public init(token: String, holderId: String, epoch: UInt64, expiresAtMs: Int64) {
		self.token = token
		self.holderId = holderId
		self.epoch = epoch
		self.expiresAtMs = expiresAtMs
	}
}

public enum DesktopLeaseError: Error, Equatable, Sendable {
	case paused
	case leaseHeldByOther(holderId: String)
	case leaseMissingOrRevoked
	case leaseExpired
	case staleEpoch(expected: UInt64, current: UInt64)
}

public enum MouseButtonKind: String, Codable, Equatable, Hashable, Sendable {
	case left
	case middle
	case right
}

/// Actions the input injector MUST immediately emit when user pause/takeover invalidates control,
/// ensuring no modifier keys or mouse buttons remain stuck down.
public struct TakeoverReleasePlan: Equatable, Sendable {
	public let revokedHolderId: String?
	public let newEpoch: UInt64
	public let keysToRelease: [UInt16]
	public let buttonsToRelease: [MouseButtonKind]

	public init(
		revokedHolderId: String?,
		newEpoch: UInt64,
		keysToRelease: [UInt16],
		buttonsToRelease: [MouseButtonKind]
	) {
		self.revokedHolderId = revokedHolderId
		self.newEpoch = newEpoch
		self.keysToRelease = keysToRelease
		self.buttonsToRelease = buttonsToRelease
	}
}

/// Locally enforced desktop lease & session-epoch state machine for macOS Outpost.
///
/// Invariants:
/// - Viewing (`viewers`) is separate from desktop mutation (`activeLease`): capture runs ONLY while
///   at least one viewer is attached (on-demand, never continuous idle surveillance).
/// - Desktop mutation requires ONE exclusive lease; a second contender is refused cleanly.
/// - User pause or takeover immediately revokes the mutation lease, bumps the monotonic `sessionEpoch`,
///   and returns all held keys/mouse buttons so the injector releases them synchronously.
/// - Any in-flight or queued mutation validated with an older epoch or revoked token is fenced.
public final class DesktopLeaseManager: @unchecked Sendable {
	private let lock = NSLock()
	private let clock: @Sendable () -> Int64
	private let leaseTTLMs: Int64

	private var sessionEpoch: UInt64 = 1
	private var paused = false
	private var viewers = Set<String>()
	private var activeLease: DesktopLease?
	private var heldKeys = Set<UInt16>()
	private var heldButtons = Set<MouseButtonKind>()

	public init(
		leaseTTLMs: Int64 = 60_000,
		clock: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000.0) }
	) {
		self.leaseTTLMs = leaseTTLMs
		self.clock = clock
	}

	public var currentEpoch: UInt64 {
		lock.lock()
		defer { lock.unlock() }
		return sessionEpoch
	}

	public var isPaused: Bool {
		lock.lock()
		defer { lock.unlock() }
		return paused
	}

	/// Viewing is separate from mutation and never grants input control.
	/// Returns `true` when capture should start (transitioned from 0 -> 1 viewers).
	@discardableResult
	public func attachViewer(_ viewerId: String) -> Bool {
		lock.lock()
		defer { lock.unlock() }
		let wasIdle = viewers.isEmpty
		viewers.insert(viewerId)
		return wasIdle
	}

	/// Returns `true` when capture should stop (transitioned to 0 viewers; no idle surveillance).
	@discardableResult
	public func detachViewer(_ viewerId: String) -> Bool {
		lock.lock()
		defer { lock.unlock() }
		viewers.remove(viewerId)
		return viewers.isEmpty
	}

	public var shouldCaptureLiveStream: Bool {
		lock.lock()
		defer { lock.unlock() }
		return !paused && !viewers.isEmpty
	}

	public var activeViewerCount: Int {
		lock.lock()
		defer { lock.unlock() }
		return viewers.count
	}

	public var currentLease: DesktopLease? {
		lock.lock()
		defer { lock.unlock() }
		pruneExpiredLocked()
		return activeLease
	}

	/// Acquires (or renews for the same holder) the single exclusive desktop mutation lease.
	public func acquireMutationLease(
		holderId: String,
		expectedEpoch: UInt64? = nil
	) throws -> DesktopLease {
		lock.lock()
		defer { lock.unlock() }
		if paused { throw DesktopLeaseError.paused }
		if let expectedEpoch, expectedEpoch != sessionEpoch {
			throw DesktopLeaseError.staleEpoch(expected: expectedEpoch, current: sessionEpoch)
		}
		pruneExpiredLocked()
		let now = clock()
		if let existing = activeLease {
			if existing.holderId != holderId {
				throw DesktopLeaseError.leaseHeldByOther(holderId: existing.holderId)
			}
			let renewed = DesktopLease(
				token: existing.token,
				holderId: holderId,
				epoch: sessionEpoch,
				expiresAtMs: now + leaseTTLMs
			)
			activeLease = renewed
			return renewed
		}
		let created = DesktopLease(
			token: "lease-\(UUID().uuidString)",
			holderId: holderId,
			epoch: sessionEpoch,
			expiresAtMs: now + leaseTTLMs
		)
		activeLease = created
		return created
	}

	/// Validates an in-flight or queued mutation call against the active exclusive lease and epoch.
	public func validateMutation(leaseToken: String, epoch: UInt64) throws {
		lock.lock()
		defer { lock.unlock() }
		if paused { throw DesktopLeaseError.paused }
		if epoch != sessionEpoch {
			throw DesktopLeaseError.staleEpoch(expected: epoch, current: sessionEpoch)
		}
		guard let lease = activeLease, lease.token == leaseToken else {
			throw DesktopLeaseError.leaseMissingOrRevoked
		}
		if clock() > lease.expiresAtMs {
			activeLease = nil
			throw DesktopLeaseError.leaseExpired
		}
	}

	/// Releases a lease voluntarily and returns any held keys/buttons that still need release.
	public func releaseMutationLease(token: String) -> TakeoverReleasePlan? {
		lock.lock()
		defer { lock.unlock() }
		guard let lease = activeLease, lease.token == token else { return nil }
		activeLease = nil
		sessionEpoch &+= 1
		let plan = TakeoverReleasePlan(
			revokedHolderId: lease.holderId,
			newEpoch: sessionEpoch,
			keysToRelease: heldKeys.sorted(),
			buttonsToRelease: Array(heldButtons)
		)
		heldKeys.removeAll()
		heldButtons.removeAll()
		return plan
	}

	public func recordKeyDown(_ keyCode: UInt16) {
		lock.lock()
		heldKeys.insert(keyCode)
		lock.unlock()
	}

	public func recordKeyUp(_ keyCode: UInt16) {
		lock.lock()
		heldKeys.remove(keyCode)
		lock.unlock()
	}

	public func recordButtonDown(_ button: MouseButtonKind) {
		lock.lock()
		heldButtons.insert(button)
		lock.unlock()
	}

	public func recordButtonUp(_ button: MouseButtonKind) {
		lock.lock()
		heldButtons.remove(button)
		lock.unlock()
	}

	/// User pause or local takeover: immediately invalidates any active lease, bumps session epoch,
	/// fences all stale in-flight and queued mutations, and returns held keys/buttons to release.
	public func userTakeoverOrPause(pause: Bool) -> TakeoverReleasePlan {
		lock.lock()
		defer { lock.unlock() }
		paused = pause
		let revokedHolder = activeLease?.holderId
		activeLease = nil
		sessionEpoch &+= 1
		let plan = TakeoverReleasePlan(
			revokedHolderId: revokedHolder,
			newEpoch: sessionEpoch,
			keysToRelease: heldKeys.sorted(),
			buttonsToRelease: Array(heldButtons)
		)
		heldKeys.removeAll()
		heldButtons.removeAll()
		return plan
	}

	public func resumeFromPause() -> UInt64 {
		lock.lock()
		defer { lock.unlock() }
		paused = false
		sessionEpoch &+= 1
		return sessionEpoch
	}

	private func pruneExpiredLocked() {
		if let lease = activeLease, clock() > lease.expiresAtMs {
			activeLease = nil
			heldKeys.removeAll()
			heldButtons.removeAll()
		}
	}
}
