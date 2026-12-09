import Foundation
import PimOutpostCore

@main
struct PimOutpostHelperCLI {
	static func main() {
		let args = Array(CommandLine.arguments.dropFirst())
		if args.first == "--version" {
			print("pim-outpost-helper \(PimOutpostInfo.version)")
			return
		}
		print("pim-outpost-helper \(PimOutpostInfo.version) (\(PimOutpostInfo.platform))")
	}
}
