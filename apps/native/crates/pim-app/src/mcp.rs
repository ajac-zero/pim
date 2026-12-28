//! MCP servers as the app keeps them: the connections (`Pim::mcp_servers`, which the computers popover also reads),
//! the directory they are connected from, and the page's selection, confirmation and request under way. A sign-in
//! finishes in the browser, so the list is read again while one waits and when the window comes back.

use std::time::Duration;

use pim_client::mcp::{ConnectedMcp, DirectoryApp, McpState, McpToolInfo, redact};
use rune::{TextEdit, Tx};

use crate::hub::loaded;
use crate::state::{Loadable, Pim, line};
use crate::tabs::PageKind;
use crate::ui_host::safe_https_url;

/// How often the list is read while a sign-in waits, in seconds.
const SIGN_IN_POLL: f64 = 3.0;

/// What the page shows. On a narrow screen `List` is the list itself; on a wide one, beside the list, its first
/// server or, with none, the servers to add.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub enum McpView {
    #[default]
    List,
    /// One connection, by its id.
    Server(String),
    Add,
}

/// What was asked and waits to be confirmed, for one connection's id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum McpConfirm {
    Disconnect(String),
    /// Connecting again, which replaces the connection.
    Reconnect(String),
}

pub struct McpPage {
    pub view: McpView,
    pub directory: Loadable<Vec<DirectoryApp>>,
    /// What each connection's tools do.
    pub tools: Loadable<Vec<McpToolInfo>>,
    /// The agent and tools `tools` was asked for, so a change asks again.
    described: String,
    pub search: TextEdit,
    pub confirm: Option<McpConfirm>,
    /// The connection's id or directory `ref` being connected or disconnected.
    pub busy: Option<String>,
    /// Why the last connect or disconnect failed.
    pub error: Option<String>,
    poll_at: Option<f64>,
    /// Numbers the reads of the list, so that an older answer cannot bring back what a newer one dropped.
    generation: u64,
}

impl Default for McpPage {
    fn default() -> Self {
        McpPage {
            view: McpView::List,
            directory: Loadable::default(),
            tools: Loadable::default(),
            described: String::new(),
            search: line(""),
            confirm: None,
            busy: None,
            error: None,
            poll_at: None,
            generation: 0,
        }
    }
}

impl McpPage {
    /// Forgets the account's connections; reads still out are ignored.
    pub fn reset(&mut self) {
        *self = McpPage { generation: self.generation + 1, ..McpPage::default() };
    }
}

impl Pim {
    /// The connections that are MCP servers: Pim's own connectors have no server address.
    pub fn remote_mcp_servers(&self) -> impl Iterator<Item = &ConnectedMcp> {
        self.mcp_servers.data.iter().flatten().filter(|s| s.is_mcp())
    }

    /// Opening the page, or Refresh.
    pub fn load_mcp(&mut self) {
        self.mcp_page.described.clear();
        self.load_mcp_servers();
        self.load_into(|s| &mut s.mcp_page.directory, |c| c.app_directory());
        self.refresh_agents_and_models();
    }

    pub fn load_mcp_servers(&mut self) {
        self.mcp_page.generation += 1;
        let generation = self.mcp_page.generation;
        self.mcp_servers.loading = true;
        self.run_with(
            |c| c.mcp_servers(),
            move |s, servers, _| {
                if s.mcp_page.generation == generation {
                    s.mcp_servers = loaded(servers);
                    s.drop_missing_mcp_server();
                }
            },
            move |s, e, _| {
                if e.is_unauthorized() {
                    s.fail(e);
                } else if s.mcp_page.generation == generation {
                    s.mcp_servers.loading = false;
                    s.mcp_servers.error = Some(redact(&e.message()));
                }
            },
        );
    }

