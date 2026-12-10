import Darwin
import Foundation

public struct PairedOutpostResponse: Codable, Equatable, Sendable {
	public let id: String
	public let name: String
	public let token: String

	public init(id: String, name: String, token: String) {
		self.id = id
		self.name = name
		self.token = token
	}
}

public struct OutpostSummaryItem: Codable, Equatable, Sendable {
	public let id: String
	public let name: String
	public let online: Bool
}

public enum PairingField: String, Equatable, Hashable, Sendable {
	case origin
	case name
	case token
}

public enum PairingError: Error, LocalizedError, Equatable, Sendable {
	case invalidOrigin
	case invalidName
	case invalidToken
	case alreadyPairedLocally(name: String)
	case duplicateOutpostName(name: String)
	case httpError(Int, String)
	case malformedResponse

	public var highlightedField: PairingField? {
		switch self {
		case .invalidOrigin:
			return .origin
		case .invalidName, .duplicateOutpostName:
			return .name
		case .invalidToken:
			return .token
		case .httpError(let status, _):
			return (status == 401 || status == 403) ? .token : nil
		case .alreadyPairedLocally, .malformedResponse:
			return nil
		}
	}

	public var errorDescription: String? {
		switch self {
		case .invalidOrigin:
			return "Enter a valid Pim origin URL (for example, https://pim.example.com)."
		case .invalidName:
			return "Enter a name for this Outpost."
		case .invalidToken:
			return "Enter a valid Pim token."
		case .alreadyPairedLocally(let name):
			return "This Mac is already paired as \"\(name)\". Disconnect it first to pair again."
		case .duplicateOutpostName(let name):
			return "An Outpost named \"\(name)\" already exists. Choose another name or disconnect it first."
		case .httpError(let status, let message):
			let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
			if status == 401 {
				return trimmed.isEmpty
					? "Authentication failed (HTTP 401). Check your Pim API token."
					: "Authentication failed: \(trimmed)"
			}
			if status == 403 {
				return trimmed.isEmpty
					? "Access denied (HTTP 403). Make sure your token has permission to pair Outposts."
					: "Access denied: \(trimmed)"
			}
			if trimmed.isEmpty {
				return "Server rejected pairing (HTTP \(status))."
			}
			return trimmed
		case .malformedResponse:
			return "The Pim server returned an unexpected response. Check the origin URL and try again."
		}
	}
}

private struct ServerErrorPayload: Decodable {
	let error: String?
	let message: String?
	let error_description: String?
}

/// Pairs, lists, and revokes Outposts against Milestone 1's `/api/outposts` endpoints.
///
/// Pairing ALWAYS uses `POST /api/outposts` so adding a Mac Outpost creates a new device entry
/// alongside any existing PimOS or other devices and never replaces them. Returned `pimc_` tokens
/// are stored immediately in the `SecretStore` (macOS Keychain) and never written to config files.
public final class PairingClient: @unchecked Sendable {
	private let session: URLSession
	private let secretStore: SecretStore

	public init(session: URLSession = .shared, secretStore: SecretStore) {
		self.session = session
		self.secretStore = secretStore
	}

	/// Creates a new paired Outpost via `POST /api/outposts` using a user's Pim API token,
	/// stores the returned `pimc_` device credential in Keychain, and returns non-secret config.
	public func pairNewOutpost(
		origin: String,
		name: String,
		userBearerToken: String,
		grantedRoots: [String] = []
	) async throws -> OutpostConfiguration {
		guard let baseURL = normalizedOriginURL(origin) else {
			throw PairingError.invalidOrigin
		}
		let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
		guard !cleanName.isEmpty else {
			throw PairingError.invalidName
		}
		let trimmedToken = userBearerToken.trimmingCharacters(in: .whitespacesAndNewlines)
		guard !trimmedToken.isEmpty else {
			throw PairingError.invalidToken
		}

		var request = URLRequest(url: baseURL.appendingPathComponent("api/outposts"))
		request.httpMethod = "POST"
		request.setValue("application/json", forHTTPHeaderField: "Content-Type")
		request.setValue("Bearer \(trimmedToken)", forHTTPHeaderField: "Authorization")
		request.setValue(baseURL.absoluteString, forHTTPHeaderField: "Origin")
		request.httpBody = try JSONEncoder().encode(["name": String(cleanName.prefix(80))])

		let (data, response) = try await session.data(for: request)
		guard let http = response as? HTTPURLResponse else {
			throw PairingError.malformedResponse
		}
		guard (200...299).contains(http.statusCode) else {
			throw Self.mapHTTPError(statusCode: http.statusCode, data: data, requestedName: cleanName)
		}
		guard let paired = try? JSONDecoder().decode(PairedOutpostResponse.self, from: data),
			paired.token.hasPrefix("pimc_"),
			!paired.id.isEmpty
		else {
			throw PairingError.malformedResponse
		}

		try secretStore.save(account: paired.id, secret: paired.token)
		return OutpostConfiguration(
			outpostId: paired.id,
			name: paired.name,
			pimOrigin: baseURL.absoluteString,
			grantedRoots: grantedRoots
		)
	}

