import CPosixAt
import Darwin
import Foundation

/// Verified local peer credentials obtained from `getpeereid` and `LOCAL_PEERPID`.
public struct IPCPeer: Equatable, Sendable {
	public let uid: uid_t
	public let gid: gid_t
	public let pid: pid_t

	public init(uid: uid_t, gid: gid_t, pid: pid_t) {
		self.uid = uid
		self.gid = gid
		self.pid = pid
	}
}

public enum LocalIPCError: Error, Equatable, Sendable {
	case invalidDirectoryPermissions(String)
	case pathTooLong(String)
	case socketFailed(Int32)
	case bindFailed(Int32)
	case listenFailed(Int32)
	case connectFailed(Int32)
	case unauthorizedPeer(uid_t)
	case messageTooLarge(Int)
	case invalidFrame
	case closed
}

/// JSON-line RPC request sent over the authenticated local Unix domain socket.
public struct IPCRequest: Codable, Equatable, Sendable {
	public let id: String
	public let method: String
	public let params: [String: IPCJSONValue]?

	public init(id: String, method: String, params: [String: IPCJSONValue]? = nil) {
		self.id = id
		self.method = method
		self.params = params
	}
}

/// JSON-line RPC response returned by the local Unix domain socket server.
public struct IPCResponse: Codable, Equatable, Sendable {
	public let id: String
	public let ok: Bool
	public let result: IPCJSONValue?
	public let error: IPCErrorBody?

	public init(id: String, ok: Bool, result: IPCJSONValue? = nil, error: IPCErrorBody? = nil) {
		self.id = id
		self.ok = ok
		self.result = result
		self.error = error
	}
}

public struct IPCErrorBody: Codable, Equatable, Sendable {
	public let code: String
	public let message: String

	public init(code: String, message: String) {
		self.code = code
		self.message = message
	}
}

/// Lightweight Sendable JSON value representation for local IPC payloads.
public enum IPCJSONValue: Codable, Equatable, Sendable {
	case null
	case bool(Bool)
	case int(Int64)
	case double(Double)
	case string(String)
	case array([IPCJSONValue])
	case object([String: IPCJSONValue])

	public init(from decoder: Decoder) throws {
		let container = try decoder.singleValueContainer()
		if container.decodeNil() {
			self = .null
		} else if let b = try? container.decode(Bool.self) {
			self = .bool(b)
		} else if let i = try? container.decode(Int64.self) {
			self = .int(i)
		} else if let d = try? container.decode(Double.self) {
			self = .double(d)
		} else if let s = try? container.decode(String.self) {
			self = .string(s)
		} else if let arr = try? container.decode([IPCJSONValue].self) {
			self = .array(arr)
		} else if let obj = try? container.decode([String: IPCJSONValue].self) {
			self = .object(obj)
		} else {
			throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unsupported JSON value")
		}
	}

	public func encode(to encoder: Encoder) throws {
		var container = encoder.singleValueContainer()
		switch self {
		case .null: try container.encodeNil()
		case .bool(let b): try container.encode(b)
		case .int(let i): try container.encode(i)
		case .double(let d): try container.encode(d)
		case .string(let s): try container.encode(s)
		case .array(let a): try container.encode(a)
		case .object(let o): try container.encode(o)
		}
	}

	public var stringValue: String? {
		if case .string(let s) = self { return s }
		return nil
	}

	public var boolValue: Bool? {
		if case .bool(let b) = self { return b }
		return nil
	}

	public var intValue: Int? {
		switch self {
		case .int(let i): return Int(i)
		case .double(let d): return Int(d)
		default: return nil
		}
	}

	public var doubleValue: Double? {
		switch self {
		case .double(let d): return d
		case .int(let i): return Double(i)
		default: return nil
		}
	}

	public var objectValue: [String: IPCJSONValue]? {
		if case .object(let o) = self { return o }
		return nil
	}

	public var arrayValue: [IPCJSONValue]? {
		if case .array(let a) = self { return a }
		return nil
	}
}

/// Prevents `SIGPIPE` from terminating the process when writing to a closed local socket.
/// Call once early on the main thread before any IPC sockets are created.
public func ignoreSIGPIPE() {
	_ = Darwin.signal(SIGPIPE, SIG_IGN)
}

