import AppKit
import SwiftUI
import PimOutpostCore

@main
struct PimOutpostApp: App {
	var body: some Scene {
		MenuBarExtra("Pim Outpost", systemImage: "desktopcomputer") {
			Text("Pim Outpost \(PimOutpostInfo.version)")
			Divider()
			Button("Quit") {
				NSApplication.shared.terminate(nil)
			}
		}
	}
}
