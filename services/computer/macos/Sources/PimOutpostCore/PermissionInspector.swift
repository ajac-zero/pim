import ApplicationServices
import CoreGraphics
import Foundation

/// Inspects macOS TCC permissions and local Chrome availability without bypassing system prompts
/// or attempting to unlock the screen.
public enum PermissionInspector {
	public static let screenRecordingSettingsURL = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")!
	public static let accessibilitySettingsURL = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")!
	public static let appManagementSettingsURL = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_AppManagement")!

	public static func hasScreenRecordingAccess() -> Bool {
		CGPreflightScreenCaptureAccess()
	}

	@discardableResult
	public static func requestScreenRecordingAccess() -> Bool {
		CGRequestScreenCaptureAccess()
	}

	public static func hasAccessibilityAccess(prompt: Bool = false) -> Bool {
		let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: prompt] as CFDictionary
		return AXIsProcessTrustedWithOptions(options)
	}

	public static func hasAppManagementAccess() -> Bool {
		if #available(macOS 13.0, *) {
			// App Management has no public preflight API; use Automation permission to Finder as a proxy,
			// which exercises the same TCC domain. Do not prompt here; just check current status.
			let target = NSAppleEventDescriptor(bundleIdentifier: "com.apple.finder")
			let status = AEDeterminePermissionToAutomateTarget(target.aeDesc, typeWildCard, typeWildCard, false)
			// 0 == authorized, -1743 == not authorized, -1744 == not determined
			return status == 0
		}
		return true
	}

	@discardableResult
	public static func requestAppManagementAccess() -> Bool {
		if #available(macOS 13.0, *) {
			let target = NSAppleEventDescriptor(bundleIdentifier: "com.apple.finder")
			_ = AEDeterminePermissionToAutomateTarget(target.aeDesc, typeWildCard, typeWildCard, true)
			return hasAppManagementAccess()
		}
		return true
	}

	/// Locates Google Chrome or Chromium on macOS for the explicitly agent-owned browser profile.
	/// Never exposes a personal debugging port, never copies personal profiles, and never claims
	/// DOM automation for Safari (Safari is desktop-control only).
	public static func findChromeBinary(homeDirectory: String = NSHomeDirectory()) -> String? {
		let fm = FileManager.default
		let candidates = [
			"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
			"\(homeDirectory)/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
			"/Applications/Chromium.app/Contents/MacOS/Chromium",
			"\(homeDirectory)/Applications/Chromium.app/Contents/MacOS/Chromium",
			"/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
		]
		for candidate in candidates where fm.isExecutableFile(atPath: candidate) {
			return candidate
		}
		return nil
	}

	public static func snapshot(homeDirectory: String = NSHomeDirectory()) -> PermissionSnapshot {
		PermissionSnapshot(
			screenRecording: hasScreenRecordingAccess(),
			accessibility: hasAccessibilityAccess(prompt: false),
			appManagement: hasAppManagementAccess(),
			chromePath: findChromeBinary(homeDirectory: homeDirectory)
		)
	}
}
