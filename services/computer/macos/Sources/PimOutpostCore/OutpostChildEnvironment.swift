import Foundation

/// The environment the Outpost app hands to its engine process.
///
/// A GUI-launched app (Finder, Dock, `open`) inherits LaunchServices' short PATH
/// (`/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`) with no shell startup files ever
/// run, so tools installed for the user — `muse` in `~/.local/bin` is the one that
/// bites — are not found unless the app augments PATH itself, deterministically.
/// Explicit entries keep their order and come first; the standard locations are
/// appended only where missing. No shell is executed and no rc/system configuration
/// is touched: this only edits the dictionary handed to `Process`.
public enum OutpostChildEnvironment {
	/// Variables scrubbed from the engine's environment, because the credential
	/// reaches the engine over a private stdin pipe instead and these names must
	/// never become a second copy sitting in a child's environment block.
	public static let scrubbedKeys = [
		"PIM_COMPUTER_TOKEN",
		"PIM_COMPUTER_TOKEN_FILE",
		"PIM_MACOS_HELPER_BIN",
		"PIM_OUTPOST_IPC_SOCKET",
		"PIM_KEYCHAIN_ACCOUNT",
	]

	/// The directories appended (in this order) to any PATH that lacks them: the
	/// user's own bin first (per-user tool installs), then Homebrew on Apple
	/// Silicon and Intel, then the system locations.
	public static func standardAdditions(homeDirectory: String) -> [String] {
		[
			(homeDirectory as NSString).appendingPathComponent(".local/bin"),
			"/opt/homebrew/bin",
			"/opt/homebrew/sbin",
			"/usr/local/bin",
			"/usr/bin",
			"/bin",
			"/usr/sbin",
			"/sbin",
		]
	}

	/// `existing` PATH entries first, in their given order and without duplicates
	/// (trailing slashes ignored for the duplicate check), then any standard
	/// additions that are missing. Idempotent: augmenting an augmented PATH
	/// returns it unchanged.
	public static func augmentedPath(existing: String?, homeDirectory: String) -> String {
		var seen = Set<String>()
		var entries: [String] = []
		func add(_ raw: String) {
			// Entries are preserved verbatim: no trimming (a leading space can be part
			// of a real directory name). Only trailing slashes are normalised, and
			// only for the duplicate comparison — never leading ones, so a relative
			// `foo/bin` and an absolute `/foo/bin` stay distinct entries.
			guard !raw.isEmpty else { return }
			var key = raw
			while key.count > 1 && key.hasSuffix("/") { key.removeLast() }
			guard seen.insert(key).inserted else { return }
			entries.append(raw)
		}
		if let existing {
			for part in existing.split(separator: ":", omittingEmptySubsequences: false) {
				add(String(part))
			}
		}
		for dir in standardAdditions(homeDirectory: homeDirectory) {
			add(dir)
		}
		return entries.joined(separator: ":")
	}

	/// The engine child's full environment: the app's own environment minus the
	/// scrubbed keys, with PATH augmented as above. This is the one construction
	/// the app's normal startup path uses for the engine process.
	public static func childEnvironment(
		from environment: [String: String],
		homeDirectory: String = NSHomeDirectory()
	) -> [String: String] {
		var env = environment
		for key in scrubbedKeys {
			env.removeValue(forKey: key)
		}
		env["PATH"] = augmentedPath(existing: environment["PATH"], homeDirectory: homeDirectory)
		return env
	}
}
