//! This computer as an Outpost: one card that says whether agents can use it and why, and holds every control a person
//! needs (enable, connect, pause, stop, unpair), what the operating system has allowed, what each capability is doing,
//! what is running, what was done, and a live log.

use pim_outpost::Pane;
use pim_outpost::control::Status;
use pim_outpost::journal::ReceiptState;
use pim_outpost::outpost::{LinkState, Snapshot};
use rune::{El, ScrollSpec, col, el, row, spacer, text, text_input};

use crate::outpost::{Busy, OutpostAction, Tone};
use crate::state::Pim;
use crate::theme::Tokens;
use crate::widgets::*;

pub fn tone_color(tone: Tone, t: &Tokens) -> rune::Color {
    match tone {
        Tone::Good => t.success,
        Tone::Warn => t.agent(Some("amber")),
        Tone::Bad => t.destructive,
        Tone::Quiet => t.muted_foreground,
    }
}

/// A small status pill: a colored dot and a word.
fn badge(key: String, label: &str, tone: Tone, t: &Tokens) -> El {
    let color = tone_color(tone, t);
    row()
        .key(key)
        .h(22.0)
        .px(9.0)
        .radius(11.0)
        .gap(6.0)
        .center_y()
        .fill(color.alpha(if t.dark { 0.16 } else { 0.14 }))
        .child(dot(6.0, color))
        .child(text(label.to_string()).font(font(12.0, 500.0)).color(color))
}

fn section(title: &str, trailing: Option<El>, rows: Vec<El>, t: &Tokens) -> El {
    let mut head = row().w_full().h(32.0).center_y().child(meta(title, t.muted_foreground)).child(spacer());
    if let Some(trailing) = trailing {
        head = head.child(trailing);
    }
    let mut body = col().w_full().radius(12.0).border(1.0, t.border).child(row().w_full().px(16.0).child(head));
    for r in rows {
        body = body.child(hairline_h(t)).child(r);
    }
    body
}

fn line_row(left: El, right: El) -> El {
    row().w_full().min_h(44.0).px(16.0).py(8.0).gap(12.0).center_y().child(left).child(spacer()).child(right)
}

/// A button that does nothing yet and says so: the same pill, muted, with no press.
fn inactive(key: &str, label: &str, t: &Tokens) -> El {
    row()
        .key(key.to_string())
        .h(32.0)
        .px(14.0)
        .radius(16.0)
        .center()
        .role("button")
        .label(label.to_string())
        .focusable(false)
        .fill(t.muted)
        .child(text(label.to_string()).font(font(META, 500.0)).color(t.muted_foreground))
}

fn status_word(status: Status) -> (&'static str, Tone) {
    match status {
        Status::Enabled => ("On", Tone::Good),
        Status::Supported => ("Ready", Tone::Quiet),
        Status::PermissionBlocked => ("Needs permission", Tone::Warn),
        Status::TemporarilyUnavailable => ("Unavailable now", Tone::Warn),
        Status::Disabled => ("Off", Tone::Quiet),
        Status::Unsupported => ("Not available", Tone::Quiet),
    }
}

fn link_line(snap: &Snapshot) -> String {
    match &snap.link {
        LinkState::NotPaired => "Not paired".into(),
        LinkState::Offline => "Not connected. Agents cannot use this computer.".into(),
        LinkState::Connecting => "Connecting to Pim…".into(),
        LinkState::Online if snap.paused => "Connected, and paused: agents cannot use this computer until you resume.".into(),
        LinkState::Online => "Connected. Agents can use this computer.".into(),
        LinkState::Reconnecting { retry_in, reason } => format!("Lost the connection ({reason}). Trying again in {} s.", retry_in.as_secs().max(1)),
        LinkState::Replaced => "Another computer connected with this one's token, so this one stopped.".into(),
        LinkState::Revoked => "Pim no longer accepts this computer: it was removed. Unpair it and set it up again.".into(),
    }
}

/// The "This computer" part of the Outpost page.
pub fn this_computer(s: &Pim, t: &Tokens) -> El {
    let panel = &s.outpost;
    let mut out = col().w_full().gap(12.0);
    if let Some(error) = &panel.error {
        out = out.child(text(error.clone()).font(font(META, 400.0)).color(t.destructive).wrap());
    }
    let Some(snap) = &panel.snap else {
        return out.child(meta("The Outpost is not running in this window.", t.muted_foreground));
    };
    if let Some(error) = &snap.credential_error {
        out = out.child(text(format!("This computer's credential could not be read: {error}")).font(font(META, 400.0)).color(t.destructive).wrap());
    }
    match &snap.paired {
        None => out.child(enable_card(s, snap, t)),
        Some(_) => {
            out.child(paired_card(s, snap, t)).child(permissions(s, snap, t)).child(capabilities(snap, t)).child(activity(s, snap, t)).child(log(snap, t))
        }
    }
}