    /// A server disconnected, here or elsewhere, leaves its page and its question.
    fn drop_missing_mcp_server(&mut self) {
        // A reconnect removes the old connection before it makes the new one: a read in between is not the last word.
        if self.mcp_page.busy.is_some() {
            return;
        }
        let ids: Vec<String> = self.remote_mcp_servers().map(|s| s.id.clone()).collect();
        if matches!(&self.mcp_page.view, McpView::Server(id) if !ids.contains(id)) {
            self.mcp_page.view = McpView::List;
        }
        if matches!(&self.mcp_page.confirm, Some(McpConfirm::Disconnect(id) | McpConfirm::Reconnect(id)) if !ids.contains(id)) {
            self.mcp_page.confirm = None;
        }
    }

    pub fn show_mcp(&mut self, view: McpView) {
        self.mcp_page.view = view;
        self.mcp_page.confirm = None;
        self.mcp_page.error = None;
    }

    /// Escape, or Android's Back: closes the question, then goes back to the list. `false` when there is neither.
    pub fn mcp_back(&mut self) -> bool {
        if self.active_page() != Some(PageKind::Mcp) {
            return false;
        }
        if self.mcp_page.confirm.take().is_some() {
            return true;
        }
        if self.mcp_page.view == McpView::List {
            return false;
        }
        self.show_mcp(McpView::List);
        true
    }

    pub fn ask_mcp(&mut self, confirm: McpConfirm) {
        if self.mcp_page.busy.is_none() {
            self.mcp_page.error = None;
            self.mcp_page.confirm = Some(confirm);
        }
    }

    /// Does what was confirmed.
    pub fn confirm_mcp(&mut self) {
        match self.mcp_page.confirm.take() {
            Some(McpConfirm::Disconnect(id)) => self.disconnect_mcp(&id),
            Some(McpConfirm::Reconnect(id)) => {
                let app = self.remote_mcp_servers().find(|s| s.id == id).and_then(|s| s.app.clone());
                if let Some(app) = app {
                    self.connect_mcp(&app);
                }
            }
            None => {}
        }
    }

    /// Opens a server's sign-in in the browser. The address comes from the server's own metadata, so only `https` opens.
    pub fn open_mcp_sign_in(&mut self, address: &str) {
        match safe_https_url(address) {
            Some(url) => self.pending_open = Some(url),
            None => self.mcp_page.error = Some("The sign-in address isn't a safe https link, so it wasn't opened.".into()),
        }
    }

    /// Connects a directory entry, and opens its sign-in when it wants one.
    pub fn connect_mcp(&mut self, app_ref: &str) {
        if self.mcp_page.busy.is_some() || self.conn.is_none() {
            return;
        }
        self.mcp_page.busy = Some(app_ref.to_string());
        self.mcp_page.error = None;
        self.mcp_page.confirm = None;
        let from = self.mcp_page.view.clone();
        let name = self.mcp_page.directory.data.iter().flatten().find(|d| d.app_ref == app_ref).map_or_else(|| app_ref.to_string(), |d| d.name.clone());
        let answered = name.clone();
        let (asked, done, failed) = (app_ref.to_string(), app_ref.to_string(), app_ref.to_string());
        self.run_with(
            move |c| c.connect_mcp(&asked),
            move |s, result, _| {
                if s.mcp_page.busy.as_deref() != Some(done.as_str()) {
                    return;
                }
                s.mcp_page.busy = None;
                // The person may have gone on to look at something else meanwhile.
                if s.mcp_page.view == from {
                    s.show_mcp(McpView::Server(result.id));
                }
                if result.state == "failed" || result.error.is_some() {
                    s.say(redact(result.error.as_deref().unwrap_or("Couldn't connect")));
                } else if let Some(url) = result.auth_url {
                    s.open_mcp_sign_in(&url);
                } else {
                    s.say(match result.state.as_str() {
                        "ready" => "Connected".to_string(),
                        "authenticating" => format!("{answered} is waiting for a sign-in, but Pim sent no link"),
                        _ => format!("{answered} is still connecting"),
                    });
                }
                s.load_mcp_servers();
            },
            move |s, e, _| {
                if e.is_unauthorized() {
                    return s.fail(e);
                }
                if s.mcp_page.busy.as_deref() == Some(failed.as_str()) {
                    s.mcp_page.busy = None;
                    s.mcp_page.error = Some(format!("Couldn't connect {name}: {}", redact(&e.message())));
                    // Pim drops the old connection before it makes the new one, so look again even so.
                    s.load_mcp_servers();
                }
            },
        );
    }

