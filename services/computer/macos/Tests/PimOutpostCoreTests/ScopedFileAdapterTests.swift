import CryptoKit
import Darwin
import Foundation
import XCTest
@testable import PimOutpostCore

final class ScopedFileAdapterTests: XCTestCase {
	private var rootURL: URL!
	private var outsideURL: URL!
	private var rootPath: String!
	private var outsidePath: String!

	override func setUpWithError() throws {
		let fm = FileManager.default
		let base = fm.temporaryDirectory.appendingPathComponent("pim-scoped-tests-\(UUID().uuidString)")
		try fm.createDirectory(at: base, withIntermediateDirectories: true)
		let root = base.appendingPathComponent("root")
		let outside = base.appendingPathComponent("outside")
		try fm.createDirectory(at: root, withIntermediateDirectories: true)
		try fm.createDirectory(at: outside, withIntermediateDirectories: true)
		// Canonicalize paths (on macOS /var -> /private/var) as pim-computer does at startup.
		self.rootURL = root.resolvingSymlinksInPath()
		self.outsideURL = outside.resolvingSymlinksInPath()
		self.rootPath = rootURL.path
		self.outsidePath = outsideURL.path
	}

	override func tearDownWithError() throws {
		if let parent = rootURL?.deletingLastPathComponent() {
			try? FileManager.default.removeItem(at: parent)
		}
	}

	private func sha256(_ text: String) -> String {
		SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
	}

	func testReadListIdentityAndRejectTraversalAndSymlinks() throws {
		let fm = FileManager.default
		let appAssets = rootURL.appendingPathComponent("app/assets")
		try fm.createDirectory(at: appAssets, withIntermediateDirectories: true)
		try Data("<script src=\"assets/main.js\"></script>".utf8).write(to: rootURL.appendingPathComponent("app/index.html"))
		try Data("export default 1;".utf8).write(to: appAssets.appendingPathComponent("main.js"))
		try Data("private".utf8).write(to: rootURL.appendingPathComponent("secret"))

		let adapter = ScopedFileAdapter(baseRoot: rootPath)
		let listed = try adapter.list(root: "/workspace/app", child: "")
		XCTAssertEqual(listed.entries.map(\.name), ["assets", "index.html"])
		XCTAssertEqual(listed.entries.map(\.type), ["directory", "file"])

		let readResult = try adapter.read(root: "/workspace/app", child: "assets/main.js")
		XCTAssertEqual(Data(base64Encoded: readResult.data), Data("export default 1;".utf8))
		XCTAssertEqual(readResult.sha256, sha256("export default 1;"))

		// Traversal attempts must fail with EACCES.
		for bad in ["../secret", "/workspace/secret", "assets/../../secret", "assets\\..\\secret", "assets/./main.js"] {
			XCTAssertThrowsError(try adapter.read(root: "/workspace/app", child: bad)) { error in
				let scoped = error as? ScopedFileError
				XCTAssertEqual(scoped?.code, "EACCES", "Expected EACCES for \(bad)")
			}
		}

		// Identity changes when file changes and pins file revisions.
		let idBefore = try adapter.identity(root: "/workspace/app")
		XCTAssertEqual(idBefore.files["assets/main.js"], readResult.revision)
		try Data("changed".utf8).write(to: appAssets.appendingPathComponent("main.js"))
		let idAfter = try adapter.identity(root: "/workspace/app")
		XCTAssertNotEqual(idBefore.identity, idAfter.identity)

		// Symlink leaf and symlink root must fail closed with EACCES.
		try fm.createSymbolicLink(atPath: rootURL.appendingPathComponent("app/link").path, withDestinationPath: rootURL.appendingPathComponent("secret").path)
		XCTAssertThrowsError(try adapter.read(root: "/workspace/app", child: "link")) { error in
			XCTAssertEqual((error as? ScopedFileError)?.code, "EACCES")
		}
		XCTAssertThrowsError(try adapter.identity(root: "/workspace/app")) { error in
			XCTAssertEqual((error as? ScopedFileError)?.code, "EACCES")
		}
		try fm.createSymbolicLink(atPath: rootURL.appendingPathComponent("linked-app").path, withDestinationPath: rootURL.appendingPathComponent("app").path)
		XCTAssertThrowsError(try adapter.read(root: "/workspace/linked-app", child: "index.html")) { error in
			XCTAssertEqual((error as? ScopedFileError)?.code, "EACCES")
		}
	}

