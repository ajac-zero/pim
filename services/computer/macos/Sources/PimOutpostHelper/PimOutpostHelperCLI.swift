import Foundation
import PimOutpostCore

private struct FileOpRequest: Decodable {
	let op: String
	let baseRoot: String
	let root: String
	let path: String?
	let data: String?
	let text: String?
	let expectedRevision: String?
	let mode: UInt16?
	let limit: Int?
}

private struct FileOpErrorEnvelope: Encodable {
	let ok: Bool = false
	let error: ScopedFileError
}

private struct FileOpSuccessEnvelope<T: Encodable>: Encodable {
	let ok: Bool = true
	let result: T
}

private struct NullSuccessEnvelope: Encodable {
	let ok: Bool = true
}

@main
struct PimOutpostHelperCLI {
	static func main() {
		let args = Array(CommandLine.arguments.dropFirst())
		guard let command = args.first else {
			print("pim-outpost-helper \(PimOutpostInfo.version) (\(PimOutpostInfo.platform))")
			return
		}
		switch command {
		case "--version":
			print("pim-outpost-helper \(PimOutpostInfo.version)")
		case "file-op":
			runFileOp()
		case "permissions":
			writeJSON(PermissionInspector.snapshot())
		default:
			fputs("Unknown command: \(command)\n", stderr)
			exit(2)
		}
	}

	private static func writeJSON<T: Encodable>(_ value: T) {
		let encoder = JSONEncoder()
		encoder.outputFormatting = [.withoutEscapingSlashes]
		if let data = try? encoder.encode(value) {
			FileHandle.standardOutput.write(data)
			FileHandle.standardOutput.write(Data("\n".utf8))
		}
	}

	private static func runFileOp() {
		let input = FileHandle.standardInput.readDataToEndOfFile()
		let request: FileOpRequest
		do {
			request = try JSONDecoder().decode(FileOpRequest.self, from: input)
		} catch {
			writeJSON(FileOpErrorEnvelope(error: ScopedFileError(code: "EINVAL", message: "Invalid file-op request JSON: \(error.localizedDescription)")))
			return
		}

		let adapter = ScopedFileAdapter(baseRoot: request.baseRoot)
		do {
			switch request.op {
			case "static_read":
				let result = try adapter.read(
					root: request.root,
					child: request.path ?? "",
					limit: request.limit ?? ScopedFileAdapter.defaultReadLimit
				)
				writeJSON(FileOpSuccessEnvelope(result: result))
			case "static_list":
				let result = try adapter.list(root: request.root, child: request.path ?? "")
				writeJSON(FileOpSuccessEnvelope(result: result))
			case "static_identity":
				let result = try adapter.identity(root: request.root)
				writeJSON(FileOpSuccessEnvelope(result: result))
			case "static_mkdir":
				try adapter.mkdir(root: request.root, child: request.path ?? "")
				writeJSON(NullSuccessEnvelope())
			case "static_write":
				let bytes: Data
				if let text = request.text {
					bytes = Data(text.utf8)
				} else if let b64 = request.data, let decoded = Data(base64Encoded: b64) {
					bytes = decoded
				} else {
					throw ScopedFileError(code: "EINVAL", message: "App write requires text or base64 data")
				}
				guard let expected = request.expectedRevision else {
					throw ScopedFileError(code: "EINVAL", message: "A conditional revision is required for app writes")
				}
				let result = try adapter.write(
					root: request.root,
					child: request.path ?? "",
					data: bytes,
					expectedRevision: expected,
					mode: request.mode
				)
				writeJSON(FileOpSuccessEnvelope(result: result))
			default:
				throw ScopedFileError(code: "ENOSYS", message: "Unsupported scoped file operation: \(request.op)")
			}
		} catch let error as ScopedFileError {
			writeJSON(FileOpErrorEnvelope(error: error))
		} catch {
			writeJSON(FileOpErrorEnvelope(error: ScopedFileError(code: "EIO", message: error.localizedDescription)))
		}
	}
}