    pub fn disconnect_mcp(&mut self, id: &str) {
        let Some(name) = self.remote_mcp_servers().find(|s| s.id == id).map(|s| s.title().to_string()) else { return };
        if self.mcp_page.busy.is_some() || self.conn.is_none() {
            return;
        }
        self.mcp_page.busy = Some(id.to_string());
        self.mcp_page.error = None;
        let (asked, done, failed) = (id.to_string(), id.to_string(), id.to_string());
        let refused = name.clone();
        self.run_with(
            move |c| c.disconnect_mcp(&asked),
            move |s, _, _| {
                if s.mcp_page.busy.as_deref() != Some(done.as_str()) {
                    return;
                }
                s.mcp_page.busy = None;
                if let Some(list) = s.mcp_servers.data.as_mut() {
                    list.retain(|c| c.id != done);
                }
                s.drop_missing_mcp_server();
                s.say(format!("Disconnected {name}"));
                s.load_mcp_servers();
            },
            move |s, e, _| {
                if e.is_unauthorized() {
                    return s.fail(e);
                }
                if s.mcp_page.busy.as_deref() == Some(failed.as_str()) {
                    s.mcp_page.busy = None;
                    s.mcp_page.error = Some(format!("Couldn't disconnect {refused}: {}", redact(&e.message())));
                    s.load_mcp_servers();
                }
            },
        );
    }

    /// Asks what the tools do when the page has tools it has not asked about. Pim answers as one agent has them.
    fn describe_mcp_tools(&mut self) -> bool {
        let Some(agent) = self.agents.iter().find(|a| a.default).or(self.agents.first()).map(|a| a.id.clone()) else { return false };
        let tools: Vec<String> = self.remote_mcp_servers().flat_map(|s| s.tools.iter().map(move |tool| format!("{} {}", s.id, tool.name))).collect();
        if tools.is_empty() {
            return false;
        }
        let key = format!("{agent}\n{}", tools.join("\n"));
        if key == self.mcp_page.described {
            return false;
        }
        self.mcp_page.described = key.clone();
        self.mcp_page.tools.loading = true;
        self.mcp_page.tools.error = None;
        let failed = key.clone();
        self.run_with(
            move |c| c.mcp_tool_info(&agent),
            move |s, tools, _| {
                if s.mcp_page.described == key {
                    s.mcp_page.tools = loaded(tools);
                }
            },
            move |s, e, _| {
                if e.is_unauthorized() {
                    return s.fail(e);
                }
                if s.mcp_page.described == failed {
                    s.mcp_page.tools.loading = false;
                    s.mcp_page.tools.error = Some(redact(&e.message()));
                }
            },
        );
        true
    }

    /// The page's work of each frame: tool descriptions, and the list again while a sign-in waits.
    pub fn mcp_tick(&mut self, now: f64, tx: &mut Tx) -> bool {
        if self.active_page() != Some(PageKind::Mcp) {
            self.mcp_page.poll_at = None;
            return false;
        }
        let described = self.describe_mcp_tools();
        if !self.remote_mcp_servers().any(|s| s.state() == McpState::SigningIn) {
            self.mcp_page.poll_at = None;
            return described;
        }
        let due = *self.mcp_page.poll_at.get_or_insert(now + SIGN_IN_POLL);
        if now >= due && !self.mcp_servers.loading {
            self.mcp_page.poll_at = None;
            self.load_mcp_servers();
            return true;
        }
        tx.wake_after(Duration::from_secs_f64((due - now).max(0.1)));
        described
    }
}