fn enable_card(s: &Pim, snap: &Snapshot, t: &Tokens) -> El {
    let busy = s.outpost.busy == Some(Busy::Pairing);
    let name = text_input(&s.outpost.name, font(BODY, 400.0))
        .key("outpost-name")
        .label("Computer name")
        .placeholder("Name this computer", t.muted_foreground)
        .color(t.foreground)
        .grow(1.0)
        .on_edit(|s: &mut Pim| &mut s.outpost.name)
        .on_submit(|s: &mut Pim, _| s.outpost_enable());
    col()
        .key("outpost-setup")
        .w_full()
        .px(16.0)
        .py(16.0)
        .gap(12.0)
        .radius(12.0)
        .border(1.0, t.border)
        .child(text("This computer".to_string()).font(font(BODY, 500.0)).color(t.foreground))
        .child(
            meta(
                &format!(
                    "Let your agents use this {}: run commands, read and write files in {}, and browse. You can pause it or stop what it is doing at any time.",
                    if snap.platform == "macos" { "Mac" } else { "computer" },
                    snap.root.display()
                ),
                t.muted_foreground,
            )
            .wrap(),
        )
        .child(field("Name", name, t))
        .child(
            primary("outpost-enable", if busy { "Setting up…" } else { "Enable This Computer as Outpost" }, t, !busy && s.conn.is_some(), |s| {
                s.outpost_enable()
            })
            .w_full(),
        )
}

fn paired_card(s: &Pim, snap: &Snapshot, t: &Tokens) -> El {
    let paired = snap.paired.as_ref().expect("paired");
    let (label, tone) = s.outpost.badge();
    let connected_like = matches!(snap.link, LinkState::Online | LinkState::Connecting | LinkState::Reconnecting { .. });
    let mut controls = row().w_full().gap(8.0);
    controls = controls.child(if connected_like {
        pill("outpost-reconnect", "Reconnect", t, |s| s.outpost_do(OutpostAction::Reconnect))
    } else {
        pill("outpost-connect", "Connect", t, |s| s.outpost_do(OutpostAction::Connect))
    });
    controls = controls.child(if snap.paused {
        pill("outpost-resume", "Resume", t, |s| s.outpost_do(OutpostAction::Resume))
    } else {
        pill("outpost-pause", "Pause", t, |s| s.outpost_do(OutpostAction::Pause))
    });
    controls = controls.child(if snap.tasks.is_empty() {
        inactive("outpost-stop", "Stop Current Task", t)
    } else {
        pill("outpost-stop", "Stop Current Task", t, |s| s.outpost_do(OutpostAction::Stop))
    });
    let unpair: El = if s.outpost.confirm_unpair {
        row()
            .gap(8.0)
            .center_y()
            .child(meta("Remove this computer from Pim?", t.muted_foreground))
            .child(pill("outpost-unpair-cancel", "Keep", t, |s| s.outpost.confirm_unpair = false))
            .child(pill("outpost-unpair-confirm", if s.outpost.busy == Some(Busy::Unpairing) { "Removing…" } else { "Remove" }, t, |s| s.outpost_unpair()))
    } else {
        pill("outpost-unpair", "Unpair", t, |s| s.outpost.confirm_unpair = true)
    };
    controls = controls.child(spacer()).child(unpair);
    col()
        .key("outpost-this")
        .w_full()
        .px(16.0)
        .py(16.0)
        .gap(12.0)
        .radius(12.0)
        .border(1.0, t.border)
        .child(
            row()
                .w_full()
                .gap(10.0)
                .center_y()
                .child(text(paired.name.clone()).font(font(BODY, 500.0)).color(t.foreground).truncate().shrink())
                .child(tag("This computer", t))
                .child(spacer())
                .child(badge("outpost-status".into(), &label, tone, t)),
        )
        .child(meta(&link_line(snap), t.muted_foreground).wrap())
        .child(meta(&format!("Agents see {} as /workspace · {}", snap.root.display(), paired.server), t.muted_foreground).wrap())
        .child(controls)
}

fn permissions(s: &Pim, snap: &Snapshot, t: &Tokens) -> El {
    if !snap.gated {
        return el().size(0.0, 0.0);
    }
    let _ = s;
    let rows: Vec<El> = Pane::ALL
        .iter()
        .map(|&pane| {
            let granted = snap.permissions.granted(pane);
            let (what, why) = match pane {
                Pane::ScreenRecording => ("Screen Recording", "See the screen and windows"),
                Pane::Accessibility => ("Accessibility", "Read and operate other apps"),
                Pane::Automation => ("Automation", "Ask other apps to do things"),
            };
            let slug = what.to_lowercase().replace(' ', "-");
            line_row(
                row()
                    .gap(10.0)
                    .center_y()
                    .child(badge(
                        format!("outpost-permission-{slug}"),
                        if granted { "Allowed" } else { "Needed" },
                        if granted { Tone::Good } else { Tone::Warn },
                        t,
                    ))
                    .child(col().gap(1.0).child(text(what.to_string()).font(font(BODY, 400.0)).color(t.foreground)).child(meta(why, t.muted_foreground))),
                pill(&format!("outpost-open-{slug}"), "Open System Settings", t, move |s| s.outpost_do(OutpostAction::OpenSettings(pane))),
            )
        })
        .collect();
    section("Permissions", Some(ghost("outpost-permissions-refresh", "Refresh", t, |s| s.outpost_do(OutpostAction::RefreshPermissions))), rows, t)
}

