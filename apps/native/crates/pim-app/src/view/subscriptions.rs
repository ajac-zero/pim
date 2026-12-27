//! Subscriptions & Harnesses on the Coding page: who is connected, what is left of each plan, and connecting or
//! disconnecting them.

use pim_client::vault::{API_KEY_HARNESSES, HARNESSES, HarnessQuotaDelta, HarnessQuotaSnapshot, LOGIN_HARNESSES, VaultHarnessStatus, harness_name};
use rune::{El, col, el, row, spacer, text, text_input};

use crate::menubar::{connected_line, credits_line, level};
use crate::state::Pim;
use crate::theme::Tokens;
use crate::vault::{KeyPanel, SignInPanel};
use crate::view::pages::note;
use crate::widgets::*;

pub fn subscriptions(s: &Pim, t: &Tokens) -> El {
    let mut header = row().w_full().gap(8.0).center_y().child(meta("Subscriptions & Harnesses", t.muted_foreground)).child(spacer());
    if !s.quota_harnesses().is_empty() {
        let busy = !s.vault_ui.refreshing.is_empty();
        header = header.child(ghost("quota-refresh-all", if busy { "Refreshing…" } else { "Refresh all" }, t, |s| s.refresh_all_quotas()));
    }
    let mut out = col().key("coding-subscriptions").w_full().gap(8.0).child(header).child(note(&s.vault.error, t));
    let Some(vault) = &s.vault.data else {
        return if s.vault.loading { out.child(meta("Loading…", t.muted_foreground)) } else { out };
    };
    for (id, _) in HARNESSES {
        if !vault.supported.is_empty() && !vault.supported.iter().any(|h| h == id) {
            continue;
        }
        out = out.child(card(s, id, vault.status(id), t));
    }
    out
}

fn card(s: &Pim, id: &'static str, status: Option<&VaultHarnessStatus>, t: &Tokens) -> El {
    let connected = status.filter(|h| h.connected);
    let signing = s.vault_ui.sign_in.as_ref().filter(|p| p.harness == id);
    let keying = s.vault_ui.key.as_ref().filter(|p| p.harness == id);
    let mut head = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(dot(8.0, if connected.is_some() { t.success } else { t.muted_foreground.alpha(0.5) }))
        .child(text(harness_name(id).to_string()).font(font(BODY, 500.0)).color(t.foreground))
        .child(meta(connected.map_or("Not connected", connected_line), t.muted_foreground).key(format!("harness-status-{id}")).truncate().shrink())
        .child(spacer());
    // On a phone the buttons take a line of their own before they squeeze the status away.
    if s.mobile {
        head = head.flex_wrap();
    }
    match connected {
        Some(h) => {
            if h.has_quota_api() {
                let busy = s.vault_ui.refreshing.contains(id);
                head = head.child(ghost(&format!("harness-refresh-{id}"), if busy { "Refreshing…" } else { "Refresh" }, t, move |s| s.refresh_quota(id)));
            }
            let sure = s.vault_ui.confirm_disconnect.as_deref() == Some(id);
            head = head.child(ghost(&format!("harness-disconnect-{id}"), if sure { "Really disconnect?" } else { "Disconnect" }, t, move |s| {
                s.disconnect_harness(id)
            }));
        }
        None => {
            if LOGIN_HARNESSES.contains(&id) && signing.is_none() {
                head = head.child(pill(&format!("harness-connect-{id}"), "Connect", t, move |s| s.start_sign_in(id)));
            }
            if API_KEY_HARNESSES.contains(&id) && keying.is_none() {
                head = head.child(pill(&format!("harness-key-{id}"), "API key", t, move |s| s.open_key_form(id)));
            }
        }
    }
    let mut card = col()
        .key(format!("harness-{id}"))
        .w_full()
        .px(14.0)
        .py(10.0)
        .gap(8.0)
        .radius(12.0)
        .continuous_corners()
        .fill(t.surface)
        .border(1.0, t.border)
        .child(head);
    if let Some(h) = connected.filter(|h| h.has_quota_api()) {
        card = match &h.quota {
            Some(quota) => card.child(quota_bars(s, id, quota, t)),
            None => card.child(meta("No quota reading yet", t.muted_foreground)),
        };
    }
    if let Some(error) = s.vault_ui.errors.get(id) {
        card = card.child(text(error.clone()).font(font(META, 400.0)).color(t.destructive).wrap());
    }
    if let Some(panel) = signing {
        card = card.child(sign_in_panel(panel, t));
    }
    if let Some(panel) = keying {
        card = card.child(key_panel(panel, t));
    }
    card
}

