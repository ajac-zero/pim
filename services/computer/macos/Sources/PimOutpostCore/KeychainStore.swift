import Foundation
import Security

/// Errors returned by secret storage operations. Never embed credential values in error strings.
public enum SecretStoreError: Error, Equatable, Sendable {
	case emptySecret
	case invalidAccount
	case osStatus(OSStatus)
}

/// Abstract secret storage so Keychain calls can be tested deterministically without prompting on CI.
public protocol SecretStore: Sendable {
	func save(account: String, secret: String) throws
	func load(account: String) throws -> String?
	func delete(account: String) throws
}

/// Redacts Pim computer/outpost tokens (`pimc_...`) before text enters logs, UI, or error messages.
public enum SecretRedactor {
	private static let tokenRegex = try? NSRegularExpression(pattern: "pimc_[A-Za-z0-9_.-]+", options: [])

	public static func redact(_ input: String) -> String {
		guard let regex = tokenRegex else { return input }
		let range = NSRange(input.startIndex..<input.endIndex, in: input)
		return regex.stringByReplacingMatches(in: input, options: [], range: range, withTemplate: "pimc_[REDACTED]")
	}
}

/// macOS Keychain-backed credential store for per-device Outpost secrets.
/// Stores items under `kSecClassGenericPassword` with `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`
/// so secrets never leave the device or sit in plain files, argv, or environment variables.
public final class MacOSKeychainStore: SecretStore, @unchecked Sendable {
	public let service: String

	public init(service: String = "dev.pim.outpost") {
		self.service = service
	}

	public func save(account: String, secret: String) throws {
		guard !account.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
			throw SecretStoreError.invalidAccount
		}
		guard !secret.isEmpty else {
			throw SecretStoreError.emptySecret
		}
		let secretData = Data(secret.utf8)

		let baseQuery: [String: Any] = [
			kSecClass as String: kSecClassGenericPassword,
			kSecAttrService as String: service,
			kSecAttrAccount as String: account,
		]
		let updateAttributes: [String: Any] = [
			kSecValueData as String: secretData,
			kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
		]

		let updateStatus = SecItemUpdate(baseQuery as CFDictionary, updateAttributes as CFDictionary)
		if updateStatus == errSecSuccess {
			return
		}
		if updateStatus != errSecItemNotFound {
			throw SecretStoreError.osStatus(updateStatus)
		}

		var addQuery = baseQuery
		addQuery[kSecValueData as String] = secretData
		addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
		let addStatus = SecItemAdd(addQuery as CFDictionary, nil)
		guard addStatus == errSecSuccess else {
			throw SecretStoreError.osStatus(addStatus)
		}
	}

	public func load(account: String) throws -> String? {
		guard !account.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
			throw SecretStoreError.invalidAccount
		}
		let query: [String: Any] = [
			kSecClass as String: kSecClassGenericPassword,
			kSecAttrService as String: service,
			kSecAttrAccount as String: account,
			kSecReturnData as String: true,
			kSecMatchLimit as String: kSecMatchLimitOne,
		]
		var item: CFTypeRef?
		let status = SecItemCopyMatching(query as CFDictionary, &item)
		if status == errSecItemNotFound {
			return nil
		}
		guard status == errSecSuccess else {
			throw SecretStoreError.osStatus(status)
		}
		guard let data = item as? Data, let value = String(data: data, encoding: .utf8) else {
			return nil
		}
		return value
	}

	public func delete(account: String) throws {
		guard !account.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
			throw SecretStoreError.invalidAccount
		}
		let query: [String: Any] = [
			kSecClass as String: kSecClassGenericPassword,
			kSecAttrService as String: service,
			kSecAttrAccount as String: account,
		]
		let status = SecItemDelete(query as CFDictionary)
		if status == errSecSuccess || status == errSecItemNotFound {
			return
		}
		throw SecretStoreError.osStatus(status)
	}
}

/// Thread-safe in-memory secret store for unit tests.
public final class InMemorySecretStore: SecretStore, @unchecked Sendable {
	private let lock = NSLock()
	private var values: [String: String] = [:]

	public init() {}

	public func save(account: String, secret: String) throws {
		guard !account.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
			throw SecretStoreError.invalidAccount
		}
		guard !secret.isEmpty else {
			throw SecretStoreError.emptySecret
		}
		lock.lock()
		values[account] = secret
		lock.unlock()
	}

	public func load(account: String) throws -> String? {
		lock.lock()
		defer { lock.unlock() }
		return values[account]
	}

	public func delete(account: String) throws {
		lock.lock()
		values.removeValue(forKey: account)
		lock.unlock()
	}
}
