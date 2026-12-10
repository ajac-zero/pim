import Darwin
import Foundation

public enum ReceiptState: String, Codable, Equatable, Sendable {
	case started
	case completed
	case failed
	case unknown
}

public struct ReceiptEntry: Codable, Equatable, Sendable, Identifiable {
	public var id: String { operationId }
	public let operationId: String
	public let outpostId: String
	public let capability: String
	public let summary: String
	public let state: ReceiptState
	public let timestampMs: Int64
	public let outcome: String?

	public init(
		operationId: String,
		outpostId: String,
		capability: String,
		summary: String,
		state: ReceiptState,
		timestampMs: Int64,
		outcome: String? = nil
	) {
		self.operationId = operationId
		self.outpostId = outpostId
		self.capability = capability
		self.summary = summary
		self.state = state
		self.timestampMs = timestampMs
		self.outcome = outcome
	}
}

public enum ReceiptBeginDecision: Equatable, Sendable {
	case proceed
	case duplicateCompleted(ReceiptEntry)
	case unknownPriorOutcome(ReceiptEntry)
}

/// Append-only local receipt journal stored in a `0700` state directory (`0600` file).
///
/// Prevents duplicate side effects when an operation is retried, and preserves interrupted or
/// crashed in-flight operations as `.unknown` on restart rather than silently re-running them.
public final class ReceiptJournal: @unchecked Sendable {
	public let filePath: String
	private let lock = NSLock()
	private var entriesById: [String: ReceiptEntry] = [:]
	private var orderedIds: [String] = []
	private let maxInMemoryEntries: Int

	public init(filePath: String, maxInMemoryEntries: Int = 500) throws {
		self.filePath = filePath
		self.maxInMemoryEntries = maxInMemoryEntries
		try ensureStorageLocked()
		try loadExisting()
	}

	private func loadExisting() throws {
		guard FileManager.default.fileExists(atPath: filePath) else { return }
		let data = try Data(contentsOf: URL(fileURLWithPath: filePath))
		guard let text = String(data: data, encoding: .utf8) else { return }
		let decoder = JSONDecoder()
		for line in text.split(separator: "\n") {
			guard !line.isEmpty, let entry = try? decoder.decode(ReceiptEntry.self, from: Data(line.utf8)) else {
				continue
			}
			if entriesById[entry.operationId] == nil {
				orderedIds.append(entry.operationId)
			}
			entriesById[entry.operationId] = entry
		}
		// Any entry still marked `.started` when reopening the journal after crash/restart has an unknown outcome.
		var promoted: [ReceiptEntry] = []
		for (opId, entry) in entriesById where entry.state == .started {
			let unknownEntry = ReceiptEntry(
				operationId: entry.operationId,
				outpostId: entry.outpostId,
				capability: entry.capability,
				summary: entry.summary,
				state: .unknown,
				timestampMs: Self.nowMs(),
				outcome: "Process restarted before completion; outcome unknown"
			)
			entriesById[opId] = unknownEntry
			promoted.append(unknownEntry)
		}
		for item in promoted {
			try appendRecordLocked(item)
		}
		trimLocked()
	}

	public func begin(
		operationId: String,
		outpostId: String,
		capability: String,
		summary: String
	) throws -> ReceiptBeginDecision {
		lock.lock()
		defer { lock.unlock() }

		if let existing = entriesById[operationId] {
			switch existing.state {
			case .completed:
				return .duplicateCompleted(existing)
			case .started, .unknown:
				return .unknownPriorOutcome(existing)
			case .failed:
				// Previously failed before completion; allow retry under a fresh attempt record.
				break
			}
		}

		let entry = ReceiptEntry(
			operationId: operationId,
			outpostId: outpostId,
			capability: capability,
			summary: SecretRedactor.redact(summary),
			state: .started,
			timestampMs: Self.nowMs()
		)
		try recordLocked(entry)
		return .proceed
	}