private func setNoSigPipe(_ fd: Int32) {
	var opt: Int32 = 1
	_ = Darwin.setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &opt, socklen_t(MemoryLayout<Int32>.size))
}

/// Validates that a Unix socket directory is owned by the current user and has strict `0700` permissions
/// (no group or world bits set, and not a symlink).
public func verifySecureSocketDirectory(_ directoryPath: String) throws {
	var st = Darwin.stat()
	guard Darwin.lstat(directoryPath, &st) == 0 else {
		throw LocalIPCError.invalidDirectoryPermissions("Directory does not exist: \(directoryPath)")
	}
	guard (st.st_mode & S_IFMT) == S_IFDIR else {
		throw LocalIPCError.invalidDirectoryPermissions("Socket parent is not a directory: \(directoryPath)")
	}
	guard st.st_uid == Darwin.getuid() else {
		throw LocalIPCError.invalidDirectoryPermissions("Socket directory is not owned by current user")
	}
	guard (st.st_mode & 0o077) == 0 else {
		throw LocalIPCError.invalidDirectoryPermissions("Socket directory permissions must be 0700 (no group/other access)")
	}
}

/// Authenticated Unix domain socket RPC server for local communication between the SwiftUI menu-bar
/// app, the native helper, and the TypeScript Outpost engine.
///
/// Security invariants:
/// - Socket lives inside a verified `0700` directory owned by the current user.
/// - Socket file itself is `0600`.
/// - Every accepted connection is checked with `getpeereid` (`euid == getuid()`) before reading any bytes.
/// - Message sizes are strictly bounded (`maxMessageBytes`).
/// - Priority control methods (`stop_task`, `pause`, `resume`, `revoke`, `disconnect`) dispatch on a dedicated high-priority queue.
public final class LocalIPCServer: @unchecked Sendable {
	public typealias Handler = @Sendable (IPCRequest, IPCPeer) -> IPCResponse

	public static let defaultMaxMessageBytes = 4 * 1024 * 1024
	private static let priorityMethods: Set<String> = ["stop_task", "pause", "resume", "revoke", "disconnect"]

	public let socketPath: String
	public let maxMessageBytes: Int
	private let allowedUID: uid_t
	private let handler: Handler
	private let acceptQueue = DispatchQueue(label: "dev.pim.outpost.ipc.accept", qos: .userInitiated)
	private let controlQueue = DispatchQueue(label: "dev.pim.outpost.ipc.control", qos: .userInteractive)
	private let workerQueue = DispatchQueue(label: "dev.pim.outpost.ipc.worker", qos: .userInitiated, attributes: .concurrent)

	private let stateLock = NSLock()
	private var listenFD: Int32 = -1
	private var running = false

	public init(
		socketPath: String,
		maxMessageBytes: Int = LocalIPCServer.defaultMaxMessageBytes,
		allowedUID: uid_t = Darwin.getuid(),
		handler: @escaping Handler
	) {
		self.socketPath = socketPath
		self.maxMessageBytes = maxMessageBytes
		self.allowedUID = allowedUID
		self.handler = handler
	}

	deinit {
		stop()
	}

	public func start() throws {
		let parentDir = (socketPath as NSString).deletingLastPathComponent
		try verifySecureSocketDirectory(parentDir)

		var addr = sockaddr_un()
		addr.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
		addr.sun_family = sa_family_t(AF_UNIX)
		let maxSunPath = MemoryLayout.size(ofValue: addr.sun_path)
		let utf8Path = Array(socketPath.utf8CString)
		guard utf8Path.count <= maxSunPath else {
			throw LocalIPCError.pathTooLong(socketPath)
		}

		// Remove stale socket file if present.
		_ = Darwin.unlink(socketPath)

		let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
		guard fd >= 0 else { throw LocalIPCError.socketFailed(errno) }
		_ = Darwin.fcntl(fd, F_SETFD, FD_CLOEXEC)
		setNoSigPipe(fd)
		ignoreSIGPIPE()

		withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
			ptr.withMemoryRebound(to: CChar.self, capacity: maxSunPath) { dest in
				for i in 0..<utf8Path.count {
					dest[i] = utf8Path[i]
				}
			}
		}