fn capabilities(snap: &Snapshot, t: &Tokens) -> El {
    let rows: Vec<El> = snap
        .capabilities
        .iter()
        .map(|c| {
            let (word, tone) = status_word(c.entry.status);
            let mut text_col = col().gap(1.0).child(text(c.label.to_string()).font(font(BODY, 400.0)).color(t.foreground));
            if let Some(reason) = &c.entry.reason {
                text_col = text_col.child(meta(reason, t.muted_foreground).wrap());
            }
            line_row(text_col, badge(format!("outpost-cap-{}", c.name), word, tone, t)).key(format!("outpost-capability-{}", c.name))
        })
        .collect();
    section("What agents can do here", None, rows, t)
}

fn activity(s: &Pim, snap: &Snapshot, t: &Tokens) -> El {
    let mut rows: Vec<El> = Vec::new();
    for task in &snap.tasks {
        let who = task.agent.as_deref().map(|a| format!("{a} · ")).unwrap_or_default();
        rows.push(
            line_row(
                col()
                    .gap(1.0)
                    .child(text(task.description.clone()).font(font(BODY, 400.0)).color(t.foreground).truncate().shrink())
                    .child(meta(&format!("{who}Running · {}", task.capability.wire()), t.muted_foreground)),
                badge(format!("outpost-task-state-{}", task.id), "Running", Tone::Good, t),
            )
            .key(format!("outpost-task-{}", task.id)),
        );
    }
    for (index, receipt) in snap.receipts.iter().take(8).enumerate() {
        let (word, tone) = match receipt.state {
            ReceiptState::Started => ("Started", Tone::Warn),
            ReceiptState::Completed => ("Done", Tone::Good),
            ReceiptState::Failed => ("Failed", Tone::Bad),
            ReceiptState::Interrupted => ("Stopped", Tone::Warn),
            ReceiptState::Unknown => ("Unknown", Tone::Warn),
        };
        rows.push(
            line_row(
                col()
                    .gap(1.0)
                    .child(text(receipt.summary.clone()).font(font(BODY, 400.0)).color(t.foreground).truncate().shrink())
                    .child(meta(&format!("{} ago", ago(s.now(), receipt.timestamp_ms as i64)), t.muted_foreground)),
                badge(format!("outpost-receipt-state-{index}"), word, tone, t),
            )
            .key(format!("outpost-receipt-{index}")),
        );
    }
    if rows.is_empty() {
        rows.push(line_row(meta("Nothing yet. What agents run here will appear.", t.muted_foreground), el().size(0.0, 0.0)));
    }
    section("Activity", None, rows, t)
}

fn log(snap: &Snapshot, t: &Tokens) -> El {
    let mut lines = col().w_full().gap(2.0).px(16.0).py(10.0);
    if snap.logs.is_empty() {
        lines = lines.child(meta("Nothing logged yet", t.muted_foreground));
    }
    for line in &snap.logs {
        lines = lines.child(meta(&format!("{} {}", clock(line.at_ms), line.text), t.muted_foreground).wrap());
    }
    let viewer = col().key("outpost-log").w_full().h(170.0).min_h(0.0).scroll(ScrollSpec { stick_bottom: true }).child(lines);
    col()
        .w_full()
        .radius(12.0)
        .border(1.0, t.border)
        .child(row().w_full().px(16.0).h(32.0).center_y().child(meta("Log", t.muted_foreground)))
        .child(hairline_h(t))
        .child(viewer)
}

/// `HH:MM:SS` (UTC) of a time in milliseconds.
pub fn clock(ms: u64) -> String {
    let seconds = ms / 1000 % 86_400;
    format!("{:02}:{:02}:{:02}", seconds / 3600, seconds / 60 % 60, seconds % 60)
}

/// The pill at the foot of the nav: this computer's state and how much it is doing, always visible, and a way to its page.
pub fn badge_row(s: &Pim, t: &Tokens, selected: bool) -> El {
    let (label, tone) = s.outpost.badge();
    row()
        .key("outpost-badge")
        .w_full()
        .h(30.0)
        .px(10.0)
        .radius(12.0)
        .gap(8.0)
        .center_y()
        .role("button")
        .label(format!("This computer: {label}"))
        .help("This computer as an Outpost: open its page")
        .focusable(true)
        .fill(if selected { t.sidebar_accent } else { rune::Color::TRANSPARENT })
        .hover_fill(t.sidebar_accent)
        .child(dot(8.0, tone_color(tone, t)))
        .child(text("This computer".to_string()).font(font(META, 400.0)).color(t.muted_foreground))
        .child(spacer())
        .child(text(label).font(font(META, 500.0)).color(t.foreground))
        .on_press(|s: &mut Pim| s.open_nav(crate::state::Nav::Outpost))
}