	/// Saves a pre-issued `pimc_` token (e.g. generated in Pim Settings → Outposts) into Keychain.
	public func pairWithExistingToken(
		origin: String,
		outpostId: String,
		name: String,
		deviceToken: String,
		grantedRoots: [String] = []
	) throws -> OutpostConfiguration {
		guard let baseURL = normalizedOriginURL(origin) else {
			throw PairingError.invalidOrigin
		}
		let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
		guard !cleanName.isEmpty else {
			throw PairingError.invalidName
		}
		let trimmedToken = deviceToken.trimmingCharacters(in: .whitespacesAndNewlines)
		guard trimmedToken.hasPrefix("pimc_"), trimmedToken.count > 10 else {
			throw PairingError.invalidToken
		}
		let resolvedId = outpostId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
			? "local-\(UUID().uuidString.prefix(8))"
			: outpostId.trimmingCharacters(in: .whitespacesAndNewlines)
		try secretStore.save(account: resolvedId, secret: trimmedToken)
		return OutpostConfiguration(
			outpostId: resolvedId,
			name: cleanName,
			pimOrigin: baseURL.absoluteString,
			grantedRoots: grantedRoots
		)
	}

	/// Revokes ONLY `outpostId` on the server via `DELETE /api/outposts/:id` (if a user bearer token is
	/// provided) and removes its local Keychain credential without touching any other paired devices.
	public func unpairOutpost(
		origin: String,
		outpostId: String,
		userBearerToken: String? = nil
	) async throws {
		if let token = userBearerToken, !token.isEmpty, let baseURL = normalizedOriginURL(origin) {
			var request = URLRequest(url: baseURL.appendingPathComponent("api/outposts/\(outpostId)"))
			request.httpMethod = "DELETE"
			request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
			request.setValue(baseURL.absoluteString, forHTTPHeaderField: "Origin")
			let (data, response) = try await session.data(for: request)
			if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) && http.statusCode != 404 {
				throw Self.mapHTTPError(statusCode: http.statusCode, data: data)
			}
		}
		try secretStore.delete(account: outpostId)
	}

	/// Maps a non-2xx HTTP response from `/api/outposts` into a human-readable `PairingError`,
	/// parsing JSON `{ error, message }` payloads and recognizing 409 duplicate-name conflicts.
	public static func mapHTTPError(statusCode: Int, data: Data, requestedName: String = "") -> PairingError {
		let payload = try? JSONDecoder().decode(ServerErrorPayload.self, from: data)
		let code = payload?.error?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
		let rawMessage = (payload?.message ?? payload?.error_description)?.trimmingCharacters(in: .whitespacesAndNewlines)
		let redactedMessage = rawMessage.map { SecretRedactor.redact($0) }

		if statusCode == 409 {
			let lowerMsg = redactedMessage?.lowercased() ?? ""
			let isDuplicateName = code == "conflict"
				|| code == "outpost_name_taken"
				|| lowerMsg.contains("already paired")
				|| lowerMsg.contains("already exists")
				|| lowerMsg.contains("outpost named")
			if isDuplicateName {
				let trimmedRequested = requestedName.trimmingCharacters(in: .whitespacesAndNewlines)
				let resolvedName = !trimmedRequested.isEmpty
					? trimmedRequested
					: (extractQuotedName(from: redactedMessage) ?? "that name")
				return .duplicateOutpostName(name: resolvedName)
			}
		}

		if let redactedMessage, !redactedMessage.isEmpty {
			return .httpError(statusCode, redactedMessage)
		}

		let rawText = SecretRedactor.redact((String(data: data, encoding: .utf8) ?? "").trimmingCharacters(in: .whitespacesAndNewlines))
		if !rawText.isEmpty, !rawText.hasPrefix("<") {
			return .httpError(statusCode, String(rawText.prefix(240)))
		}
		return .httpError(statusCode, "")
	}

	private static func extractQuotedName(from message: String?) -> String? {
		guard let message,
			let start = message.firstIndex(of: "\""),
			let end = message[message.index(after: start)...].firstIndex(of: "\"")
		else {
			return nil
		}
		let inner = String(message[message.index(after: start)..<end]).trimmingCharacters(in: .whitespacesAndNewlines)
		return inner.isEmpty ? nil : inner
	}

	private func normalizedOriginURL(_ raw: String) -> URL? {
		let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
		guard let comps = URLComponents(string: trimmed),
			let scheme = comps.scheme?.lowercased(),
			(scheme == "https" || scheme == "http"),
			let host = comps.host, !host.isEmpty
		else {
			return nil
		}
		var normalized = URLComponents()
		normalized.scheme = scheme
		normalized.host = host
		normalized.port = comps.port
		return normalized.url
	}
}

/// Persists non-secret `OutpostConfiguration` JSON with `0600` file permissions in a `0700` directory.
public final class OutpostConfigStore: @unchecked Sendable {
	public let filePath: String

	public init(filePath: String) {
		self.filePath = filePath
	}

	public func load() throws -> OutpostConfiguration? {
		guard FileManager.default.fileExists(atPath: filePath) else { return nil }
		let data = try Data(contentsOf: URL(fileURLWithPath: filePath))
		return try JSONDecoder().decode(OutpostConfiguration.self, from: data)
	}

	public func save(_ config: OutpostConfiguration) throws {
		let dir = (filePath as NSString).deletingLastPathComponent
		try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
		_ = Darwin.chmod(dir, 0o700)

		let encoder = JSONEncoder()
		encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
		let data = try encoder.encode(config)
		let tmpPath = "\(filePath).tmp-\(UUID().uuidString)"
		try data.write(to: URL(fileURLWithPath: tmpPath), options: .atomic)
		_ = Darwin.chmod(tmpPath, 0o600)
		if Darwin.rename(tmpPath, filePath) != 0 {
			_ = Darwin.unlink(tmpPath)
			throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
		}
		_ = Darwin.chmod(filePath, 0o600)
	}

	public func delete() throws {
		if FileManager.default.fileExists(atPath: filePath) {
			try FileManager.default.removeItem(atPath: filePath)
		}
	}
}