		let addrLen = socklen_t(MemoryLayout<sockaddr_un>.size)
		let bindResult = withUnsafePointer(to: &addr) { ptr in
			ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
				Darwin.bind(fd, sockPtr, addrLen)
			}
		}
		guard bindResult == 0 else {
			let err = errno
			Darwin.close(fd)
			throw LocalIPCError.bindFailed(err)
		}

		_ = Darwin.chmod(socketPath, 0o600)

		guard Darwin.listen(fd, 32) == 0 else {
			let err = errno
			Darwin.close(fd)
			_ = Darwin.unlink(socketPath)
			throw LocalIPCError.listenFailed(err)
		}

		stateLock.lock()
		listenFD = fd
		running = true
		stateLock.unlock()

		acceptQueue.async { [weak self] in
			self?.acceptLoop(listenFD: fd)
		}
	}

	public func stop() {
		stateLock.lock()
		let fd = listenFD
		listenFD = -1
		running = false
		stateLock.unlock()

		if fd >= 0 {
			Darwin.shutdown(fd, SHUT_RDWR)
			Darwin.close(fd)
			_ = Darwin.unlink(socketPath)
		}
	}

	private func isRunning() -> Bool {
		stateLock.lock()
		defer { stateLock.unlock() }
		return running
	}

	private func acceptLoop(listenFD: Int32) {
		while isRunning() {
			let clientFD = Darwin.accept(listenFD, nil, nil)
			if clientFD < 0 {
				let err = errno
				if err == EINTR { continue }
				if !isRunning() { break }
				continue
			}
			_ = Darwin.fcntl(clientFD, F_SETFD, FD_CLOEXEC)
			setNoSigPipe(clientFD)

			var euid: uid_t = 0
			var egid: gid_t = 0
			var pid: pid_t = -1
			guard pim_peer_credentials(clientFD, &euid, &egid, &pid) == 0, euid == allowedUID else {
				Darwin.close(clientFD)
				continue
			}

			let peer = IPCPeer(uid: euid, gid: egid, pid: pid)
			workerQueue.async { [weak self] in
				self?.handleClient(fd: clientFD, peer: peer)
			}
		}
	}

	private func handleClient(fd: Int32, peer: IPCPeer) {
		let inflight = DispatchGroup()
		defer {
			inflight.wait()
			Darwin.close(fd)
		}
		let writeLock = NSLock()
		var buffer = Data()
		var chunk = [UInt8](repeating: 0, count: 16_384)
		let encoder = JSONEncoder()
		encoder.outputFormatting = [.withoutEscapingSlashes]

		func sendResponse(_ response: IPCResponse) {
			guard var encoded = try? encoder.encode(response) else { return }
			encoded.append(0x0A)
			writeLock.lock()
			defer { writeLock.unlock() }
			_ = writeAllBytes(fd: fd, data: encoded)
		}

		while isRunning() {
			let n = Darwin.read(fd, &chunk, chunk.count)
			if n == 0 { break }
			if n < 0 {
				if errno == EINTR { continue }
				break
			}
			buffer.append(chunk, count: n)
			if buffer.count > maxMessageBytes + 1 {
				sendResponse(IPCResponse(
					id: "",
					ok: false,
					error: IPCErrorBody(code: "EMSGSIZE", message: "IPC message exceeds \(maxMessageBytes) byte limit")
				))
				break
			}

			while let newlineIndex = buffer.firstIndex(of: 0x0A) {
				let line = buffer.subdata(in: 0..<newlineIndex)
				buffer.removeSubrange(0...newlineIndex)
				if line.isEmpty { continue }
				guard line.count <= maxMessageBytes else {
					sendResponse(IPCResponse(
						id: "",
						ok: false,
						error: IPCErrorBody(code: "EMSGSIZE", message: "IPC message exceeds \(maxMessageBytes) byte limit")
					))
					return
				}

				guard let request = try? JSONDecoder().decode(IPCRequest.self, from: line) else {
					sendResponse(IPCResponse(
						id: "",
						ok: false,
						error: IPCErrorBody(code: "EINVAL", message: "Malformed IPC JSON request")
					))
					continue
				}

				let targetQueue = Self.priorityMethods.contains(request.method) ? controlQueue : workerQueue
				let handler = self.handler
				inflight.enter()
				targetQueue.async {
					defer { inflight.leave() }
					let response = handler(request, peer)
					sendResponse(response)
				}
			}
		}
	}
}

