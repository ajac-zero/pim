import CPosixAt
import CryptoKit
import Darwin
import Foundation

/// Structured conflict details matching Pim's conditional write conflict payload.
public struct ScopedFileConflict: Codable, Equatable, Sendable {
	public let error: String
	public let code: String
	public let path: String
	public let expectedHash: String
	public let currentHash: String?
	public let currentSize: Int?
	public let currentMtime: Double?

	public init(
		code: String,
		path: String,
		expectedHash: String,
		currentHash: String?,
		currentSize: Int?,
		currentMtime: Double?
	) {
		self.error = "conflict"
		self.code = code
		self.path = path
		self.expectedHash = expectedHash
		self.currentHash = currentHash
		self.currentSize = currentSize
		self.currentMtime = currentMtime
	}
}

/// Error returned by descriptor-relative scoped file operations.
public struct ScopedFileError: Error, Codable, Equatable, Sendable {
	public let code: String
	public let message: String
	public let conflict: ScopedFileConflict?

	public init(code: String, message: String, conflict: ScopedFileConflict? = nil) {
		self.code = code
		self.message = message
		self.conflict = conflict
	}
}

public struct ScopedReadResult: Codable, Equatable, Sendable {
	public let data: String
	public let size: Int
	public let sha256: String
	public let revision: String
}

public struct ScopedListEntry: Codable, Equatable, Sendable {
	public let name: String
	public let type: String
	public let path: String
}

public struct ScopedListResult: Codable, Equatable, Sendable {
	public let entries: [ScopedListEntry]
}

public struct ScopedIdentityResult: Codable, Equatable, Sendable {
	public let identity: String
	public let files: [String: String]
}

public struct ScopedWriteResult: Codable, Equatable, Sendable {
	public let path: String
	public let sha256: String?
	public let revision: String?
	public let size: Int
	public let mtime: Double
}

/// Optional test hooks invoked at exact points during descriptor-relative operations so unit tests
/// can deterministically stage symlink-swap races without relying on timing alone.
public struct ScopedFileHooks: @unchecked Sendable {
	public var afterDirectoryOpen: ((String, Int32) -> Void)?
	public var afterTempSync: ((Int32, String) -> Void)?

	public init(
		afterDirectoryOpen: ((String, Int32) -> Void)? = nil,
		afterTempSync: ((Int32, String) -> Void)? = nil
	) {
		self.afterDirectoryOpen = afterDirectoryOpen
		self.afterTempSync = afterTempSync
	}
}

/// In-process write serialization table keyed by canonical parent directory identity `(dev, ino)`
/// plus leaf filename so competing CAS writers serialize even across distinct directory descriptors.
public final class ScopedWriteLockTable: @unchecked Sendable {
	private let condition = NSCondition()
	private var activeKeys = Set<String>()

	public init() {}

	public func withLock<T>(key: String, _ body: () throws -> T) rethrows -> T {
		condition.lock()
		while activeKeys.contains(key) {
			condition.wait()
		}
		activeKeys.insert(key)
		condition.unlock()

		defer {
			condition.lock()
			activeKeys.remove(key)
			condition.broadcast()
			condition.unlock()
		}
		return try body()
	}
}

/// Descriptor-relative no-follow file adapter for macOS scoped app files.
///
/// Mirrors the Linux `/proc/self/fd` implementation in `services/computer/pim-computer.ts` using
/// POSIX `openat(..., O_NOFOLLOW | O_CLOEXEC)`, `fstatat(..., AT_SYMLINK_NOFOLLOW)`, `mkdirat`,
/// `fchmod`, `fsync`, `renameat`, and `unlinkat` relative to pinned directory descriptors.
/// Never relies on a `realpath`-only pre-check.
public final class ScopedFileAdapter: @unchecked Sendable {
	public static let workspacePrefix = "/workspace"
	public static let defaultReadLimit = 524_288
	public static let hashMaxBytes = 5 * 1_048_576
	public static let identityFileLimit = 4_194_304
	public static let identityTotalBytesLimit = 33_554_432
	public static let identityMaxEntries = 4096
	public static let identityMaxPathBytes = 131_072