	func testConditionalWriteAndModePreservationAndSizeLimits() throws {
		let fm = FileManager.default
		try fm.createDirectory(at: rootURL.appendingPathComponent("docs"), withIntermediateDirectories: true)
		let adapter = ScopedFileAdapter(baseRoot: rootPath)

		// Create when absent.
		let created = try adapter.write(root: "/workspace/docs", child: "new.md", data: Data("one".utf8), expectedRevision: "absent", mode: 0o640)
		XCTAssertEqual(created.sha256, sha256("one"))

		// Second absent write conflicts and leaves no temp files.
		XCTAssertThrowsError(try adapter.write(root: "/workspace/docs", child: "new.md", data: Data("lost".utf8), expectedRevision: "absent")) { error in
			let scoped = error as? ScopedFileError
			XCTAssertEqual(scoped?.code, "conflict")
			XCTAssertEqual(scoped?.conflict?.code, "exists")
		}
		XCTAssertEqual(try fm.contentsOfDirectory(atPath: rootURL.appendingPathComponent("docs").path), ["new.md"])

		// Invalid expectedRevision rejected.
		XCTAssertThrowsError(try adapter.write(root: "/workspace/docs", child: "new.md", data: Data("x".utf8), expectedRevision: "bad")) { error in
			XCTAssertEqual((error as? ScopedFileError)?.code, "EINVAL")
		}

		// Conditional update preserves mode.
		try fm.setAttributes([.posixPermissions: 0o640], ofItemAtPath: rootURL.appendingPathComponent("docs/new.md").path)
		let updated = try adapter.write(root: "/workspace/docs", child: "new.md", data: Data("two".utf8), expectedRevision: created.revision!)
		XCTAssertEqual(updated.sha256, sha256("two"))
		let attrs = try fm.attributesOfItem(atPath: rootURL.appendingPathComponent("docs/new.md").path)
		let perms = (attrs[.posixPermissions] as? NSNumber)?.uint16Value
		XCTAssertEqual(perms, 0o640)

		// 512 KiB transport limit enforced on read and write.
		let oversized = Data(repeating: 0x41, count: 524_289)
		try oversized.write(to: rootURL.appendingPathComponent("large.bin"))
		XCTAssertThrowsError(try adapter.read(root: "/workspace", child: "large.bin")) { error in
			XCTAssertEqual((error as? ScopedFileError)?.code, "EFBIG")
		}
		XCTAssertThrowsError(try adapter.write(root: "/workspace", child: "big.bin", data: oversized, expectedRevision: "absent")) { error in
			XCTAssertEqual((error as? ScopedFileError)?.code, "EFBIG")
		}
	}

	func testSymlinkSwapDuringAncestorPinningNeverEscapesRoot() throws {
		let fm = FileManager.default
		for op in ["read", "write", "list", "identity", "mkdir"] {
			let caseDir = rootURL.appendingPathComponent("case-\(op)")
			let docsDir = caseDir.appendingPathComponent("docs")
			let outsideCase = outsideURL.appendingPathComponent("case-\(op)")
			try fm.createDirectory(at: docsDir, withIntermediateDirectories: true)
			try fm.createDirectory(at: outsideCase, withIntermediateDirectories: true)
			try Data("inside".utf8).write(to: docsDir.appendingPathComponent("file"))
			try Data("secret".utf8).write(to: outsideCase.appendingPathComponent("file"))

			var swapped = false
			let hooks = ScopedFileHooks(afterDirectoryOpen: { component, _ in
				guard !swapped, component == "docs" else { return }
				swapped = true
				let held = caseDir.appendingPathComponent("held")
				try? fm.moveItem(at: docsDir, to: held)
				try? fm.createSymbolicLink(atPath: docsDir.path, withDestinationPath: outsideCase.path)
			})
			let adapter = ScopedFileAdapter(baseRoot: caseDir.path, hooks: hooks)

			switch op {
			case "read":
				let result = try adapter.read(root: "/workspace/docs", child: "file")
				XCTAssertEqual(Data(base64Encoded: result.data), Data("inside".utf8))
			case "write":
				_ = try adapter.write(root: "/workspace/docs", child: "file", data: Data("updated".utf8), expectedRevision: sha256("inside"))
			case "list":
				let listed = try adapter.list(root: "/workspace/docs", child: "")
				XCTAssertEqual(listed.entries.map(\.name), ["file"])
			case "identity":
				let id = try adapter.identity(root: "/workspace/docs")
				XCTAssertEqual(id.files["file"], sha256("inside"))
			case "mkdir":
				try adapter.mkdir(root: "/workspace/docs", child: "new/sub")
			default:
				break
			}

			XCTAssertTrue(swapped, "Swap hook should have run for \(op)")
			// Outside directory and secret file must be completely untouched.
			XCTAssertEqual(try String(contentsOf: outsideCase.appendingPathComponent("file"), encoding: .utf8), "secret")
			XCTAssertEqual(try fm.contentsOfDirectory(atPath: outsideCase.path), ["file"])
		}
	}

	func testTempLeafSymlinkSwapCannotChmodSecretFile() throws {
		let fm = FileManager.default
		let docsDir = rootURL.appendingPathComponent("docs")
		try fm.createDirectory(at: docsDir, withIntermediateDirectories: true)
		let targetFile = docsDir.appendingPathComponent("file")
		try Data("original".utf8).write(to: targetFile)
		try fm.setAttributes([.posixPermissions: 0o640], ofItemAtPath: targetFile.path)

		let secretFile = rootURL.appendingPathComponent("secret")
		try Data("private".utf8).write(to: secretFile)
		try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: secretFile.path)