/// The plan, a bar per window and the reset credits.
pub fn quota_bars(s: &Pim, key: &str, quota: &HarnessQuotaSnapshot, t: &Tokens) -> El {
    let mut out = col().w_full().gap(8.0);
    if let Some(plan) = &quota.plan {
        out = out.child(meta(&format!("Plan: {plan}"), t.muted_foreground));
    }
    for (n, bucket) in quota.buckets.iter().enumerate() {
        let left = bucket.percent_left();
        let color = match level(left) {
            "bad" => t.destructive,
            "warn" => t.warning,
            _ => t.success,
        };
        let resets = bucket.resets_at_ms().map(|at| format!(" · resets {}", ahead(s.now(), at))).unwrap_or_default();
        let filled = left as f32;
        let mut track = row().w_full().h(6.0).radius(3.0).fill(t.muted);
        if filled > 0.0 {
            track = track.child(el().w(0.0).grow(filled).h(6.0).radius(3.0).fill(color));
        }
        if filled < 100.0 {
            track = track.child(el().w(0.0).grow(100.0 - filled).h(6.0));
        }
        out = out.child(
            col()
                .key(format!("quota-{key}-{n}"))
                .w_full()
                .gap(4.0)
                .label(format!("{}: {left:.0}% left", bucket.title()))
                .child(
                    row()
                        .w_full()
                        .gap(8.0)
                        .center_y()
                        .child(text(bucket.title()).font(font(META, 500.0)).color(t.foreground))
                        .child(spacer())
                        .child(meta(&format!("{left:.0}% left{resets}"), t.muted_foreground)),
                )
                .child(track),
        );
    }
    if let Some(credits) = credits_line(quota.reset_credits.len()) {
        out = out.child(meta(&credits, t.muted_foreground).key(format!("quota-{key}-credits")));
    }
    out
}

/// What the last turn consumed, such as `~3% (5h) · ~1% (Weekly)`.
pub fn delta_line(delta: &HarnessQuotaDelta, quota: Option<&HarnessQuotaSnapshot>) -> Option<String> {
    if delta.buckets.is_empty() {
        return None;
    }
    let used: Vec<String> = delta
        .buckets
        .iter()
        .map(|b| {
            let label = quota.and_then(|q| q.buckets.iter().find(|known| known.id == b.id)).map_or_else(|| b.id.clone(), |known| known.title());
            format!("~{:.0}% ({label})", b.used_percent)
        })
        .collect();
    let shared = if delta.shared_overlap { " · shared with another turn" } else { "" };
    Some(format!("Last turn used {}{shared}", used.join(" · ")))
}

fn entry(key: &str, label: &str, value: &rune::TextEdit, t: &Tokens, edit: fn(&mut Pim) -> &mut rune::TextEdit, submit: fn(&mut Pim)) -> El {
    row().grow(1.0).min_w(0.0).h(32.0).px(10.0).radius(10.0).center_y().border(1.0, t.input).child(
        text_input(value, font(META, 400.0))
            .key(key.to_string())
            .label(label.to_string())
            .placeholder(label.to_string(), t.muted_foreground)
            .color(t.foreground)
            .grow(1.0)
            .on_edit(edit)
            .on_submit(move |s: &mut Pim, _| submit(s)),
    )
}

fn sign_in_panel(panel: &SignInPanel, t: &Tokens) -> El {
    let mut out = col().key("harness-sign-in").w_full().gap(8.0);
    let at = panel.at.as_ref();
    match at {
        None => out = out.child(meta("Starting the sign-in…", t.muted_foreground)),
        Some(at) if at.state == "starting" => out = out.child(meta("Starting the sign-in…", t.muted_foreground)),
        Some(at) if at.state == "completing" => out = out.child(meta("Finishing…", t.muted_foreground)),
        _ => {}
    }
    if let Some(at) = at.filter(|at| at.state == "waiting_code") {
        if let Some(url) = at.url.clone() {
            out = out.child(row().child(pill("harness-sign-in-open", "Open sign-in page", t, move |s| s.pending_open = Some(url.clone()))));
        }
        match &at.user_code {
            Some(code) => {
                let copy = code.clone();
                out = out.child(meta("Enter this code on the page. Pim finishes by itself.", t.muted_foreground).wrap()).child(
                    row()
                        .gap(8.0)
                        .center_y()
                        .child(text(code.clone()).key("harness-user-code").font(font(BODY, 600.0).mono()).color(t.foreground).selectable(true))
                        .child(ghost("harness-copy-code", "Copy", t, move |s| s.pending_copy = Some(copy.clone()))),
                );
            }
            None => {
                out = out.child(meta("Paste the code the page shows.", t.muted_foreground)).child(
                    row()
                        .w_full()
                        .gap(8.0)
                        .center_y()
                        .child(entry(
                            "harness-login-code",
                            "Login code",
                            &panel.code,
                            t,
                            |s| &mut s.vault_ui.sign_in.as_mut().expect("a sign-in is open").code,
                            Pim::send_login_code,
                        ))
                        .child(pill("harness-send-code", if panel.busy { "Sending…" } else { "Submit" }, t, |s| s.send_login_code())),
                );
            }
        }
    }
    if let Some(error) = &panel.error {
        out = out.child(text(error.clone()).key("harness-sign-in-error").font(font(META, 400.0)).color(t.destructive).wrap());
    }
    out.child(row().child(ghost("harness-sign-in-cancel", "Cancel", t, |s| s.cancel_sign_in())))
}

fn key_panel(panel: &KeyPanel, t: &Tokens) -> El {
    let mut out = col().key("harness-key-form").w_full().gap(8.0).child(
        row()
            .w_full()
            .gap(8.0)
            .center_y()
            .child(entry("harness-api-key", "API key", &panel.field, t, |s| &mut s.vault_ui.key.as_mut().expect("a key form is open").field, Pim::save_api_key))
            .child(pill("harness-save-key", if panel.busy { "Saving…" } else { "Save" }, t, |s| s.save_api_key()))
            .child(ghost("harness-key-cancel", "Cancel", t, |s| s.vault_ui.key = None)),
    );
    if let Some(error) = &panel.error {
        out = out.child(text(error.clone()).key("harness-key-error").font(font(META, 400.0)).color(t.destructive).wrap());
    }
    out
}
