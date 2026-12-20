//! Everything the window knows, and every change to it. Views only read this; background work (requests, Live) reports
//! back through [`Pim::drain`] and the `done` callbacks, so nothing on the UI thread waits on the network.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver};

use openui_rune::{HostState, OpenUiState};
use pim_client::api::Transport;
use pim_client::credentials::{CredentialStore, Credentials, ServerUrl};
use pim_client::live::LiveStatus;
use pim_client::model::*;
use pim_client::transcript::ui_turn;
use pim_client::view::{ChatView, SidebarState};
use pim_client::{Client, Engine, Error, Event};
use rune::{AppHandle, TextEdit, Tx};

use crate::hub::{AgentsPage, CodingPage, FilesUi, MemoryPage, TriggersPage};
use crate::images::ImageCache;
use crate::notify::Notifier;
use crate::outpost::OutpostPanel;
use crate::palette::Palette;
use crate::prefs::Prefs;
use crate::theme::{Appearance, Tokens};
use crate::ui_host::{UiAction, UiHost};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    /// Looking for a saved token and asking Pim whether it is still good.
    Starting,
    SignedOut,
    Ready,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Nav {
    Chats,
    Agents,
    Triggers,
    Memory,
    Notifications,
    Outpost,
    Coding,
    Files,
    Settings,
}

impl Nav {
    pub const ALL: [Nav; 9] = [Nav::Chats, Nav::Agents, Nav::Triggers, Nav::Memory, Nav::Notifications, Nav::Outpost, Nav::Coding, Nav::Files, Nav::Settings];

    pub fn label(self) -> &'static str {
        match self {
            Nav::Chats => "Chats",
            Nav::Agents => "Agents",
            Nav::Triggers => "Triggers",
            Nav::Memory => "Memory",
            Nav::Notifications => "Notifications",
            Nav::Outpost => "Outpost",
            Nav::Coding => "Coding",
            Nav::Files => "Files",
            Nav::Settings => "Settings",
        }
    }
}

