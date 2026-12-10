// swift-tools-version: 5.9
import PackageDescription

let package = Package(
	name: "PimOutpost",
	platforms: [
		.macOS(.v13),
	],
	products: [
		.library(name: "PimOutpostCore", targets: ["PimOutpostCore"]),
		.executable(name: "pim-outpost-helper", targets: ["PimOutpostHelper"]),
		.executable(name: "PimOutpostApp", targets: ["PimOutpostApp"]),
	],
	targets: [
		.target(
			name: "CPosixAt",
			path: "Sources/CPosixAt",
			publicHeadersPath: "include"
		),
		.target(
			name: "PimOutpostCore",
			dependencies: ["CPosixAt"],
			path: "Sources/PimOutpostCore"
		),
		.executableTarget(
			name: "PimOutpostHelper",
			dependencies: ["PimOutpostCore"],
			path: "Sources/PimOutpostHelper"
		),
		.executableTarget(
			name: "PimOutpostApp",
			dependencies: ["PimOutpostCore"],
			path: "Sources/PimOutpostApp"
		),
		.testTarget(
			name: "PimOutpostCoreTests",
			dependencies: ["PimOutpostCore", "CPosixAt"],
			path: "Tests/PimOutpostCoreTests"
		),
	]
)