	private let baseRoot: String
	private let lockTable: ScopedWriteLockTable
	private let hooks: ScopedFileHooks

	public init(
		baseRoot: String,
		lockTable: ScopedWriteLockTable = ScopedWriteLockTable(),
		hooks: ScopedFileHooks = ScopedFileHooks()
	) {
		self.baseRoot = baseRoot
		self.lockTable = lockTable
		self.hooks = hooks
	}

	// MARK: - Public operations

	public func read(root: String, child: String, limit: Int = ScopedFileAdapter.defaultReadLimit) throws -> ScopedReadResult {
		let parsed = try parseScopedPaths(scope: root, child: child, allowEmptyLeaf: false)
		let parentFD = try openPinnedDirectory(components: parsed.parentComponents, create: false)
		defer { Darwin.close(parentFD) }

		guard let leaf = parsed.leaf else {
			throw ScopedFileError(code: "EINVAL", message: "App file path must name a file")
		}
		let bytes = try readRegularFile(dirFD: parentFD, name: leaf, limit: limit)
		let digest = sha256Hex(bytes)
		return ScopedReadResult(
			data: bytes.base64EncodedString(),
			size: bytes.count,
			sha256: digest,
			revision: digest
		)
	}

	public func list(root: String, child: String = "") throws -> ScopedListResult {
		let parsed = try parseScopedPaths(scope: root, child: child, allowEmptyLeaf: true)
		let dirFD = try openPinnedDirectory(components: parsed.allComponents, create: false)
		defer { Darwin.close(dirFD) }

		let names = try readDirectoryNames(dirFD: dirFD)
		var entries: [ScopedListEntry] = []
		entries.reserveCapacity(names.count)
		for name in names {
			var st = Darwin.stat()
			guard Darwin.fstatat(dirFD, name, &st, AT_SYMLINK_NOFOLLOW) == 0 else {
				let err = errno
				if err == ENOENT { continue }
				throw posixError(err, path: parsed.virtual)
			}
			let fileType = st.st_mode & S_IFMT
			if fileType == S_IFREG || fileType == S_IFDIR {
				let entryPath = child.isEmpty ? name : "\(child)/\(name)"
				entries.append(ScopedListEntry(
					name: name,
					type: fileType == S_IFDIR ? "directory" : "file",
					path: entryPath
				))
			}
		}
		entries.sort { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
		return ScopedListResult(entries: entries)
	}

	public func identity(root: String) throws -> ScopedIdentityResult {
		let parsed = try parseScopedPaths(scope: root, child: "", allowEmptyLeaf: true)
		let rootFD = try openPinnedDirectory(components: parsed.allComponents, create: false)
		defer { Darwin.close(rootFD) }

		var hasher = SHA256()
		var files: [String: String] = [:]
		var count = 0
		var totalBytes = 0
		var pathBytes = 0

		func visit(dirFD: Int32, relPrefix: String) throws {
			count += 1
			pathBytes += relPrefix.utf8.count
			if count > Self.identityMaxEntries || pathBytes > Self.identityMaxPathBytes {
				throw ScopedFileError(code: "EFBIG", message: "App folder identity exceeds the entry or path limit")
			}
			hasher.update(data: jsonArrayData([relPrefix, "directory"]))

			let names = try readDirectoryNames(dirFD: dirFD).sorted(by: jsCodeUnitSort)
			for name in names {
				let child = relPrefix.isEmpty ? name : "\(relPrefix)/\(name)"
				var st = Darwin.stat()
				guard Darwin.fstatat(dirFD, name, &st, AT_SYMLINK_NOFOLLOW) == 0 else {
					throw posixError(errno, path: "\(parsed.virtual)/\(child)")
				}
				let fileType = st.st_mode & S_IFMT
				if fileType == S_IFLNK {
					throw ScopedFileError(code: "EACCES", message: "App files cannot be symbolic links")
				}
				if fileType == S_IFDIR {
					let subFD = pim_openat_dir_nofollow(dirFD, name)
					if subFD < 0 {
						let err = errno
						if err == ELOOP || err == ENOTDIR {
							throw ScopedFileError(code: "EACCES", message: "App folders cannot contain symbolic links")
						}
						throw posixError(err, path: "\(parsed.virtual)/\(child)")
					}
					defer { Darwin.close(subFD) }
					hooks.afterDirectoryOpen?(name, subFD)
					try visit(dirFD: subFD, relPrefix: child)
				} else if fileType == S_IFREG {
					count += 1
					pathBytes += child.utf8.count
					if count > Self.identityMaxEntries || pathBytes > Self.identityMaxPathBytes {
						throw ScopedFileError(code: "EFBIG", message: "App folder identity exceeds the entry or path limit")
					}
					let data = try readRegularFile(dirFD: dirFD, name: name, limit: Self.identityFileLimit)
					totalBytes += data.count
					if totalBytes > Self.identityTotalBytesLimit {
						throw ScopedFileError(code: "EFBIG", message: "App folders are limited to 32 MiB")
					}
					let fileHash = sha256Hex(data)
					files[child] = fileHash
					hasher.update(data: jsonArrayData([child, "file", fileHash]))
				} else {
					throw ScopedFileError(code: "EINVAL", message: "App assets must be regular files")
				}
			}
		}

		try visit(dirFD: rootFD, relPrefix: "")
		let digest = hasher.finalize().map { String(format: "%02x", $0) }.joined()
		return ScopedIdentityResult(identity: digest, files: files)
	}

	public func mkdir(root: String, child: String) throws {
		let parsed = try parseScopedPaths(scope: root, child: child, allowEmptyLeaf: true)
		let dirFD = try openPinnedDirectory(components: parsed.allComponents, create: true)
		Darwin.close(dirFD)
	}

	public func write(
		root: String,
		child: String,
		data: Data,
		expectedRevision: String,
		mode: mode_t? = nil
	) throws -> ScopedWriteResult {
		guard isValidExpectedRevision(expectedRevision) else {
			throw ScopedFileError(code: "EINVAL", message: "A conditional revision is required for app writes")
		}
		guard data.count <= Self.defaultReadLimit else {
			throw ScopedFileError(code: "EFBIG", message: "App file exceeds the 512 KiB transport limit")
		}

		let parsed = try parseScopedPaths(scope: root, child: child, allowEmptyLeaf: false)
		guard let leaf = parsed.leaf else {
			throw ScopedFileError(code: "EINVAL", message: "App write path must name a file")
		}

		let parentFD = try openPinnedDirectory(components: parsed.parentComponents, create: false)
		defer { Darwin.close(parentFD) }

		var parentStat = Darwin.stat()
		guard Darwin.fstat(parentFD, &parentStat) == 0 else {
			throw posixError(errno, path: parsed.virtual)
		}
		let lockKey = "\(parentStat.st_dev):\(parentStat.st_ino):\(leaf)"

		return try lockTable.withLock(key: lockKey) {
			let tempName = ".\(leaf).pim-\(UUID().uuidString)"
			let createMode: mode_t = mode ?? 0o666
			let tempFD = pim_openat_file_create_excl_nofollow(parentFD, tempName, createMode)
			if tempFD < 0 {
				throw posixError(errno, path: parsed.virtual)
			}

			var tempClosed = false
			var renamed = false
			defer {
				if !tempClosed {
					Darwin.close(tempFD)
				}
				if !renamed {
					_ = Darwin.unlinkat(parentFD, tempName, 0)
				}
			}

			try writeAll(fd: tempFD, data: data, virtualPath: parsed.virtual)
			if Darwin.fsync(tempFD) != 0 {
				throw posixError(errno, path: parsed.virtual)
			}
			hooks.afterTempSync?(parentFD, tempName)

			var beforeStat = Darwin.stat()
			let beforeExists: Bool
			if Darwin.fstatat(parentFD, leaf, &beforeStat, AT_SYMLINK_NOFOLLOW) == 0 {
				beforeExists = true
			} else if errno == ENOENT {
				beforeExists = false
			} else {
				throw posixError(errno, path: parsed.virtual)
			}

			if beforeExists {
				let fileType = beforeStat.st_mode & S_IFMT
				if fileType == S_IFLNK {
					throw ScopedFileError(code: "EACCES", message: "App files cannot be symbolic links")
				}
				if fileType == S_IFDIR {
					throw ScopedFileError(code: "EISDIR", message: "EISDIR: is a directory, open '\(parsed.virtual)'")
				}
				if fileType != S_IFREG {
					throw ScopedFileError(code: "EINVAL", message: "App assets must be regular files")
				}
			}

			let currentHash: String?
			let currentSize: Int?
			let currentMtime: Double?
			if beforeExists {
				let size = Int(beforeStat.st_size)
				currentSize = size
				currentMtime = mtimeMs(beforeStat)
				if size <= Self.hashMaxBytes {
					let existingBytes = try readRegularFile(dirFD: parentFD, name: leaf, limit: Self.hashMaxBytes)
					currentHash = sha256Hex(existingBytes)
				} else {
					currentHash = nil
				}
			} else {
				currentHash = nil
				currentSize = nil
				currentMtime = nil
			}

			let conflictCode: String?
			if !beforeExists {
				conflictCode = expectedRevision == "absent" ? nil : "missing"
			} else if expectedRevision == "absent" {
				conflictCode = "exists"
			} else if currentHash == expectedRevision {
				conflictCode = nil
			} else {
				conflictCode = "hash_mismatch"
			}

			if let conflictCode {
				let reasonText: String
				switch conflictCode {
				case "exists": reasonText = "already exists"
				case "missing": reasonText = "is gone"
				default: reasonText = "changed since it was read"
				}
				let conflict = ScopedFileConflict(
					code: conflictCode,
					path: parsed.virtual,
					expectedHash: expectedRevision,
					currentHash: currentHash,
					currentSize: currentSize,
					currentMtime: currentMtime
				)
				throw ScopedFileError(
					code: "conflict",
					message: "\(parsed.virtual) \(reasonText)",
					conflict: conflict
				)
			}

			// Preserve permissions on the open staged descriptor so a leaf swap cannot redirect chmod.
			if beforeExists {
				if Darwin.fchmod(tempFD, beforeStat.st_mode & 0o7777) != 0 {
					throw posixError(errno, path: parsed.virtual)
				}
			}

			var writtenStat = Darwin.stat()
			if Darwin.fstat(tempFD, &writtenStat) != 0 {
				throw posixError(errno, path: parsed.virtual)
			}
			Darwin.close(tempFD)
			tempClosed = true

			if Darwin.renameat(parentFD, tempName, parentFD, leaf) != 0 {
				throw posixError(errno, path: parsed.virtual)
			}
			renamed = true

			let writtenSize = Int(writtenStat.st_size)
			let writtenHash = writtenSize <= Self.hashMaxBytes ? sha256Hex(data) : nil
			return ScopedWriteResult(
				path: parsed.virtual,
				sha256: writtenHash,
				revision: writtenHash,
				size: writtenSize,
				mtime: mtimeMs(writtenStat)
			)
		}
	}

	// MARK: - Path parsing & descriptor traversal

	private struct ParsedScopedPaths {
		let parentComponents: [String]
		let leaf: String?
		let allComponents: [String]
		let virtual: String
	}

	private func parseScopedPaths(scope: String, child: String, allowEmptyLeaf: Bool) throws -> ParsedScopedPaths {
		let rootRelative = try workspaceRelative(scope)
		if child.contains("\0") || child.contains("\\") || child.hasPrefix("/") {
			throw ScopedFileError(code: "EACCES", message: "App paths must be relative to the granted folder without traversal")
		}
		let childPartsRaw = child.isEmpty ? [] : child.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
		for part in childPartsRaw {
			if part == "." || part == ".." {
				throw ScopedFileError(code: "EACCES", message: "App paths must be relative to the granted folder without traversal")
			}
		}
		let rootParts = rootRelative.isEmpty ? [] : rootRelative.split(separator: "/").map(String.init)
		let childParts = childPartsRaw.filter { !$0.isEmpty }
		let all = rootParts + childParts
		let virtual = all.isEmpty ? Self.workspacePrefix : "\(Self.workspacePrefix)/\(all.joined(separator: "/"))"

		if !allowEmptyLeaf {
			guard let leaf = all.last else {
				throw ScopedFileError(code: "EINVAL", message: "App file path must name a file")
			}
			return ParsedScopedPaths(
				parentComponents: Array(all.dropLast()),
				leaf: leaf,
				allComponents: all,
				virtual: virtual
			)
		}
		return ParsedScopedPaths(
			parentComponents: all,
			leaf: nil,
			allComponents: all,
			virtual: virtual
		)
	}

	private func workspaceRelative(_ virtual: String) throws -> String {
		if !virtual.hasPrefix("/") || virtual.contains("\0") {
			throw ScopedFileError(code: "EINVAL", message: "\(virtual) is not an absolute path under \(Self.workspacePrefix)")
		}
		var stack: [String] = []
		for segment in virtual.split(separator: "/") {
			if segment == "." || segment.isEmpty { continue }
			if segment == ".." {
				if !stack.isEmpty { stack.removeLast() }
			} else {
				stack.append(String(segment))
			}
		}
		let resolved = "/" + stack.joined(separator: "/")
		if resolved == Self.workspacePrefix { return "" }
		let prefix = Self.workspacePrefix + "/"
		guard resolved.hasPrefix(prefix) else {
			throw ScopedFileError(code: "EACCES", message: "\(virtual) is outside \(Self.workspacePrefix)")
		}
		return String(resolved.dropFirst(prefix.count))
	}

	private func openPinnedDirectory(components: [String], create: Bool) throws -> Int32 {
		var currentFD = pim_open_dir_nofollow(baseRoot)
		if currentFD < 0 {
			let err = errno
			if err == ELOOP || err == ENOTDIR {
				throw ScopedFileError(code: "EACCES", message: "App folders cannot contain symbolic links")
			}
			throw posixError(err, path: Self.workspacePrefix)
		}

		for component in components {
			if create {
				if Darwin.mkdirat(currentFD, component, 0o755) != 0 {
					let err = errno
					if err != EEXIST {
						Darwin.close(currentFD)
						throw posixError(err, path: component)
					}
				}
			}
			let nextFD = pim_openat_dir_nofollow(currentFD, component)
			if nextFD < 0 {
				let err = errno
				Darwin.close(currentFD)
				if err == ELOOP || err == ENOTDIR {
					throw ScopedFileError(code: "EACCES", message: "App folders cannot contain symbolic links")
				}
				throw posixError(err, path: component)
			}
			Darwin.close(currentFD)
			currentFD = nextFD
			hooks.afterDirectoryOpen?(component, currentFD)
		}

		return currentFD
	}

	private func readRegularFile(dirFD: Int32, name: String, limit: Int) throws -> Data {
		let fd = pim_openat_file_ro_nofollow(dirFD, name)
		if fd < 0 {
			let err = errno
			if err == ELOOP {
				throw ScopedFileError(code: "EACCES", message: "App files cannot be symbolic links")
			}
			if err == EISDIR {
				throw ScopedFileError(code: "EINVAL", message: "App assets must be regular files")
			}
			throw posixError(err, path: name)
		}
		defer { Darwin.close(fd) }

		var st = Darwin.stat()
		guard Darwin.fstat(fd, &st) == 0 else {
			throw posixError(errno, path: name)
		}
		guard (st.st_mode & S_IFMT) == S_IFREG else {
			throw ScopedFileError(code: "EINVAL", message: "App assets must be regular files")
		}
		if st.st_size > Int64(limit) {
			throw ScopedFileError(code: "EFBIG", message: "App file exceeds the 512 KiB transport limit")
		}

		var result = Data()
		result.reserveCapacity(min(Int(st.st_size), limit))
		var buffer = [UInt8](repeating: 0, count: 65_536)
		while true {
			let readCount = Darwin.read(fd, &buffer, buffer.count)
			if readCount > 0 {
				if result.count + readCount > limit {
					throw ScopedFileError(code: "EFBIG", message: "App file exceeds the 512 KiB transport limit")
				}
				result.append(buffer, count: readCount)
			} else if readCount == 0 {
				break
			} else {
				let err = errno
				if err == EINTR { continue }
				throw posixError(err, path: name)
			}
		}
		return result
	}

	private func readDirectoryNames(dirFD: Int32) throws -> [String] {
		let dupFD = Darwin.dup(dirFD)
		if dupFD < 0 {
			throw posixError(errno, path: Self.workspacePrefix)
		}
		guard let dir = Darwin.fdopendir(dupFD) else {
			let err = errno
			Darwin.close(dupFD)
			throw posixError(err, path: Self.workspacePrefix)
		}
		defer { Darwin.closedir(dir) }

		var names: [String] = []
		while true {
			errno = 0
			guard let entry = Darwin.readdir(dir) else {
				let err = errno
				if err != 0 {
					throw posixError(err, path: Self.workspacePrefix)
				}
				break
			}
			let name = String(cString: pim_dirent_name(entry))
			if name == "." || name == ".." { continue }
			names.append(name)
		}
		return names
	}

	private func writeAll(fd: Int32, data: Data, virtualPath: String) throws {
		try data.withUnsafeBytes { rawBuffer in
			guard let base = rawBuffer.baseAddress else { return }
			var written = 0
			while written < rawBuffer.count {
				let n = Darwin.write(fd, base.advanced(by: written), rawBuffer.count - written)
				if n > 0 {
					written += n
				} else if n < 0 {
					let err = errno
					if err == EINTR { continue }
					throw posixError(err, path: virtualPath)
				}
			}
		}
	}

	private func isValidExpectedRevision(_ value: String) -> Bool {
		if value == "absent" { return true }
		guard value.count == 64 else { return false }
		return value.utf8.allSatisfy { ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 102) }
	}

