import AppKit
import SwiftUI
import PimOutpostCore

@main
struct PimOutpostApp: App {
	@StateObject private var controller = OutpostAppController()

	var body: some Scene {
		MenuBarExtra {
			MenuBarContentView(controller: controller)
		} label: {
			Label("Pim Outpost", systemImage: statusSymbol(controller.status))
		}
		.menuBarExtraStyle(.menu)

		Window("Pair Pim Outpost", id: "onboarding") {
			OnboardingWindowView(controller: controller)
				.frame(minWidth: 460, minHeight: 380)
		}

		Window("Outpost Permissions", id: "permissions") {
			PermissionsWindowView(controller: controller)
				.frame(minWidth: 460, minHeight: 340)
		}

		Window("Outpost Activity", id: "activity") {
			ActivityWindowView(controller: controller)
				.frame(minWidth: 520, minHeight: 360)
		}

		Window("Outpost Settings", id: "settings") {
			SettingsWindowView(controller: controller)
				.frame(minWidth: 500, minHeight: 420)
		}
	}

	private func statusSymbol(_ status: OutpostStatus) -> String {
		switch status {
		case .online: return "desktopcomputer"
		case .paused: return "pause.circle.fill"
		case .permissionBlocked: return "exclamationmark.shield.fill"
		case .locked, .sleeping: return "lock.fill"
		case .connecting: return "arrow.triangle.2.circlepath"
		case .offline, .unpaired: return "desktopcomputer.trianglebadge.exclamationmark"
		}
	}
}

private struct MenuBarContentView: View {
	@ObservedObject var controller: OutpostAppController
	@Environment(\.openWindow) private var openWindow

	var body: some View {
		if let config = controller.config {
			Text("\(config.name) — \(statusLabel(controller.status))")
			Text(config.pimOrigin)
				.font(.caption)
			if let task = controller.activeTask {
				Text("Active: \(task.agentName) — \(task.description)")
			} else {
				Text("Idle")
			}
			Divider()
			Button("Stop current task") {
				controller.stopCurrentTask()
			}
			.disabled(controller.activeTask == nil)

			Button(controller.isPaused ? "Resume all access" : "Pause all access") {
				controller.togglePause()
			}
			Divider()
			Button("Permissions…") {
				controller.refreshPermissions()
				openWindow(id: "permissions")
				NSApp.activate(ignoringOtherApps: true)
			}
			Button("Activity…") {
				openWindow(id: "activity")
				NSApp.activate(ignoringOtherApps: true)
			}
			Button("Settings…") {
				openWindow(id: "settings")
				NSApp.activate(ignoringOtherApps: true)
			}
			Button("Open Pim") {
				controller.openPimInBrowser()
			}
			Divider()
			Button("Disconnect") {
				Task { await controller.disconnect() }
			}
		} else {
			Text("Pim Outpost — Not Paired")
			Divider()
			Button("Pair This Mac…") {
				openWindow(id: "onboarding")
				NSApp.activate(ignoringOtherApps: true)
			}
		}
		Divider()
		Button("Quit") {
			controller.quit()
		}
		.keyboardShortcut("q")
	}

	private func statusLabel(_ status: OutpostStatus) -> String {
		switch status {
		case .online: return "Online"
		case .connecting: return "Connecting"
		case .paused: return "Paused"
		case .permissionBlocked: return "Permission Blocked"
		case .locked: return "Screen Locked"
		case .sleeping: return "Asleep"
		case .offline: return "Offline"
		case .unpaired: return "Not Paired"
		}
	}
}

private struct OnboardingWindowView: View {
	@ObservedObject var controller: OutpostAppController
	@State private var pimOrigin = "https://"
	@State private var computerName = ProcessInfo.processInfo.hostName
	@State private var mode = 0
	@State private var userBearerToken = ""
	@State private var deviceToken = ""
	@State private var outpostId = ""
	@State private var selectedFolders: [String] = []

	var body: some View {
		Form {
			Section("Connect This Mac as a Pim Outpost") {
				TextField("Pim Origin URL", text: $pimOrigin)
				TextField("Outpost Name", text: $computerName)
				Picker("Pairing Method", selection: $mode) {
					Text("Pair via /api/outposts").tag(0)
					Text("Existing pimc_ Token").tag(1)
				}
				.pickerStyle(.segmented)

				if mode == 0 {
					SecureField("Pim Personal API Token", text: $userBearerToken)
					Text("Creates a new Outpost alongside any existing devices and stores its credential in macOS Keychain.")
						.font(.caption)
						.foregroundStyle(.secondary)
				} else {
					TextField("Outpost ID (optional)", text: $outpostId)
					SecureField("Device Token (pimc_…)", text: $deviceToken)
				}
			}

			Section("Granted Folders (User-Selected Only)") {
				if selectedFolders.isEmpty {
					Text("No folders selected yet. Your home directory is never exported automatically.")
						.font(.caption)
						.foregroundStyle(.secondary)
				} else {
					ForEach(selectedFolders, id: \.self) { folder in
						Text(folder)
							.font(.caption.monospaced())
					}
				}
				Button("Choose Folder…") {
					let panel = NSOpenPanel()
					panel.canChooseDirectories = true
					panel.canChooseFiles = false
					if panel.runModal() == .OK, let path = panel.url?.standardizedFileURL.path {
						if !OutpostConfiguration.isDisallowedAutoRoot(path), !selectedFolders.contains(path) {
							selectedFolders.append(path)
						}
					}
				}
			}

			if let error = controller.lastError {
				Text(error).foregroundStyle(.red).font(.caption)
			}

			HStack {
				Spacer()
				Button("Pair Outpost") {
					if mode == 0 {
						Task {
							await controller.pair(
								origin: pimOrigin,
								name: computerName,
								userBearerToken: userBearerToken,
								grantedRoots: selectedFolders
							)
						}
					} else {
						controller.pairWithDeviceToken(
							origin: pimOrigin,
							outpostId: outpostId,
							name: computerName,
							deviceToken: deviceToken,
							grantedRoots: selectedFolders
						)
					}
				}
				.buttonStyle(.borderedProminent)
			}
		}
		.padding()
	}
}

