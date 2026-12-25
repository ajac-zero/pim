//! The harness vault as the app keeps it: who is connected, what is left of each subscription, and the sign-ins,
//! keys and refreshes under way. The Coding page and the menu bar both read it.

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use pim_client::model::CodingThread;
use pim_client::vault::{HarnessSignIn, VaultSummary, api_key_problem};
use rune::TextEdit;

use crate::hub::loaded;
use crate::state::{Loadable, Phase, Pim, line};

/// How old the vault may be before opening the menu bar asks again.
pub const VAULT_STALE_MS: i64 = 60_000;
/// How often the vault is read again on its own, window or no window.
pub const VAULT_REFRESH_MS: i64 = 300_000;

/// A subscription sign-in under way.
pub struct SignInPanel {
    pub harness: String,
    /// `None` until Pim has answered.
    pub at: Option<HarnessSignIn>,
    pub code: TextEdit,
    pub busy: bool,
    pub error: Option<String>,
    /// Which sign-in this is, so an old one's answers are ignored.
    generation: u64,
    /// Whether the page was already opened for the person.
    opened: bool,
}

/// An API key being typed.
pub struct KeyPanel {
    pub harness: String,
    pub field: TextEdit,
    pub busy: bool,
    pub error: Option<String>,
}

#[derive(Default)]
pub struct VaultUi {
    pub sign_in: Option<SignInPanel>,
    pub key: Option<KeyPanel>,
    /// The harnesses whose quota is being read.
    pub refreshing: HashSet<String>,
    pub errors: HashMap<String, String>,
    /// The harness whose Disconnect was pressed once.
    pub confirm_disconnect: Option<String>,
}

impl Pim {
    pub fn load_vault(&mut self) {
        self.load_vault_then(false);
    }

    /// Reads the vault, and then, when asked, the quota of every connected harness that has one.
    fn load_vault_then(&mut self, refresh_quotas: bool) {
        if self.conn.is_none() || self.handle.is_none() {
            return;
        }
        self.vault_generation += 1;
        let generation = self.vault_generation;
        self.vault.loading = true;
        self.publish_menubar();
        self.run_with(
            |c| c.coding_vault(),
            move |s, summary, _| {
                if s.vault_generation != generation {
                    return;
                }
                s.vault = loaded(summary);
                s.vault_fetched_ms = Some(s.now());
                if refresh_quotas {
                    for harness in s.quota_harnesses() {
                        s.refresh_quota(&harness);
                    }
                }
                s.publish_menubar();
            },
            move |s, e, _| {
                if e.is_unauthorized() {
                    return s.fail(e);
                }
                if s.vault_generation == generation {
                    s.vault.loading = false;
                    s.vault.error = Some(e.message());
                    // A failure waits its turn like a success does, not retried on every tick.
                    s.vault_fetched_ms = Some(s.now());
                    s.publish_menubar();
                }
            },
        );
    }

    fn vault_older_than(&self, age_ms: i64) -> bool {
        self.vault_fetched_ms.is_none_or(|at| self.now() - at >= age_ms)
    }

    /// The background timer: reads the vault again once it is old.
    pub fn vault_tick(&mut self) {
        if self.phase == Phase::Ready && !self.vault.loading && self.vault_older_than(VAULT_REFRESH_MS) {
            self.load_vault();
        }
    }

    /// The menu bar was opened.
    pub fn menubar_opened(&mut self) {
        if self.phase == Phase::Ready && !self.vault.loading && self.vault_older_than(VAULT_STALE_MS) {
            self.load_vault();
        }
        self.publish_menubar();
    }

    /// The connected harnesses whose subscription quota can be read.
    pub fn quota_harnesses(&self) -> Vec<String> {
        self.vault.data.iter().flat_map(|v| &v.harnesses).filter(|h| h.connected && h.has_quota_api()).map(|h| h.harness.clone()).collect()
    }

    /// The Refresh All action: the vault again, then every quota.
    pub fn refresh_all_quotas(&mut self) {
        self.load_vault_then(true);
    }

    pub fn refresh_quota(&mut self, harness: &str) {
        if self.conn.is_none() || !self.vault_ui.refreshing.insert(harness.to_string()) {
            return;
        }
        self.vault_ui.errors.remove(harness);
        self.publish_menubar();
        let (asked, done, failed) = (harness.to_string(), harness.to_string(), harness.to_string());
        self.run_with(
            move |c| c.refresh_coding_quota(&asked),
            move |s, result, _| {
                s.vault_ui.refreshing.remove(&done);
                match result.quota {
                    Some(quota) => {
                        if let Some(status) = s.vault.data.iter_mut().flat_map(|v| &mut v.harnesses).find(|h| h.harness == done) {
                            status.quota = Some(quota);
                        }
                    }
                    // The last reading stays.
                    None => {
                        s.vault_ui.errors.insert(done, "No quota could be read just now.".into());
                    }
                }
                s.publish_menubar();
            },
            move |s, e, _| {
                if e.is_unauthorized() {
                    return s.fail(e);
                }
                s.vault_ui.refreshing.remove(&failed);
                s.vault_ui.errors.insert(failed, e.message());
                s.publish_menubar();
            },
        );
    }

    // ---- signing in with a subscription ----

    pub fn start_sign_in(&mut self, harness: &str) {
        if self.conn.is_none() {
            return;
        }
        self.sign_in_generation += 1;
        let generation = self.sign_in_generation;
        self.vault_ui.key = None;
        self.vault_ui.errors.remove(harness);
        self.vault_ui.sign_in =
            Some(SignInPanel { harness: harness.to_string(), at: None, code: line("").secure(), busy: true, error: None, generation, opened: false });
        let asked = harness.to_string();
        self.run_with(move |c| c.start_harness_login(&asked), move |s, at, _| s.sign_in_moved(generation, at), move |s, e, _| s.sign_in_failed(generation, e));
    }