/// What the center pane shows for chats.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    /// Nothing chosen: a quiet page with New chat.
    Empty,
    /// A chat that is not made until its first message is sent.
    NewChat,
    Chat(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Menu {
    Model,
    Thinking,
    Agent,
    /// The harness a new coding thread runs on, and the model of a Pi thread.
    Harness,
    CodingModel,
    /// The model of the agent being edited.
    AgentModel,
}

/// Something loaded from Pim for a page: not yet, on its way, or here (with the last answer kept while it loads again).
#[derive(Debug, Clone)]
pub struct Loadable<T> {
    pub data: Option<T>,
    pub loading: bool,
    pub error: Option<String>,
}

impl<T> Default for Loadable<T> {
    fn default() -> Self {
        Loadable { data: None, loading: false, error: None }
    }
}

pub struct AuthForm {
    pub server: TextEdit,
    pub token: TextEdit,
    pub error: Option<String>,
    pub busy: bool,
}

impl AuthForm {
    fn new(server: &str) -> AuthForm {
        AuthForm { server: line(server), token: line("").secure(), error: None, busy: false }
    }
}

pub struct Conn {
    pub client: Client,
    pub engine: Engine,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileKind2 {
    Markdown,
    OpenUi,
    Text,
    /// PNG, JPEG, WebP or GIF: drawn, not read as text.
    Image,
}

pub struct OpenFile {
    pub path: String,
    pub kind: FileKind2,
    pub edit: TextEdit,
    /// What Pim has, to tell whether there is anything to save.
    pub saved: String,
    pub sha256: Option<String>,
    pub loading: bool,
    pub saving: bool,
    pub editing: bool,
    pub error: Option<String>,
}

impl OpenFile {
    pub fn dirty(&self) -> bool {
        self.edit.text != self.saved
    }

    pub fn key(&self) -> String {
        format!("canvas:{}", self.path)
    }
}

pub struct Canvas {
    pub dir: String,
    pub entries: Loadable<Vec<FileEntry>>,
    pub file: Option<OpenFile>,
}

pub struct Pim {
    pub config_dir: PathBuf,
    pub prefs: Prefs,
    pub store: Arc<dyn CredentialStore>,
    /// How requests are sent; tests give it a fake server.
    pub transport: Option<Arc<dyn Transport>>,
    pub handle: Option<AppHandle<Pim>>,
    pub phase: Phase,
    pub auth: AuthForm,
    pub conn: Option<Conn>,
    pub events: Option<Receiver<Event>>,
    pub account: Option<Account>,
    pub status: LiveStatus,
    pub socket_up: bool,

    pub sidebar: Arc<SidebarState>,
    pub agents: Vec<Agent>,
    pub models: Vec<ModelInfo>,
    pub default_model: Option<ModelInfo>,
    pub nav: Nav,
    pub target: Target,
    pub chat: Option<Arc<ChatView>>,
    pub new_chat_agent: Option<String>,
    pub search: TextEdit,
    pub done_open: bool,
    /// The sidebar's list of agents to start a chat with is open.
    pub agents_open: bool,
    pub composer: TextEdit,
    /// Chosen in the composer, applied to the chat with the next message.
    pub pending_model: Option<ModelRef>,
    pub pending_thinking: Option<String>,
    pub menu: Option<Menu>,
    pub expanded: std::collections::HashSet<String>,
    pub ui_seen: std::collections::HashSet<String>,

    pub sidebar_open: bool,
    pub canvas_open: bool,
    pub canvas: Canvas,
    pub outposts: Loadable<Vec<Outpost>>,
    /// This computer as an Outpost: its engine and the last picture of it.
    pub outpost: OutpostPanel,
    pub coding: Loadable<Vec<CodingThread>>,
    pub ui: UiHost,
    /// A line shown over the window for a moment: what failed, or what was copied.
    pub notice: Option<String>,
    /// Frames since the notice appeared, so it goes away by itself.
    pub notice_age: f64,
    pub clock: f64,
    /// A fixed time for snapshots; the clock otherwise.
    pub now_ms: Option<i64>,
    /// A link a card asked to open, taken by the next frame (which has the `Tx` to open it with).
    pub pending_open: Option<String>,
    /// Settings asked whether to really disconnect.
    pub confirm_sign_out: bool,

    /// Tool calls waiting for a decision, and the ones whose answer is on its way.
    pub approvals: Loadable<Vec<Approval>>,
    pub deciding: std::collections::HashSet<String>,
    /// Every approval seen so far, so a desktop notification is made once for each.
    pub seen_approvals: std::collections::HashSet<String>,
    pub notifications: Loadable<Vec<Notification>>,
    pub agents_page: AgentsPage,
    pub triggers: TriggersPage,
    pub memory: MemoryPage,
    pub coding_ui: CodingPage,
    pub files_ui: FilesUi,
    pub images: ImageCache,
    /// The chat or file whose pictures were last asked for, so frames that change nothing ask for nothing.
    pub image_scan: (usize, String),
    pub palette: Option<Palette>,
    pub tag_filter: Option<String>,
    /// Whether the window is the one the person is looking at.
    pub focused: bool,
    pub notifier: Notifier,
    /// Text a Copy button asked for, taken by the next frame (which has the `Tx` to copy with).
    pub pending_copy: Option<String>,
}

impl HostState for Pim {
    fn openui(&mut self) -> &mut OpenUiState {
        self.ui.live()
    }
    fn openui_ref(&self) -> &OpenUiState {
        self.ui.live_ref()
    }
}

impl Pim {
    pub fn new(config_dir: PathBuf, store: Arc<dyn CredentialStore>) -> Pim {
        let prefs = Prefs::load(&config_dir);
        let server = prefs.server.clone().unwrap_or_default();
        Pim {
            sidebar_open: prefs.sidebar_open,
            canvas_open: prefs.canvas_open,
            auth: AuthForm::new(&server),
            prefs,
            config_dir,
            store,
            transport: None,
            handle: None,
            phase: Phase::Starting,
            conn: None,
            events: None,
            account: None,
            status: LiveStatus::Syncing,
            socket_up: false,
            sidebar: Arc::default(),
            agents: Vec::new(),
            models: Vec::new(),
            default_model: None,
            nav: Nav::Chats,
            target: Target::Empty,
            chat: None,
            new_chat_agent: None,
            search: line(""),
            done_open: false,
            agents_open: false,
            composer: TextEdit::new(""),
            pending_model: None,
            pending_thinking: None,
            menu: None,
            expanded: Default::default(),
            ui_seen: Default::default(),
            canvas: Canvas { dir: FILES_ROOT.to_string(), entries: Loadable::default(), file: None },
            outposts: Loadable::default(),
            outpost: OutpostPanel::new(),
            coding: Loadable::default(),
            ui: UiHost::new(),
            notice: None,
            notice_age: 0.0,
            clock: 0.0,
            now_ms: None,
            pending_open: None,
            confirm_sign_out: false,
            approvals: Loadable::default(),
            deciding: Default::default(),
            seen_approvals: Default::default(),
            notifications: Loadable::default(),
            agents_page: AgentsPage::default(),
            triggers: TriggersPage::default(),
            memory: MemoryPage::default(),
            coding_ui: CodingPage::default(),
            files_ui: FilesUi::default(),
            images: ImageCache::default(),
            image_scan: (0, String::new()),
            palette: None,
            tag_filter: None,
            focused: true,
            notifier: std::sync::Arc::new(|_, _| {}),
            pending_copy: None,
        }
    }

    /// Now, in milliseconds since the epoch.
    pub fn now(&self) -> i64 {
        self.now_ms.unwrap_or_else(|| std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0))
    }

    pub fn tokens(&self) -> Tokens {
        Tokens::of(self.prefs.appearance.dark())
    }

    fn save_prefs(&self) {
        self.prefs.save(&self.config_dir);
    }

    // ---- connecting ----

    /// The first thing the app does: use the token kept for the server last signed in to, if there is one.
    pub fn start(&mut self) {
        let creds = self
            .prefs
            .server
            .as_deref()
            .and_then(|s| ServerUrl::parse(s).ok())
            .and_then(|server| self.store.load(&server).ok().flatten().map(|token| Credentials::new(server, token)));
        match creds {
            Some(creds) => self.connect(creds),
            None => self.phase = Phase::SignedOut,
        }
        // This computer's Outpost has a credential of its own: it connects at launch whether or not the person is signed in.
        self.init_outpost();
    }

    /// Opens the live connection for these credentials and loads what the window needs.
    pub fn client_for(&self, creds: Credentials) -> Client {
        match &self.transport {
            Some(transport) => Client::with_transport(creds, transport.clone()),
            None => Client::new(creds),
        }
    }

    fn connect(&mut self, creds: Credentials) {
        let client = self.client_for(creds);
        self.attach(client);
        // Signing in has just asked who this is.
        if self.account.is_none() {
            self.refresh_account();
        }
        self.refresh_agents_and_models();
        self.load_approvals();
        self.load_notifications();
    }

    /// Starts following Pim with this client.
    pub fn attach(&mut self, client: Client) {
        let Some(handle) = self.handle.clone() else { return };
        let (tx, rx) = mpsc::channel();
        let wake_handle = handle.clone();
        let engine = Engine::start(client.clone(), tx, Arc::new(move || wake_handle.update(|s, tx| s.drain(tx))));
        engine.follow(None, true);
        self.conn = Some(Conn { client, engine });
        self.events = Some(rx);
        self.phase = Phase::Ready;
        self.status = LiveStatus::Syncing;
    }

    /// Runs `work` off the UI thread and then `done` on it. A refused token anywhere signs the person out.
    pub fn run<T: Send + 'static>(
        &self,
        work: impl FnOnce(Client) -> Result<T, Error> + Send + 'static,
        done: impl FnOnce(&mut Pim, T, &mut Tx) + Send + 'static,
    ) {
        self.run_with(work, done, |s, e, _| s.fail(e));
    }

    pub fn run_with<T: Send + 'static>(
        &self,
        work: impl FnOnce(Client) -> Result<T, Error> + Send + 'static,
        done: impl FnOnce(&mut Pim, T, &mut Tx) + Send + 'static,
        failed: impl FnOnce(&mut Pim, Error, &mut Tx) + Send + 'static,
    ) {
        let (Some(conn), Some(handle)) = (&self.conn, self.handle.clone()) else { return };
        let client = conn.client.clone();
        std::thread::spawn(move || {
            let result = work(client);
            handle.update(move |s, tx| match result {
                Ok(value) => done(s, value, tx),
                Err(e) => failed(s, e, tx),
            });
        });
    }

    /// What went wrong, for a refused token the sign-in screen, for anything else a line over the window.
    pub fn fail(&mut self, error: Error) {
        if error.is_unauthorized() {
            self.sign_out(Some("Pim did not accept this token. Make a new one in Settings → Account and connect again.".into()));
        } else {
            self.say(error.message());
        }
    }

    pub fn say(&mut self, line: impl Into<String>) {
        self.notice = Some(line.into());
        self.notice_age = 0.0;
    }

    fn refresh_account(&self) {
        self.run(|c| c.account(), |s, account, _| s.account = Some(account));
    }

    pub fn refresh_agents_and_models(&self) {
        self.run(
            |c| c.agents(),
            |s, agents, _| {
                if s.new_chat_agent.is_none() {
                    s.new_chat_agent = agents.iter().find(|a| a.default).or(agents.first()).map(|a| a.id.clone());
                }
                s.agents = agents;
            },
        );
        self.run(
            |c| c.models(),
            |s, models, _| {
                s.models = models.choices;
                s.default_model = Some(models.model);
            },
        );
    }

    /// The sign-in screen's Connect: checks the token before keeping it.
    pub fn submit_auth(&mut self) {
        if self.auth.busy {
            return;
        }
        let server = match ServerUrl::parse(&self.auth.server.text) {
            Ok(s) => s,
            Err(e) => return self.auth.error = Some(e.message()),
        };
        let token = self.auth.token.text.trim().to_string();
        if token.is_empty() {
            return self.auth.error = Some("Paste an API token. You make one in Pim under Settings → Account.".into());
        }
        let Some(handle) = self.handle.clone() else { return };
        self.auth.busy = true;
        self.auth.error = None;
        let creds = Credentials::new(server, token);
        let client = self.client_for(creds.clone());
        std::thread::spawn(move || {
            let result = client.account().map(|account| (creds, account));
            handle.update(move |s, _| s.auth_checked(result));
        });
    }

    fn auth_checked(&mut self, result: Result<(Credentials, Account), Error>) {
        self.auth.busy = false;
        match result {
            Ok((creds, account)) => {
                if let Err(e) = self.store.save(&creds) {
                    // The window still works, but the token will be asked for again next time.
                    self.say(format!("Could not keep the token: {}", e.message()));
                }
                self.prefs.server = Some(creds.server.to_string());
                self.save_prefs();
                self.auth.token.clear();
                self.account = Some(account);
                self.connect(creds);
            }
            Err(e) => self.auth.error = Some(e.message()),
        }
    }

    pub fn sign_out(&mut self, reason: Option<String>) {
        if let Some(conn) = self.conn.take() {
            conn.engine.stop();
            let _ = self.store.delete(&conn.client.credentials().server);
        }
        if let Some(server) = self.prefs.server.as_deref().and_then(|s| ServerUrl::parse(s).ok()) {
            let _ = self.store.delete(&server);
        }
        self.events = None;
        self.account = None;
        self.sidebar = Arc::default();
        self.chat = None;
        self.target = Target::Empty;
        self.agents.clear();
        self.models.clear();
        self.outposts = Loadable::default();
        self.coding = Loadable::default();
        self.approvals = Loadable::default();
        self.seen_approvals.clear();
        self.deciding.clear();
        self.notifications = Loadable::default();
        self.triggers = TriggersPage::default();
        self.memory = MemoryPage::default();
        self.coding_ui = CodingPage::default();
        self.files_ui = FilesUi::default();
        self.agents_page = AgentsPage::default();
        self.images = ImageCache::default();
        self.palette = None;
        self.tag_filter = None;
        self.canvas.file = None;
        self.canvas.entries = Loadable::default();
        self.ui = UiHost::new();
        self.status = LiveStatus::Offline;
        self.socket_up = false;
        self.auth = AuthForm::new(self.prefs.server.as_deref().unwrap_or(""));
        self.auth.error = reason;
        self.phase = Phase::SignedOut;
    }

    /// Takes what Live and the loads told since the last frame.
    pub fn drain(&mut self, tx: &mut Tx) {
        let Some(rx) = self.events.as_ref() else { return };
        let events: Vec<Event> = rx.try_iter().collect();
        for event in events {
            match event {
                Event::Status(s) => self.status = s,
                Event::Connection(up) => self.socket_up = up,
                Event::Sidebar(s) => {
                    self.alert_new_replies(&s);
                    self.sidebar = s;
                }
                Event::Chat(c) => {
                    if matches!(&self.target, Target::Chat(id) if *id == c.id) {
                        self.chat = Some(c);
                        self.sync_ui_blocks();
                    }
                }
                Event::Notice { kind, data } => {
                    if kind == "coding" && self.nav == Nav::Coding {
                        self.load_coding();
                        if self.coding_ui.selected.is_some() {
                            self.reload_thread();
                        }
                    }
                    if kind == "approval" {
                        self.approval_arrived(&data);
                    }
                    if kind == "notification" {
                        self.load_notifications();
                    }
                    if kind == "file_changed" || kind == "file_resync" {
                        self.load_files();
                    }
                }
                Event::Unauthorized => {
                    self.sign_out(Some("Your session ended. Connect again with a token.".into()));
                    return;
                }
                Event::Error(e) => self.say(e),
            }
        }
        tx.instant();
    }

    // ---- chats ----

    pub fn session(&self, id: &str) -> Option<&Session> {
        self.sidebar.session(id)
    }

    pub fn open_chat(&mut self, id: &str) {
        self.nav = Nav::Chats;
        self.target = Target::Chat(id.to_string());
        self.chat = None;
        self.menu = None;
        self.pending_model = None;
        self.pending_thinking = None;
        if let Some(conn) = &self.conn {
            conn.engine.follow(Some(id), true);
        }
        if self.session(id).is_some_and(|s| s.unread) {
            let id = id.to_string();
            self.run_with(move |c| c.mark_read(&id), |_, _, _| {}, |_, _, _| {});
        }
    }

    pub fn new_chat(&mut self, agent: Option<String>) {
        self.nav = Nav::Chats;
        self.target = Target::NewChat;
        self.chat = None;
        self.menu = None;
        self.pending_model = None;
        self.pending_thinking = None;
        if let Some(agent) = agent {
            self.new_chat_agent = Some(agent);
        } else if self.new_chat_agent.is_none() {
            self.new_chat_agent = self.agents.iter().find(|a| a.default).or(self.agents.first()).map(|a| a.id.clone());
        }
        if let Some(conn) = &self.conn {
            conn.engine.follow(None, true);
        }
        self.composer.focused = true;
    }

    pub fn open_nav(&mut self, nav: Nav) {
        self.nav = nav;
        self.menu = None;
        match nav {
            Nav::Agents => self.refresh_agents_and_models(),
            Nav::Triggers => self.load_triggers(),
            Nav::Memory => self.load_memory(),
            Nav::Notifications => self.load_notifications(),
            Nav::Outpost => self.load_outposts(),
            Nav::Coding => self.load_coding(),
            Nav::Files => {
                self.canvas_open = true;
                self.load_files();
            }
            Nav::Chats | Nav::Settings => {}
        }
    }

    pub fn agent_of(&self, chat: &str) -> Option<&Agent> {
        let id = &self.session(chat)?.agent.as_ref()?.id;
        self.agents.iter().find(|a| a.id == *id)
    }

    /// The agent the open chat, or the new one, talks with.
    pub fn current_agent(&self) -> Option<&Agent> {
        match &self.target {
            Target::Chat(id) => self.agent_of(id).or_else(|| self.agents.iter().find(|a| a.default)),
            _ => self.new_chat_agent.as_ref().and_then(|id| self.agents.iter().find(|a| a.id == *id)).or_else(|| self.agents.iter().find(|a| a.default)),
        }
    }

    /// The model the next message runs on: the one chosen in the composer, else the chat's own, its agent's, or the default.
    pub fn effective_model(&self) -> Option<ModelInfo> {
        let find = |m: &ModelRef| self.models.iter().find(|c| c.provider == m.provider && c.id == m.id).cloned();
        let chosen = self.pending_model.as_ref().and_then(find);
        let chats = || match &self.target {
            Target::Chat(id) => {
                self.session(id).and_then(|s| s.model.as_ref()).map(|m| m.model.clone()).and_then(|m| find(&ModelRef { provider: m.provider, id: m.id }))
            }
            _ => None,
        };
        let agents = || self.current_agent().and_then(|a| a.model.as_ref()).and_then(find);
        chosen
            .or_else(chats)
            .or_else(agents)
            .or_else(|| self.default_model.clone().map(|m| find(&ModelRef { provider: m.provider.clone(), id: m.id.clone() }).unwrap_or(m)))
    }

    pub fn effective_thinking(&self) -> Option<String> {
        let model = self.effective_model()?;
        let chosen = self.pending_thinking.clone().or_else(|| match &self.target {
            Target::Chat(id) => self.session(id).and_then(|s| s.thinking_level.clone()),
            _ => None,
        });
        thinking_level_for(&model.thinking_levels, chosen.as_deref())
    }

    /// Sends what is in the composer. In a new chat that first makes the chat with the chosen agent.
    pub fn send(&mut self, tx: &mut Tx) {
        let text = self.composer.text.trim().to_string();
        if text.is_empty() || self.conn.is_none() {
            return;
        }
        self.composer.clear();
        tx.instant();
        let (model, thinking) = (self.pending_model.take(), self.pending_thinking.take());
        let operation = uuid::Uuid::new_v4().to_string();
        match self.target.clone() {
            Target::Chat(id) => self.post_message(id, text, operation, model, thinking),
            Target::NewChat => {
                let agent = self.current_agent().map(|a| a.id.clone());
                self.run(
                    move |c| {
                        let id = c.create_chat(agent.as_deref(), None)?.id;
                        apply_overrides(&c, &id, model.as_ref(), thinking.as_deref())?;
                        c.send_message(&id, &text, &operation, false)?;
                        Ok(id)
                    },
                    |s, id, _| s.open_chat(&id),
                );
            }
            Target::Empty => {}
        }
    }

    fn post_message(&self, chat: String, text: String, operation: String, model: Option<ModelRef>, thinking: Option<String>) {
        self.run(
            move |c| {
                apply_overrides(&c, &chat, model.as_ref(), thinking.as_deref())?;
                c.send_message(&chat, &text, &operation, false)
            },
            |_, _, _| {},
        );
    }

    /// Sends a turn a form or button in a reply asked for.
    pub fn send_turn(&mut self, text: String) {
        if let Target::Chat(id) = self.target.clone() {
            self.post_message(id, text, uuid::Uuid::new_v4().to_string(), None, None);
        }
    }

    pub fn abort(&self) {
        if let Target::Chat(id) = self.target.clone() {
            self.run(move |c| c.abort(&id), |_, _, _| {});
        }
    }

    pub fn toggle_done(&mut self) {
        let Target::Chat(id) = self.target.clone() else { return };
        let done = self.session(&id).is_some_and(|s| s.done);
        self.run(move |c| if done { c.reopen(&id) } else { c.mark_done(&id) }, |_, _, _| {});
    }

    pub fn load_earlier(&self) {
        if let Some(conn) = &self.conn {
            conn.engine.load_earlier();
        }
    }

    // ---- reply blocks ----

    /// Gives every ```ui block of the open chat to its document, as it streams in, and brings the newest into focus the
    /// first time it appears.
    pub fn sync_ui_blocks(&mut self) {
        let Some(chat) = self.chat.clone() else { return };
        let mut newest: Option<String> = None;
        for message in chat.messages.iter().chain(chat.writing.iter()) {
            if message.role != Role::Assistant {
                continue;
            }
            let blocks = pim_client::transcript::split_blocks(&message.text());
            let uis: Vec<(&str, bool)> = blocks
                .iter()
                .filter_map(|b| match b {
                    pim_client::transcript::Block::Fence { kind: pim_client::transcript::FenceKind::Ui, source, open, .. } => Some((source.as_str(), *open)),
                    _ => None,
                })
                .collect();
            let ids = pim_client::transcript::ui_block_ids(&uis.iter().map(|(s, _)| *s).collect::<Vec<_>>());
            for ((source, open), id) in uis.iter().zip(ids) {
                let key = ui_key(&message.id, &id);
                self.ui.feed(&key, source, !open);
                newest = Some(key);
            }
        }
        if let Some(key) = newest {
            let known = self.ui_seen.contains(&key);
            if !known {
                self.ui_seen.insert(key.clone());
                self.ui.focus(&key);
            }
        }
    }

    /// Does what the live document asked for.
    pub fn act_on_ui(&mut self, tx: &mut Tx) {
        let actions = self.ui.take_actions();
        for action in actions {
            match action {
                UiAction::Send { message, context, form } => {
                    let key = self.ui.focus.clone().unwrap_or_default();
                    let block = key.rsplit(':').next().unwrap_or("").to_string();
                    let message_id = key.strip_prefix("msg:").and_then(|k| k.split(':').next()).map(str::to_string);
                    let readable = UiHost::form_markdown(&message, &form);
                    let values = crate::ui_host::values_of(&form);
                    let turn = ui_turn(&readable, &block, message_id.as_deref(), &values, &Default::default(), context.as_ref());
                    self.send_turn(turn);
                }
                UiAction::Copy(text) => {
                    tx.copy(text);
                    self.say("Copied");
                }
                UiAction::Open(url) => {
                    if tx.open_url(&url).is_err() {
                        self.say("Could not open that link");
                    }
                }
                UiAction::Refused(url) => self.say(format!("Only https links open from a reply: {url}")),
            }
        }
    }

    pub fn open_link(&mut self, url: &str, tx: &mut Tx) {
        match crate::ui_host::safe_https_url(url) {
            Some(url) => {
                if tx.open_url(&url).is_err() {
                    self.say("Could not open that link");
                }
            }
            None => self.say(format!("Only https links open from a reply: {url}")),
        }
    }

    // ---- files, outposts, coding ----

    pub fn load_files(&mut self) {
        let dir = self.canvas.dir.clone();
        self.canvas.entries.loading = true;
        self.run_with(
            move |c| c.list_files(&dir),
            |s, listing, _| {
                s.canvas.entries = Loadable { data: Some(listing.entries), loading: false, error: None };
            },
            |s, e, _| {
                s.canvas.entries.loading = false;
                if e.is_unauthorized() {
                    s.fail(e);
                } else {
                    s.canvas.entries.error = Some(e.message());
                }
            },
        );
    }

    pub fn open_dir(&mut self, path: &str) {
        self.canvas.dir = path.to_string();
        self.canvas.entries = Loadable::default();
        self.load_files();
    }

    pub fn open_file(&mut self, path: &str) {
        let kind = if crate::images::is_image_path(path) {
            FileKind2::Image
        } else if path.ends_with(".openui") {
            FileKind2::OpenUi
        } else if path.ends_with(".md") || path.ends_with(".markdown") {
            FileKind2::Markdown
        } else {
            FileKind2::Text
        };
        self.canvas_open = true;
        self.canvas.file = Some(OpenFile {
            path: path.to_string(),
            kind,
            edit: TextEdit::new(""),
            saved: String::new(),
            sha256: None,
            loading: true,
            saving: false,
            editing: false,
            error: None,
        });
        if kind == FileKind2::Image {
            // A picture is drawn, not read as text.
            if let Some(file) = self.canvas.file.as_mut() {
                file.loading = false;
            }
            self.request_image(path);
            return;
        }
        let target = path.to_string();
        self.run_with(
            {
                let target = target.clone();
                move |c| c.read_file(&target)
            },
            {
                let target = target.clone();
                move |s, read, _| {
                    let Some(file) = s.canvas.file.as_mut().filter(|f| f.path == target) else { return };
                    let text = read.text();
                    file.edit = TextEdit::new(text.clone());
                    file.saved = text;
                    file.sha256 = read.sha256;
                    file.loading = false;
                    file.editing = false;
                    if file.kind == FileKind2::OpenUi {
                        let (key, source) = (file.key(), file.saved.clone());
                        s.ui.feed(&key, &source, true);
                        s.ui.focus(&key);
                    }
                }
            },
            move |s, e, _| {
                if e.is_unauthorized() {
                    return s.fail(e);
                }
                if let Some(file) = s.canvas.file.as_mut().filter(|f| f.path == target) {
                    file.loading = false;
                    file.error = Some(e.message());
                }
            },
        );
    }

    pub fn save_file(&mut self) {
        let Some(file) = self.canvas.file.as_mut().filter(|f| f.dirty() && !f.saving) else { return };
        file.saving = true;
        file.error = None;
        let (path, text, hash) = (file.path.clone(), file.edit.text.clone(), file.sha256.clone());
        let target = path.clone();
        self.run_with(
            move |c| c.write_file(&path, &text, hash.as_deref(), false).map(|w| (w, text)),
            {
                let target = target.clone();
                move |s, (written, text): (FileWrite, String), _| {
                    let Some(file) = s.canvas.file.as_mut().filter(|f| f.path == target) else { return };
                    file.saving = false;
                    file.saved = text.clone();
                    file.sha256 = written.sha256;
                    if file.kind == FileKind2::OpenUi {
                        let key = file.key();
                        s.ui.feed(&key, &text, true);
                    }
                    s.say("Saved");
                }
            },
            move |s, e, _| {
                if e.is_unauthorized() {
                    return s.fail(e);
                }
                if let Some(file) = s.canvas.file.as_mut().filter(|f| f.path == target) {
                    file.saving = false;
                    file.error = Some(match e {
                        Error::Conflict { .. } => "This file changed in Pim since you opened it. Copy your changes, close it and open it again.".to_string(),
                        other => other.message(),
                    });
                }
            },
        );
    }

    pub fn close_file(&mut self) {
        if let Some(file) = self.canvas.file.take() {
            self.ui.forget(&file.key());
        }
    }

    pub fn load_outposts(&mut self) {
        self.outposts.loading = true;
        self.run_with(
            |c| c.outposts(),
            |s, list, _| s.outposts = Loadable { data: Some(list), loading: false, error: None },
            |s, e, _| {
                s.outposts.loading = false;
                if e.is_unauthorized() {
                    s.fail(e);
                } else {
                    s.outposts.error = Some(e.message());
                }
            },
        );
    }

    pub fn load_coding(&mut self) {
        self.coding.loading = true;
        self.run_with(
            |c| c.coding_threads(false),
            |s, list, _| s.coding = Loadable { data: Some(list), loading: false, error: None },
            |s, e, _| {
                s.coding.loading = false;
                if e.is_unauthorized() {
                    s.fail(e);
                } else {
                    s.coding.error = Some(e.message());
                }
            },
        );
    }

    // ---- desktop notifications ----

    /// A notification, when the person wants them and is not looking at the window.
    pub fn alert(&self, title: &str, body: &str) {
        if self.prefs.notifications && !self.focused {
            (self.notifier)(title, body);
        }
    }

    /// A chat that has a new answer for the person: one that was read before, or that is new to the list.
    pub(crate) fn alert_new_replies(&self, new: &SidebarState) {
        if self.sidebar.sessions.is_empty() {
            return;
        }
        for chat in new.sessions.iter().filter(|c| c.unread && !c.done) {
            if self.sidebar.session(&chat.id).is_some_and(|before| before.unread) {
                continue;
            }
            let who = chat.agent.as_ref().map(|a| a.name.as_str()).unwrap_or("Pim");
            self.alert(who, "has a new reply");
        }
    }

    /// An approval Live announced: the list is read again, and a new one that waits is told about once.
    pub(crate) fn approval_arrived(&mut self, data: &serde_json::Value) {
        self.load_approvals();
        let Some(approval) = data.get("approval").or(Some(data)).and_then(|v| serde_json::from_value::<Approval>(v.clone()).ok()) else { return };
        if approval.is_pending() && self.seen_approvals.insert(approval.id.clone()) {
            self.alert("Pim", "An agent needs your approval");
        }
    }

    /// Whether closing the window leaves the app running: on a Mac, while this computer is connected as an Outpost and the
    /// person did not turn that off. Elsewhere closing the window ends the app.
    pub fn keeps_running(&self, macos: bool) -> bool {
        use pim_outpost::outpost::LinkState;
        macos
            && self.prefs.keep_outpost_running
            && self.outpost.snap.as_ref().is_some_and(|snap| {
                snap.paired.is_some() && !snap.paused && matches!(snap.link, LinkState::Online | LinkState::Connecting | LinkState::Reconnecting { .. })
            })
    }

    /// The window was closed: end the app unless it keeps this computer's Outpost up.
    pub fn window_closed(&mut self, tx: &mut Tx) {
        if !self.keeps_running(cfg!(target_os = "macos")) {
            tx.quit();
        }
    }

    /// The app is quitting for good: the Outpost says goodbye to Pim first.
    pub fn shutdown_outpost(&mut self) {
        if let Some(engine) = self.outpost.engine.take() {
            engine.shutdown();
        }
    }

    pub fn set_keep_outpost_running(&mut self, on: bool) {
        self.prefs.keep_outpost_running = on;
        self.save_prefs();
    }

    pub fn set_notifications(&mut self, on: bool) {
        self.prefs.notifications = on;
        self.save_prefs();
    }

    // ---- window ----

    pub fn toggle_sidebar(&mut self) {
        self.sidebar_open = !self.sidebar_open;
        self.prefs.sidebar_open = self.sidebar_open;
        self.save_prefs();
    }

    pub fn toggle_canvas(&mut self) {
        self.canvas_open = !self.canvas_open;
        self.prefs.canvas_open = self.canvas_open;
        self.save_prefs();
        if self.canvas_open && self.canvas.entries.data.is_none() {
            self.load_files();
        }
    }

    pub fn set_appearance(&mut self, appearance: Appearance) {
        self.prefs.appearance = appearance;
        self.save_prefs();
    }
}

/// A one-line field.
pub fn line(text: &str) -> TextEdit {
    let mut edit = TextEdit::new(text);
    edit.set_single_line(true);
    edit
}

pub fn ui_key(message: &str, block: &str) -> String {
    format!("msg:{message}:{block}")
}

fn apply_overrides(client: &Client, chat: &str, model: Option<&ModelRef>, thinking: Option<&str>) -> Result<(), Error> {
    if let Some(model) = model {
        client.set_chat_model(chat, Some(model))?;
    }
    if let Some(level) = thinking {
        client.set_chat_thinking(chat, Some(level))?;
    }
    Ok(())
}
