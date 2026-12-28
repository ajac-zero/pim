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

private struct MenuBarContentView: View {
	@ObservedObject var controller: OutpostAppController
	@Environment(\.openWindow) private var openWindow

	var body: some View {
		if let config = controller.config {
			Text("\(config.name) — \(statusLabel(controller.status))")
			Text(config.pimOrigin)
				.font(.caption)
			if controller.activeTasks.count > 1, let latest = controller.activeTasks.last {
				Text("Running (\(controller.activeTasks.count)): \(latest.description)")
			} else if let task = controller.activeTask {
				Text("Running: \(task.description)")
			} else {
				Text("Idle")
			}
			Divider()
			Button("Stop current task") {
				controller.stopCurrentTask()
			}
			.disabled(controller.activeTasks.isEmpty)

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
}

private struct OnboardingWindowView: View {
	@ObservedObject var controller: OutpostAppController
	@Environment(\.dismiss) private var dismiss
	@FocusState private var focusedField: PairingField?
	@State private var pimOrigin = "https://"
	@State private var computerName = ProcessInfo.processInfo.hostName
	@State private var mode = 0
	@State private var userBearerToken = ""
	@State private var deviceToken = ""
	@State private var outpostId = ""
	@State private var selectedFolders: [String] = []

	var body: some View {
		if let cfg = controller.config {
			VStack(alignment: .leading, spacing: 12) {
				Label("This Mac is Paired", systemImage: "checkmark.circle.fill")
					.font(.title2.bold())
					.foregroundStyle(.green)
				Form {
					Section("Connected Outpost") {
						LabeledContent("Name", value: cfg.name)
						LabeledContent("Origin", value: cfg.pimOrigin)
						LabeledContent("Device ID", value: cfg.outpostId)
						LabeledContent("Status", value: statusLabel(controller.status))
					}
				}
				HStack {
					Spacer()
					Button("Done") {
						dismiss()
					}
					.buttonStyle(.borderedProminent)
				}
			}
			.padding()
		} else {
			Form {
				Section("Connect This Mac as a Pim Outpost") {
					TextField("Pim Origin URL", text: $pimOrigin)
						.focused($focusedField, equals: .origin)
						.overlay(
							RoundedRectangle(cornerRadius: 5)
								.stroke(controller.errorField == .origin ? Color.red : Color.clear, lineWidth: 1.5)
						)
						.onChange(of: pimOrigin) { _ in
							if controller.errorField == .origin { controller.clearError() }
						}

					TextField("Outpost Name", text: $computerName)
						.focused($focusedField, equals: .name)
						.overlay(
							RoundedRectangle(cornerRadius: 5)
								.stroke(controller.errorField == .name ? Color.red : Color.clear, lineWidth: 1.5)
						)
						.onChange(of: computerName) { _ in
							if controller.errorField == .name { controller.clearError() }
						}

					Picker("Pairing Method", selection: $mode) {
						Text("Pair via /api/outposts").tag(0)
						Text("Existing pimc_ Token").tag(1)
					}
					.pickerStyle(.segmented)

					if mode == 0 {
						SecureField("Pim Personal API Token", text: $userBearerToken)
							.focused($focusedField, equals: .token)
							.overlay(
								RoundedRectangle(cornerRadius: 5)
									.stroke(controller.errorField == .token ? Color.red : Color.clear, lineWidth: 1.5)
							)
							.onChange(of: userBearerToken) { _ in
								if controller.errorField == .token { controller.clearError() }
							}
						Text("Creates a new Outpost alongside any existing devices and stores its credential in macOS Keychain.")
							.font(.caption)
							.foregroundStyle(.secondary)
					} else {
						TextField("Outpost ID (optional)", text: $outpostId)
						SecureField("Device Token (pimc_…)", text: $deviceToken)
							.focused($focusedField, equals: .token)
							.overlay(
								RoundedRectangle(cornerRadius: 5)
									.stroke(controller.errorField == .token ? Color.red : Color.clear, lineWidth: 1.5)
							)
							.onChange(of: deviceToken) { _ in
								if controller.errorField == .token { controller.clearError() }
							}
					}
				}
				.disabled(controller.isPairing)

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
				.disabled(controller.isPairing)

				Section("Permissions") {
					HStack {
						Text("Screen Recording: \(controller.permissions.screenRecording ? "Granted" : "Not Granted")")
							.font(.caption)
							.foregroundStyle(controller.permissions.screenRecording ? .green : .orange)
						Spacer()
						Button("Request") { controller.requestScreenRecordingPermission() }
							.controlSize(.small)
						Button("Open Settings") { controller.openSystemSettings(PermissionInspector.screenRecordingSettingsURL) }
							.controlSize(.small)
					}
					HStack {
						Text("Accessibility: \(controller.permissions.accessibility ? "Granted" : "Not Granted")")
							.font(.caption)
							.foregroundStyle(controller.permissions.accessibility ? .green : .orange)
						Spacer()
						Button("Request") { controller.requestAccessibilityPermission() }
							.controlSize(.small)
						Button("Open Settings") { controller.openSystemSettings(PermissionInspector.accessibilitySettingsURL) }
							.controlSize(.small)
					}
					HStack {
						Text("App Management: \(controller.permissions.appManagement ? "Granted" : "Not Granted")")
							.font(.caption)
							.foregroundStyle(controller.permissions.appManagement ? .green : .orange)
						Spacer()
						Button("Request") { controller.requestAppManagementPermission() }
							.controlSize(.small)
						Button("Open Settings") { controller.openSystemSettings(PermissionInspector.appManagementSettingsURL) }
							.controlSize(.small)
					}
					HStack {
						if let chrome = controller.permissions.chromePath {
							Text("Chrome: Found")
								.font(.caption)
								.foregroundStyle(.green)
							Text(chrome).font(.caption2.monospaced()).lineLimit(1).truncationMode(.middle)
						} else {
							Text("Chrome/Chromium not found")
								.font(.caption)
								.foregroundStyle(.secondary)
						}
						Spacer()
					}
					Button("Refresh Permissions") { controller.refreshPermissions() }
						.controlSize(.small)
				}
				.disabled(controller.isPairing)

				if let error = controller.lastError {
					Text(error)
						.foregroundStyle(.red)
						.font(.caption)
						.fixedSize(horizontal: false, vertical: true)
				}

				HStack {
					if controller.isPairing {
						ProgressView()
							.controlSize(.small)
						Text("Pairing…")
							.font(.caption)
							.foregroundStyle(.secondary)
					}
					Spacer()
					Button("Pair Outpost") {
						if mode == 0 {
							Task {
								let paired = await controller.pair(
									origin: pimOrigin,
									name: computerName,
									userBearerToken: userBearerToken,
									grantedRoots: selectedFolders
								)
								if paired {
									dismiss()
								}
							}
						} else {
							let paired = controller.pairWithDeviceToken(
								origin: pimOrigin,
								outpostId: outpostId,
								name: computerName,
								deviceToken: deviceToken,
								grantedRoots: selectedFolders
							)
							if paired {
								dismiss()
							}
						}
					}
					.buttonStyle(.borderedProminent)
					.disabled(controller.isPairing)
				}
			}
			.padding()
			.onAppear {
				controller.clearError()
			}
			.onChange(of: controller.errorField) { field in
				if let field {
					focusedField = field
				}
			}
		}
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

			GroupBox("App Management (Launch & Manage Apps)") {
				HStack {
					Text(controller.permissions.appManagement ? "Granted" : "Required for app management")
						.foregroundStyle(controller.permissions.appManagement ? .green : .orange)
					Spacer()
					Button("Request") { controller.requestAppManagementPermission() }
					Button("Open Settings") { controller.openSystemSettings(PermissionInspector.appManagementSettingsURL) }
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

private func receiptStateColor(_ state: ReceiptState) -> Color {
	switch state {
	case .completed: return .green
	case .unknown: return .orange
	case .failed: return .red
	case .started: return .secondary
	}
}

private struct ActivityWindowView: View {
	@ObservedObject var controller: OutpostAppController

	var body: some View {
		VStack(alignment: .leading, spacing: 10) {
			headerRow
			if let error = controller.lastError {
				Text(error)
					.foregroundStyle(Color.red)
					.font(.caption)
					.fixedSize(horizontal: false, vertical: true)
			}
			if !controller.activeTasks.isEmpty {
				activeTasksSection
			}
			Text("Local Receipt Journal")
				.font(.headline)
			if controller.recentReceipts.isEmpty {
				Text("No operations recorded yet.")
					.foregroundStyle(Color.secondary)
				Spacer()
			} else {
				List(controller.recentReceipts) { entry in
					receiptRow(entry)
				}
			}
		}
		.padding()
	}

	private var headerRow: some View {
		HStack {
			Text("Outpost Activity")
				.font(.title2.bold())
			Spacer()
			if !controller.activeTasks.isEmpty {
				Button("Stop current task") {
					controller.stopCurrentTask()
				}
				.buttonStyle(.borderedProminent)
				.tint(.red)
			}
		}
	}

	private var activeTasksSection: some View {
		GroupBox("Running Tasks (\(controller.activeTasks.count))") {
			VStack(alignment: .leading, spacing: 6) {
				ForEach(controller.activeTasks) { task in
					HStack(alignment: .firstTextBaseline) {
						Text(task.capability)
							.font(.caption.bold())
						Text(task.description)
							.font(.body)
							.lineLimit(1)
						Spacer()
						Text(Date(timeIntervalSince1970: Double(task.startedAtMs) / 1000.0), style: .time)
							.font(.caption.monospaced())
							.foregroundStyle(Color.secondary)
					}
				}
			}
			.padding(4)
		}
	}

	private func receiptRow(_ entry: ReceiptEntry) -> some View {
		VStack(alignment: .leading, spacing: 2) {
			HStack {
				Text(entry.capability)
					.font(.caption.bold())
				Text(Date(timeIntervalSince1970: Double(entry.timestampMs) / 1000.0), style: .time)
					.font(.caption.monospaced())
					.foregroundStyle(Color.secondary)
				Spacer()
				Text(entry.state.rawValue)
					.font(.caption.monospaced())
					.foregroundStyle(receiptStateColor(entry.state))
			}
			Text(entry.summary)
				.font(.body)
			if let outcome = entry.outcome {
				Text(outcome)
					.font(.caption)
					.foregroundStyle(Color.secondary)
			}
		}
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

				Section("Coding Projects Folder") {
					Text(cfg.effectiveCodingProjectsDir())
						.font(.caption.monospaced())
						.textSelection(.enabled)
					Text("New coding threads create per-thread Git worktrees here (default ~/Developer/Pim). Changing this folder applies to new threads only and never moves or deletes existing sessions.")
						.font(.caption)
						.foregroundStyle(.secondary)
					HStack {
						Button("Choose Folder…") { controller.chooseCodingProjectsFolder() }
						if cfg.codingProjectsDir != nil {
							Button("Reset to Default") { controller.resetCodingProjectsFolder() }
						}
					}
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
