import XCTest
@testable import PimOutpostCore

final class PimOutpostCoreSmokeTests: XCTestCase {
	func testVersionMetadata() {
		XCTAssertEqual(PimOutpostInfo.platform, "darwin")
		XCTAssertFalse(PimOutpostInfo.version.isEmpty)
	}
}