	public func finish(operationId: String, state: ReceiptState, outcome: String? = nil) throws {
		lock.lock()
		defer { lock.unlock() }
		guard let existing = entriesById[operationId] else { return }
		let updated = ReceiptEntry(
			operationId: existing.operationId,
			outpostId: existing.outpostId,
			capability: existing.capability,
			summary: existing.summary,
			state: state,
			timestampMs: Self.nowMs(),
			outcome: outcome.map(SecretRedactor.redact)
		)
		try recordLocked(updated)
	}

	/// Finishes a `.started` receipt, or records a standalone receipt when `begin` was missed.
	/// Leaves already-finalized receipts intact (for example a task already marked stopped by the user).
	public func finishOrRecord(
		operationId: String,
		outpostId: String,
		capability: String,
		summary: String,
		state: ReceiptState,
		outcome: String? = nil
	) throws {
		lock.lock()
		defer { lock.unlock() }
		if let existing = entriesById[operationId] {
			guard existing.state == .started else { return }
			let updated = ReceiptEntry(
				operationId: existing.operationId,
				outpostId: existing.outpostId,
				capability: existing.capability,
				summary: existing.summary,
				state: state,
				timestampMs: Self.nowMs(),
				outcome: outcome.map(SecretRedactor.redact)
			)
			try recordLocked(updated)
			return
		}
		let entry = ReceiptEntry(
			operationId: operationId,
			outpostId: outpostId,
			capability: capability,
			summary: SecretRedactor.redact(summary),
			state: state,
			timestampMs: Self.nowMs(),
			outcome: outcome.map(SecretRedactor.redact)
		)
		try recordLocked(entry)
	}

	public func entry(for operationId: String) -> ReceiptEntry? {
		lock.lock()
		defer { lock.unlock() }
		return entriesById[operationId]
	}

	public func recent(limit: Int = 50) -> [ReceiptEntry] {
		lock.lock()
		defer { lock.unlock() }
		let ids = orderedIds.suffix(limit).reversed()
		return ids.compactMap { entriesById[$0] }
	}

	private func recordLocked(_ entry: ReceiptEntry) throws {
		try appendRecordLocked(entry)
		if entriesById[entry.operationId] == nil {
			orderedIds.append(entry.operationId)
		}
		entriesById[entry.operationId] = entry
		trimLocked()
	}

	private func trimLocked() {
		while orderedIds.count > maxInMemoryEntries {
			let oldest = orderedIds.removeFirst()
			entriesById.removeValue(forKey: oldest)
		}
	}

	private func ensureStorageLocked() throws {
		let dir = (filePath as NSString).deletingLastPathComponent
		try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
		_ = Darwin.chmod(dir, 0o700)

		let fd = Darwin.open(filePath, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0o600)
		guard fd >= 0 else {
			throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
		}
		defer { Darwin.close(fd) }
		_ = Darwin.fchmod(fd, 0o600)
	}

	private func appendRecordLocked(_ entry: ReceiptEntry) throws {
		let dir = (filePath as NSString).deletingLastPathComponent
		try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
		_ = Darwin.chmod(dir, 0o700)

		let encoder = JSONEncoder()
		encoder.outputFormatting = [.withoutEscapingSlashes]
		var line = try encoder.encode(entry)
		line.append(0x0A)

		let fd = Darwin.open(filePath, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0o600)
		guard fd >= 0 else {
			throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
		}
		defer { Darwin.close(fd) }
		_ = Darwin.fchmod(fd, 0o600)

		try line.withUnsafeBytes { rawBuffer in
			guard let base = rawBuffer.baseAddress else { return }
			var written = 0
			while written < rawBuffer.count {
				let n = Darwin.write(fd, base.advanced(by: written), rawBuffer.count - written)
				if n > 0 {
					written += n
				} else if n < 0 && errno != EINTR {
					throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
				}
			}
		}
		_ = Darwin.fsync(fd)
	}

	private static func nowMs() -> Int64 {
		Int64(Date().timeIntervalSince1970 * 1000.0)
	}
}