private struct PermissionsWindowView: View {
	@ObservedObject var controller: OutpostAppController

	var body: some View {
		VStack(alignment: .leading, spacing: 14) {
			Text("macOS Permissions")
				.font(.title2.bold())
			Text("Pim Outpost never bypasses system prompts or unlocks your screen. Grant only the permissions you want agents to use.")
				.font(.caption)
				.foregroundStyle(.secondary)

			GroupBox("Screen Recording (Capture & Live View)") {
				HStack {
					Text(controller.permissions.screenRecording ? "Granted" : "Required for desktop read & stream")
						.foregroundStyle(controller.permissions.screenRecording ? .green : .orange)
					Spacer()
					Button("Request") { controller.requestScreenRecordingPermission() }
					Button("Open Settings") { controller.openSystemSettings(PermissionInspector.screenRecordingSettingsURL) }
				}
				.padding(4)
			}

			GroupBox("Accessibility (Window Trees & Input)") {
				HStack {
					Text(controller.permissions.accessibility ? "Granted" : "Required for desktop control")
						.foregroundStyle(controller.permissions.accessibility ? .green : .orange)
					Spacer()
					Button("Request") { controller.requestAccessibilityPermission() }
					Button("Open Settings") { controller.openSystemSettings(PermissionInspector.accessibilitySettingsURL) }
				}
				.padding(4)
			}

			GroupBox("Agent Browser (Agent-Owned Chrome Profile)") {
				HStack {
					if let chrome = controller.permissions.chromePath {
						Text("Found: \(chrome)")
							.font(.caption.monospaced())
					} else {
						Text("Chrome/Chromium not found (Safari is desktop-control only)")
							.foregroundStyle(.secondary)
					}
					Spacer()
				}
				.padding(4)
			}

			HStack {
				Spacer()
				Button("Refresh") { controller.refreshPermissions() }
			}
		}
		.padding()
	}
}

private struct ActivityWindowView: View {
	@ObservedObject var controller: OutpostAppController

	var body: some View {
		VStack(alignment: .leading, spacing: 10) {
			Text("Local Receipt Journal")
				.font(.title2.bold())
			if controller.recentReceipts.isEmpty {
				Text("No operations recorded yet.")
					.foregroundStyle(.secondary)
				Spacer()
			} else {
				List(controller.recentReceipts) { entry in
					VStack(alignment: .leading, spacing: 2) {
						HStack {
							Text(entry.capability)
								.font(.caption.bold())
							Spacer()
							Text(entry.state.rawValue)
								.font(.caption.monospaced())
								.foregroundStyle(entry.state == .completed ? .green : entry.state == .unknown ? .orange : .secondary)
						}
						Text(entry.summary)
							.font(.body)
						if let outcome = entry.outcome {
							Text(outcome)
								.font(.caption)
								.foregroundStyle(.secondary)
						}
					}
				}
			}
		}
		.padding()
	}
}

private struct SettingsWindowView: View {
	@ObservedObject var controller: OutpostAppController

	var body: some View {
		Form {
			if let cfg = controller.config {
				Section("Outpost") {
					LabeledContent("Name", value: cfg.name)
					LabeledContent("Origin", value: cfg.pimOrigin)
					LabeledContent("Device ID", value: cfg.outpostId)
					Toggle("Headless Mode (No Desktop)", isOn: Binding(
						get: { cfg.headless },
						set: { controller.setHeadless($0) }
					))
				}

				Section("Granted Folder Roots") {
					if cfg.grantedRoots.isEmpty {
						Text("No folders granted. Files capability is blocked until you choose a folder.")
							.font(.caption)
							.foregroundStyle(.secondary)
					} else {
						ForEach(cfg.grantedRoots, id: \.self) { folder in
							HStack {
								Text(folder).font(.caption.monospaced())
								Spacer()
								Button("Remove") { controller.removeGrantedFolder(folder) }
							}
						}
					}
					Button("Add Folder…") { controller.addGrantedFolder() }
				}

				Section("Capabilities") {
					ForEach(OutpostCapability.allCases, id: \.self) { cap in
						let entry = controller.capabilities[cap.rawValue]
						Toggle(isOn: Binding(
							get: { cfg.enabledCapabilities.contains(cap) },
							set: { controller.setCapability(cap, enabled: $0) }
						)) {
							HStack {
								Text(cap.rawValue)
								Spacer()
								if let entry {
									Text(entry.status.rawValue)
										.font(.caption.monospaced())
										.foregroundStyle(.secondary)
								}
							}
						}
					}
				}
			} else {
				Text("This Mac is not paired yet.")
			}
		}
		.padding()
	}
}