		var swapped = false
		let hooks = ScopedFileHooks(afterTempSync: { _, tempName in
			guard !swapped else { return }
			swapped = true
			let tempURL = docsDir.appendingPathComponent(tempName)
			let heldURL = docsDir.appendingPathComponent(tempName + ".held")
			try? fm.moveItem(at: tempURL, to: heldURL)
			try? fm.createSymbolicLink(atPath: tempURL.path, withDestinationPath: secretFile.path)
		})
		let adapter = ScopedFileAdapter(baseRoot: rootPath, hooks: hooks)
		_ = try adapter.write(root: "/workspace/docs", child: "file", data: Data("new".utf8), expectedRevision: sha256("original"))

		XCTAssertTrue(swapped)
		// Secret file mode and contents must remain untouched (fchmod stayed on open tempFD).
		let secretAttrs = try fm.attributesOfItem(atPath: secretFile.path)
		XCTAssertEqual((secretAttrs[.posixPermissions] as? NSNumber)?.uint16Value, 0o600)
		XCTAssertEqual(try String(contentsOf: secretFile, encoding: .utf8), "private")
		// Reading the replaced symlink leaf must fail closed with EACCES.
		XCTAssertThrowsError(try adapter.read(root: "/workspace/docs", child: "file")) { error in
			XCTAssertEqual((error as? ScopedFileError)?.code, "EACCES")
		}
	}

	func testConcurrentCASWritersSerializeWithoutClobbering() throws {
		let fm = FileManager.default
		try fm.createDirectory(at: rootURL.appendingPathComponent("docs"), withIntermediateDirectories: true)
		let lockTable = ScopedWriteLockTable()
		let adapterA = ScopedFileAdapter(baseRoot: rootPath, lockTable: lockTable)
		let adapterB = ScopedFileAdapter(baseRoot: rootPath, lockTable: lockTable)

		let group = DispatchGroup()
		let resultLock = NSLock()
		var successes = 0
		var conflicts = 0

		for (adapter, payload) in [(adapterA, "first"), (adapterB, "second")] {
			group.enter()
			DispatchQueue.global(qos: .userInitiated).async {
				defer { group.leave() }
				do {
					_ = try adapter.write(root: "/workspace/docs", child: "shared.md", data: Data(payload.utf8), expectedRevision: "absent")
					resultLock.lock()
					successes += 1
					resultLock.unlock()
				} catch let error as ScopedFileError where error.code == "conflict" {
					resultLock.lock()
					conflicts += 1
					resultLock.unlock()
				} catch {
					XCTFail("Unexpected error: \(error)")
				}
			}
		}
		group.wait()

		XCTAssertEqual(successes, 1)
		XCTAssertEqual(conflicts, 1)
		let finalText = try String(contentsOf: rootURL.appendingPathComponent("docs/shared.md"), encoding: .utf8)
		XCTAssertTrue(finalText == "first" || finalText == "second")
	}

	func testRealMultithreadedSymlinkSwapRaceNeverLeaksOutsideSecret() throws {
		let fm = FileManager.default
		let safeDir = rootURL.appendingPathComponent("safe")
		try fm.createDirectory(at: safeDir, withIntermediateDirectories: true)
		try Data("safe-content".utf8).write(to: safeDir.appendingPathComponent("data.txt"))
		try Data("OUTSIDE-SECRET".utf8).write(to: outsideURL.appendingPathComponent("data.txt"))

		let raceLink = rootURL.appendingPathComponent("race")
		try fm.createDirectory(at: raceLink, withIntermediateDirectories: true)
		try Data("safe-content".utf8).write(to: raceLink.appendingPathComponent("data.txt"))

		let stopLock = NSLock()
		var stopped = false
		let swapperDone = DispatchGroup()
		swapperDone.enter()
		DispatchQueue.global(qos: .userInteractive).async {
			defer { swapperDone.leave() }
			let backup = self.rootURL.appendingPathComponent("race-dir-backup")
			var isSymlink = false
			while true {
				stopLock.lock()
				let done = stopped
				stopLock.unlock()
				if done { break }
				if !isSymlink {
					if (try? fm.moveItem(at: raceLink, to: backup)) != nil {
						_ = try? fm.createSymbolicLink(atPath: raceLink.path, withDestinationPath: self.outsidePath)
						isSymlink = true
					}
				} else {
					_ = try? fm.removeItem(at: raceLink)
					if (try? fm.moveItem(at: backup, to: raceLink)) != nil {
						isSymlink = false
					}
				}
			}
		}

		let adapter = ScopedFileAdapter(baseRoot: rootPath)
		for _ in 0..<80 {
			do {
				let res = try adapter.read(root: "/workspace/race", child: "data.txt")
				let text = String(data: Data(base64Encoded: res.data) ?? Data(), encoding: .utf8)
				XCTAssertEqual(text, "safe-content", "Must NEVER read outside secret during symlink race")
			} catch let error as ScopedFileError {
				XCTAssertTrue(["EACCES", "ENOENT"].contains(error.code), "Unexpected error code: \(error.code)")
			}
		}

		stopLock.lock()
		stopped = true
		stopLock.unlock()
		swapperDone.wait()
		XCTAssertEqual(try String(contentsOf: outsideURL.appendingPathComponent("data.txt"), encoding: .utf8), "OUTSIDE-SECRET")
	}
}