    fn panel(&mut self, generation: u64) -> Option<&mut SignInPanel> {
        self.vault_ui.sign_in.as_mut().filter(|p| p.generation == generation)
    }

    /// Takes where the sign-in now is: opens its page once, waits while it moves by itself, and ends when connected.
    fn sign_in_moved(&mut self, generation: u64, at: HarnessSignIn) {
        let Some(panel) = self.panel(generation) else { return };
        panel.busy = false;
        panel.error = (at.state == "failed").then(|| at.error.clone().unwrap_or_else(|| "The sign-in failed.".into()));
        let open = at.url.clone().filter(|_| !panel.opened && at.state == "waiting_code");
        panel.opened |= open.is_some();
        let (connected, poll, harness) = (at.state == "connected", at.needs_polling(), panel.harness.clone());
        panel.at = Some(at);
        if let Some(url) = open {
            self.pending_open = Some(url);
        }
        if connected {
            self.vault_ui.sign_in = None;
            self.say("Connected");
            self.load_vault();
            self.load_coding();
        } else if poll {
            self.poll_sign_in(generation, harness);
        }
    }

    fn sign_in_failed(&mut self, generation: u64, e: pim_client::Error) {
        if e.is_unauthorized() {
            return self.fail(e);
        }
        if let Some(panel) = self.panel(generation) {
            panel.busy = false;
            panel.error = Some(e.message());
        }
    }

    fn poll_sign_in(&mut self, generation: u64, harness: String) {
        let wait: Duration = self.sign_in_poll;
        self.run_with(
            move |c| {
                std::thread::sleep(wait);
                c.harness_login(&harness)
            },
            move |s, at, _| s.sign_in_moved(generation, at),
            move |s, e, _| {
                if e.is_unauthorized() {
                    return s.fail(e);
                }
                // One failed look is not the end of the sign-in.
                let Some(panel) = s.panel(generation) else { return };
                panel.error = Some(e.message());
                let harness = panel.harness.clone();
                s.poll_sign_in(generation, harness);
            },
        );
    }

    pub fn send_login_code(&mut self) {
        let Some(panel) = self.vault_ui.sign_in.as_mut().filter(|p| !p.busy) else { return };
        let code = panel.code.text.trim().to_string();
        if code.is_empty() {
            panel.error = Some("Paste the code the sign-in page shows.".into());
            return;
        }
        panel.busy = true;
        panel.error = None;
        let (generation, harness) = (panel.generation, panel.harness.clone());
        self.run_with(
            move |c| c.send_harness_login_code(&harness, &code),
            move |s, at, _| s.sign_in_moved(generation, at),
            move |s, e, _| s.sign_in_failed(generation, e),
        );
    }

    pub fn cancel_sign_in(&mut self) {
        let Some(panel) = self.vault_ui.sign_in.take() else { return };
        self.sign_in_generation += 1;
        self.run_with(move |c| c.cancel_harness_login(&panel.harness), |_, _, _| {}, |_, _, _| {});
    }

    // ---- API keys and disconnecting ----

    pub fn open_key_form(&mut self, harness: &str) {
        self.cancel_sign_in();
        let mut field = line("").secure();
        field.focused = true;
        self.vault_ui.key = Some(KeyPanel { harness: harness.to_string(), field, busy: false, error: None });
    }

    pub fn save_api_key(&mut self) {
        let Some(panel) = self.vault_ui.key.as_mut().filter(|p| !p.busy) else { return };
        let (harness, key) = (panel.harness.clone(), panel.field.text.trim().to_string());
        if let Some(problem) = api_key_problem(&harness, &key) {
            panel.error = Some(problem);
            return;
        }
        panel.busy = true;
        panel.error = None;
        self.run_with(
            move |c| c.save_harness_api_key(&harness, &key),
            |s, _, _| {
                s.vault_ui.key = None;
                s.say("Connected");
                s.load_vault();
                s.load_coding();
            },
            |s, e, _| {
                if e.is_unauthorized() {
                    return s.fail(e);
                }
                if let Some(panel) = s.vault_ui.key.as_mut() {
                    panel.busy = false;
                    panel.error = Some(e.message());
                }
            },
        );
    }

    /// The first press asks, the second disconnects.
    pub fn disconnect_harness(&mut self, harness: &str) {
        if self.vault_ui.confirm_disconnect.as_deref() != Some(harness) {
            self.vault_ui.confirm_disconnect = Some(harness.to_string());
            return;
        }
        self.vault_ui.confirm_disconnect = None;
        let (asked, failed) = (harness.to_string(), harness.to_string());
        self.run_with(
            move |c| c.disconnect_harness(&asked),
            |s, _, _| {
                s.say("Disconnected");
                s.load_vault();
            },
            move |s, e, _| {
                if e.is_unauthorized() {
                    return s.fail(e);
                }
                s.vault_ui.errors.insert(failed, e.message());
            },
        );
    }

    /// Forgets the vault, as signing out does.
    pub fn clear_vault(&mut self) {
        self.vault = Loadable::<VaultSummary>::default();
        self.vault_ui = VaultUi::default();
        self.vault_fetched_ms = None;
        self.vault_generation += 1;
        self.sign_in_generation += 1;
        self.coding_archive = Loadable::<Vec<CodingThread>>::default();
        self.coding_archived = false;
        self.coding_in_flight = false;
        self.coding_again = false;
    }
}