/// Authenticated client for the local Unix domain socket IPC server.
public final class LocalIPCClient: @unchecked Sendable {
	public let socketPath: String
	public let maxMessageBytes: Int

	public init(socketPath: String, maxMessageBytes: Int = LocalIPCServer.defaultMaxMessageBytes) {
		self.socketPath = socketPath
		self.maxMessageBytes = maxMessageBytes
	}

	public func call(method: String, params: [String: IPCJSONValue]? = nil) throws -> IPCResponse {
		let parentDir = (socketPath as NSString).deletingLastPathComponent
		try verifySecureSocketDirectory(parentDir)

		var addr = sockaddr_un()
		addr.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
		addr.sun_family = sa_family_t(AF_UNIX)
		let maxSunPath = MemoryLayout.size(ofValue: addr.sun_path)
		let utf8Path = Array(socketPath.utf8CString)
		guard utf8Path.count <= maxSunPath else {
			throw LocalIPCError.pathTooLong(socketPath)
		}

		let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
		guard fd >= 0 else { throw LocalIPCError.socketFailed(errno) }
		_ = Darwin.fcntl(fd, F_SETFD, FD_CLOEXEC)
		setNoSigPipe(fd)
		ignoreSIGPIPE()
		defer { Darwin.close(fd) }

		withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
			ptr.withMemoryRebound(to: CChar.self, capacity: maxSunPath) { dest in
				for i in 0..<utf8Path.count {
					dest[i] = utf8Path[i]
				}
			}
		}

		let addrLen = socklen_t(MemoryLayout<sockaddr_un>.size)
		let connectResult = withUnsafePointer(to: &addr) { ptr in
			ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
				Darwin.connect(fd, sockPtr, addrLen)
			}
		}
		guard connectResult == 0 else {
			throw LocalIPCError.connectFailed(errno)
		}

		// Verify the server itself is owned by our UID.
		var euid: uid_t = 0
		var egid: gid_t = 0
		var pid: pid_t = -1
		guard pim_peer_credentials(fd, &euid, &egid, &pid) == 0, euid == Darwin.getuid() else {
			throw LocalIPCError.unauthorizedPeer(euid)
		}

		let req = IPCRequest(id: UUID().uuidString, method: method, params: params)
		let encoder = JSONEncoder()
		encoder.outputFormatting = [.withoutEscapingSlashes]
		var payload = try encoder.encode(req)
		guard payload.count <= maxMessageBytes else {
			throw LocalIPCError.messageTooLarge(payload.count)
		}
		payload.append(0x0A)
		guard writeAllBytes(fd: fd, data: payload) else {
			throw LocalIPCError.closed
		}

		var responseData = Data()
		var chunk = [UInt8](repeating: 0, count: 16_384)
		while true {
			let n = Darwin.read(fd, &chunk, chunk.count)
			if n == 0 { throw LocalIPCError.closed }
			if n < 0 {
				if errno == EINTR { continue }
				throw LocalIPCError.closed
			}
			responseData.append(chunk, count: n)
			if responseData.count > maxMessageBytes + 1 {
				throw LocalIPCError.messageTooLarge(responseData.count)
			}
			if let newline = responseData.firstIndex(of: 0x0A) {
				let line = responseData.subdata(in: 0..<newline)
				guard let decoded = try? JSONDecoder().decode(IPCResponse.self, from: line) else {
					throw LocalIPCError.invalidFrame
				}
				return decoded
			}
		}
	}
}

private func writeAllBytes(fd: Int32, data: Data) -> Bool {
	data.withUnsafeBytes { rawBuffer in
		guard let base = rawBuffer.baseAddress else { return true }
		var sent = 0
		while sent < rawBuffer.count {
			let n = Darwin.write(fd, base.advanced(by: sent), rawBuffer.count - sent)
			if n > 0 {
				sent += n
			} else if n < 0 {
				if errno == EINTR { continue }
				// With SO_NOSIGPIPE / SIG_IGN, EPIPE is returned instead of raising SIGPIPE.
				if errno == EPIPE { return false }
				return false
			} else {
				// write returned 0; treat as failure to avoid infinite loop
				return false
			}
		}
		return true
	}
}
