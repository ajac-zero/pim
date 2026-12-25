//! The macOS menu bar icon: what its popover shows (built here, drawn by `macos_menubar.m`) and what its rows do.

use std::sync::Arc;

use pim_client::vault::{VaultHarnessStatus, harness_name};
use serde::Serialize;

use crate::outpost::Tone;
use crate::state::{Phase, Pim};
use crate::tabs::PageKind;

/// Where a changed snapshot goes: the popover, or a test.
pub type MenuBarSink = Arc<dyn Fn(&str) + Send + Sync>;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub signed_in: bool,
    pub outpost_label: String,
    /// `good`, `warn`, `bad` or `quiet`.
    pub outpost_tone: &'static str,
    pub refreshing: bool,
    pub error: Option<String>,
    pub harnesses: Vec<Harness>,
    pub threads: Vec<Thread>,
    /// Said instead of the harnesses when there are none.
    pub empty: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Harness {
    pub id: String,
    pub name: String,
    pub plan: Option<String>,
    /// Said under the name where there are no bars.
    pub status: Option<String>,
    pub buckets: Vec<Bucket>,
    pub credits: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Bucket {
    pub label: String,
    /// 0 to 100.
    pub percent_left: f64,
    pub resets_at_ms: Option<i64>,
    /// `good`, `warn` or `bad`.
    pub level: &'static str,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Thread {
    pub id: String,
    pub title: String,
    pub detail: String,
}

/// How full a window is said to be: under 10% left is nearly gone, under 30% is low.
pub fn level(percent_left: f64) -> &'static str {
    if percent_left < 10.0 {
        "bad"
    } else if percent_left < 30.0 {
        "warn"
    } else {
        "good"
    }
}

/// How a connected harness is signed in.
pub fn connected_line(status: &VaultHarnessStatus) -> &'static str {
    if status.uses_api_key() { "Connected · API key" } else { "Connected · Subscription" }
}

pub fn credits_line(count: usize) -> Option<String> {
    match count {
        0 => None,
        1 => Some("1 reset credit".into()),
        n => Some(format!("{n} reset credits")),
    }
}

fn harness(status: &VaultHarnessStatus) -> Harness {
    let quota = status.quota.as_ref();
    let buckets: Vec<Bucket> = quota
        .iter()
        .flat_map(|q| &q.buckets)
        .map(|b| Bucket { label: b.title(), percent_left: b.percent_left(), resets_at_ms: b.resets_at_ms(), level: level(b.percent_left()) })
        .collect();
    Harness {
        id: status.harness.clone(),
        name: harness_name(&status.harness).to_string(),
        plan: quota.and_then(|q| q.plan.clone()),
        status: buckets.is_empty().then(|| connected_line(status).to_string()),
        buckets,
        credits: quota.and_then(|q| credits_line(q.reset_credits.len())),
    }
}

impl Pim {
    /// What the menu bar shows now.
    pub fn menubar_snapshot(&self) -> Snapshot {
        let signed_in = self.phase == Phase::Ready;
        let (label, tone) = self.outpost.badge();
        let harnesses: Vec<Harness> = self.vault.data.iter().flat_map(|v| &v.harnesses).filter(|h| signed_in && h.connected).map(harness).collect();
        let threads = self
            .coding
            .data
            .iter()
            .flatten()
            .filter(|t| signed_in && (t.is_working() || t.state == "waiting_input"))
            .map(|t| Thread {
                id: t.id.clone(),
                title: t.title(),
                detail: format!("{} · {}", harness_name(t.harness.as_deref().unwrap_or("pi")), pim_client::pages::state_label(&t.state)),
            })
            .collect();
        let empty = if !signed_in {
            Some("Sign in to Pim to see your subscriptions.".to_string())
        } else if !harnesses.is_empty() {
            None
        } else if self.vault.data.is_some() {
            Some("No coding harness is connected.".to_string())
        } else if self.vault.loading {
            Some("Loading…".to_string())
        } else {
            None
        };
        Snapshot {
            signed_in,
            outpost_label: label.to_string(),
            outpost_tone: match tone {
                Tone::Good => "good",
                Tone::Warn => "warn",
                Tone::Bad => "bad",
                Tone::Quiet => "quiet",
            },
            refreshing: signed_in && (self.vault.loading || !self.vault_ui.refreshing.is_empty()),
            error: self.vault.error.clone().filter(|_| signed_in),
            harnesses,
            threads,
            empty,
        }
    }

    /// Sends the popover its new picture, when it changed.
    pub fn publish_menubar(&mut self) {
        let Some(sink) = self.menubar.clone() else { return };
        let Ok(json) = serde_json::to_string(&self.menubar_snapshot()) else { return };
        if json != self.menubar_last {
            sink(&json);
            self.menubar_last = json;
        }
    }

    /// Opens a coding thread's page from the sidebar or the menu bar.
    pub fn open_coding_thread(&mut self, id: &str) {
        self.open_page(PageKind::Coding);
        self.open_thread(id);
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::{CStr, CString, c_char};
    use std::sync::{Arc, OnceLock};
    use std::time::Duration;

    use rune::AppHandle;

    use crate::state::Pim;
    use crate::tabs::PageKind;

    static HANDLE: OnceLock<AppHandle<Pim>> = OnceLock::new();

    unsafe extern "C" {
        fn pim_macos_menubar_init(on_action: extern "C" fn(*const c_char, *const c_char));
        fn pim_macos_menubar_update(json: *const c_char);
    }

    extern "C" fn on_action(action: *const c_char, argument: *const c_char) {
        let text = |raw: *const c_char| if raw.is_null() { String::new() } else { unsafe { CStr::from_ptr(raw) }.to_string_lossy().into_owned() };
        let (action, argument) = (text(action), text(argument));
        let Some(handle) = HANDLE.get() else { return };
        if matches!(action.as_str(), "open" | "coding" | "thread") {
            handle.open();
        }
        let quit = handle.clone();
        handle.update(move |s, _| match action.as_str() {
            "opened" => s.menubar_opened(),
            "refresh" => s.refresh_all_quotas(),
            "coding" => s.open_page(PageKind::Coding),
            "thread" => s.open_coding_thread(&argument),
            "quit" => {
                // The Outpost says goodbye first, then the app ends.
                s.shutdown_outpost();
                quit.quit();
            }
            _ => {}
        });
    }

    fn push(json: &str) {
        if let Ok(json) = CString::new(json) {
            unsafe { pim_macos_menubar_update(json.as_ptr()) };
        }
    }

    pub fn install(pim: &mut Pim, handle: AppHandle<Pim>) {
        if HANDLE.set(handle.clone()).is_err() {
            return;
        }
        unsafe { pim_macos_menubar_init(on_action) };
        pim.menubar = Some(Arc::new(push));
        pim.publish_menubar();
        std::thread::spawn(move || {
            loop {
                std::thread::sleep(Duration::from_secs(30));
                handle.update_if(|s, _| {
                    s.vault_tick();
                    false
                });
            }
        });
    }
}

/// Puts the icon in the menu bar and keeps it up to date. Only the real app calls this.
pub fn install(pim: &mut Pim, handle: rune::AppHandle<Pim>) {
    #[cfg(target_os = "macos")]
    macos::install(pim, handle);
    #[cfg(not(target_os = "macos"))]
    let _ = (pim, handle);
}