	private func sha256Hex(_ data: Data) -> String {
		SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
	}

	private func jsonArrayData(_ items: [String]) -> Data {
		let encoder = JSONEncoder()
		encoder.outputFormatting = [.withoutEscapingSlashes]
		return (try? encoder.encode(items)) ?? Data()
	}

	private func jsCodeUnitSort(_ lhs: String, _ rhs: String) -> Bool {
		lhs.utf16.lexicographicallyPrecedes(rhs.utf16)
	}

	private func mtimeMs(_ st: Darwin.stat) -> Double {
		Double(st.st_mtimespec.tv_sec) * 1000.0 + Double(st.st_mtimespec.tv_nsec) / 1_000_000.0
	}

	private func posixError(_ err: Int32, path: String) -> ScopedFileError {
		let (code, reason): (String, String)
		switch err {
		case ENOENT: (code, reason) = ("ENOENT", "no such file or directory")
		case EEXIST: (code, reason) = ("EEXIST", "file already exists")
		case ENOTDIR: (code, reason) = ("ENOTDIR", "not a directory")
		case EISDIR: (code, reason) = ("EISDIR", "is a directory")
		case ENOTEMPTY: (code, reason) = ("ENOTEMPTY", "directory not empty")
		case EACCES: (code, reason) = ("EACCES", "permission denied")
		case EPERM: (code, reason) = ("EPERM", "operation not permitted")
		case ELOOP: (code, reason) = ("EACCES", "symbolic links are not permitted")
		default: (code, reason) = ("EIO", String(cString: strerror(err)))
		}
		return ScopedFileError(code: code, message: "\(code): \(reason) '\(path)'")
	}
}
