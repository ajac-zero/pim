#![allow(dead_code)]
//! Everything the Native Pim v2 window knows, and every change to it. Views only read this; background work (requests,
//! Live, Outpost) reports back through [`Pim::drain`] and the `done` callbacks, so nothing on the UI thread waits on the
//! network.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver};

use openui_rune::{HostState, OpenUiState};
use pim_client::api::Transport;
use pim_client::credentials::{CredentialStore, Credentials, ServerUrl};
use pim_client::live::{CanvasNotice, LiveStatus, parse_canvas_notice};
use pim_client::mcp::ConnectedMcp;
use pim_client::model::*;
use pim_client::transcript::ui_turn;
use pim_client::view::{ChatView, Earlier, SidebarState};
use pim_client::{Client, Engine, Error, Event};
use rune::{AppHandle, NativeView, ScrollPos, ScrollSource, TextEdit, Tx};

use crate::agents::AgentsPage;
use crate::attach::{AttachTarget, Attachment, FilePicker, UploadState};
use crate::done::DoneView;
use crate::hub::{CodingPage, FilesUi, MemoryPage, TriggersPage};
use crate::mcp::McpPage;
use crate::menubar::MenuBarSink;
use crate::vault::VaultUi;
use pim_client::vault::VaultSummary;
use crate::images::ImageCache;
use crate::notify::Notifier;
use crate::outpost::OutpostPanel;
use crate::palette::Palette;
use crate::pip::PipState;
use crate::prefs::{AgentThemeOverride, Prefs};
use crate::tabs::{PageKind, TabKind, TabStrip};
use crate::theme::{AccentColor, Appearance, FontChoice, FontSizeChoice, ResolvedTheme, Tokens, Wallpaper};
use crate::tree::{ActivitySummary, ConversationTree};
use crate::ui_host::{UiAction, UiHost};

/// Older messages are read once fewer loaded turns than this stand above the first one in view.
const EARLIER_AHEAD: usize = 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    /// Looking for a saved token and asking Pim whether it is still good.
    Starting,
    SignedOut,
    Ready,
}

/// Which header / chat-bar popover is currently open (at most one at a time).
#[derive(Debug, Clone, PartialEq)]
pub struct ImageLightbox {
    pub key: String,
    pub caption: Option<String>,
    pub zoom: f32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Popover {
    /// The header's Computers button: this computer's Outpost, remote Outposts and connected apps.
    Outposts,
    /// The header's Bell: every chat with an unread reply.
    Unread,
    /// The New Tab prompt bar's agent picker.
    NewTabAgent,
    Context,
    SessionInfo,
    Minimap,
    Customize,
    UserMenu,
}

/// Whether the Customize popover edits Global settings or a specific Agent's overrides.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum CustomizeScope {
    #[default]
    Global,
    Agent(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Menu {
    Model,
    Thinking,
    Agent,
    /// The harness a new coding thread runs on, the model of a Pi thread, and where it runs.
    Harness,
    CodingModel,
    CodingDestination,
    /// The model of the agent being edited.
    AgentModel,
}

/// Active 50/50 Reply Mode targeting a specific message turn (or a brand-new empty chat).
#[derive(Debug, Clone)]
pub struct ReplyMode {
    /// Target node ID in the active `ConversationTree`, or `None` for a new empty chat.
    pub target_node_id: Option<String>,
    /// 1-based turn index shown in `"Replying to <Agent> · Turn N"`.
    pub target_turn: usize,
}

impl ReplyMode {
    pub fn targeting(node_id: Option<String>, turn: usize) -> ReplyMode {
        ReplyMode { target_node_id: node_id, target_turn: turn }
    }
}

/// An image pasted from the clipboard into the prompt bar, ready to preview and send.
#[derive(Clone)]
pub struct PastedImage {
    pub base64: String,
    pub mime_type: String,
    pub pixels: rune::Pixels,
    pub width: u32,
    pub height: u32,
}

impl std::fmt::Debug for PastedImage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PastedImage").field("mime_type", &self.mime_type).field("width", &self.width).field("height", &self.height).finish()
    }
}

/// The New Tab screen's prompt bar: what is typed, which agent it goes to, and the files and pictures attached.
#[derive(Debug, Clone)]
pub struct NewTabPrompt {
    pub input: TextEdit,
    /// The agent chosen in the picker; `None` is the default agent.
    pub agent: Option<String>,
    pub files: Vec<Attachment>,
    pub pasted_images: Vec<PastedImage>,
}

impl NewTabPrompt {
    pub fn new() -> NewTabPrompt {
        NewTabPrompt { input: TextEdit::new(""), agent: None, files: Vec::new(), pasted_images: Vec::new() }
    }
}

impl Default for NewTabPrompt {
    fn default() -> Self {
        Self::new()
    }
}

/// Hook for spawning a detached Pim window (real process spawn in production, recorded in tests).
pub type DetachSpawner = Arc<dyn Fn(&[String]) -> Result<(), String> + Send + Sync>;

/// The most pictures one message carries.
pub(crate) const MAX_PASTED_IMAGES: usize = 4;

/// Reads the clipboard's picture as a PNG (the OS clipboard in production, a stand-in in tests).
pub type ClipboardImage = Arc<dyn Fn() -> Option<Vec<u8>> + Send + Sync>;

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
    /// Standalone HTML file rendered in the native WebView (with Source toggle).
    Html,
    /// Static computer app (/computer-apps/:id) rendered live in the native WebView.
    WebApp,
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
    /// Live URL loaded by the native WebView for WebApp or resolved Html apps.
    pub web_url: Option<String>,
    /// Human-readable title (e.g. computer app title).
    pub title: Option<String>,
    /// Incremented when the user clicks Reload on a WebApp/Html canvas.
    pub reload_seq: u64,
}

#[derive(Clone)]
pub struct CachedCanvasFile {
    pub path: String,
    pub kind: FileKind2,
    pub text: String,
    pub sha256: Option<String>,
    pub title: Option<String>,
    pub web_url: Option<String>,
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
    /// Optional inline OpenUI block promoted from a chat reply into full-bleed Canvas mode.
    pub inline_ui_key: Option<String>,
    pub inline_ui_title: Option<String>,
}

/// What a chat's context and cost depend on: when any of it changes they are asked for again.
#[derive(Debug, Clone, PartialEq)]
struct MetaKey {
    chat: String,
    tokens: Option<i64>,
    context_model: Option<ModelRef>,
    model: Option<ModelRef>,
    busy: bool,
    compacting: bool,
}

pub struct Pim {
    /// Where the Canvas puts its web view (see `webview`).
    pub web_view: NativeView,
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
    pub model_providers: ModelProviders,
    pub default_model: Option<ModelInfo>,

    /// The horizontal Liquid Glass tab strip (there is no permanent sidebar).
    pub tabs: TabStrip,
    /// Optional tab spec requested via CLI (`--chat <id>` / `--tab <spec>`) when launched as a detached window.
    pub launch_tab: Option<TabKind>,
    /// Active toolbar / corner popover (at most one).
    pub popover: Option<Popover>,
    /// Customize popover scope (Global or a specific Agent).
    pub customize_scope: CustomizeScope,
    /// Local file path field inside Customize for custom New Tab wallpaper.
    pub wallpaper_input: TextEdit,

    /// Currently loaded server chat view for the active Chat tab.
    pub chat: Option<Arc<ChatView>>,
    /// Per-chat conversation trees supporting single-focus inline forking and compaction nodes.
    pub trees: HashMap<String, ConversationTree>,
    /// Active 50/50 Reply Mode (when replying to a message or drafting a new chat).
    pub reply_mode: Option<ReplyMode>,
    /// Floating Liquid Glass popup chat (PiP) over the full-screen Canvas.
    pub pip: PipState,
    /// Live context-window stats for the active chat (`GET /api/sessions/:id/context`).
    pub session_context: Option<SessionContext>,
    /// Whose `session_context` it is, and the chat's token count when it was asked for.
    pub context_of: Option<(String, Option<i64>)>,
    /// What the chat looked like when its context and cost were last asked for.
    meta_asked: Option<MetaKey>,
    /// Numbers those requests, so that only the newest one's answer is kept.
    meta_seq: u64,
    /// Live session cost summary for the active chat (`GET /api/sessions/:id/cost`).
    pub session_cost: Option<SessionCost>,
    /// Connected apps / MCP servers (`GET /api/mcp`).
    pub mcp_servers: Loadable<Vec<ConnectedMcp>>,
    /// The MCP servers page over them.
    pub mcp_page: McpPage,

    pub composer: TextEdit,
    pub pasted_images: Vec<PastedImage>,
    /// Files attached in the chat composer. Like its text, they outlast closing a reply or changing tabs.
    pub composer_files: Vec<Attachment>,
    /// Chosen in the composer, applied to the chat with the next message.
    pub pending_model: Option<ModelRef>,
    pub pending_thinking: Option<String>,
    pub menu: Option<Menu>,
    pub expanded: HashSet<String>,
    /// The activities the person opened or closed, by `(chat, activity id)`. One not here is open while the agent works
    /// and closed once it has answered.
    pub activity_choices: HashMap<(String, String), bool>,
    /// The Code Mode calls showing their script and result, by `(chat, activity id, tool call id)`.
    pub open_calls: HashSet<(String, String, String)>,
    /// Where each of their scripts and results was scrolled to, by `(chat, panel)`. A turn far out of view is not
    /// built, so its panels would otherwise come back at their tops.
    pub panel_scrolls: HashMap<(String, String), f32>,
    pub ui_seen: HashSet<String>,

    pub canvas: Canvas,
    /// Pending `canvas_open` / `pimos_open` file paths received for chats that were not active at the time.
    pub pending_canvas: HashMap<String, String>,
    /// `(chat_id:msg_id)` keys already auto-opened from a loaded chat's latest `canvas_open_file` tool call.
    pub auto_opened_canvas: HashSet<String>,
    /// Workspace paths watched over LiveSocket (`watch_file`), re-registered after reconnect/`file_resync`.
    pub watched_files: HashSet<String>,
    pub outposts: Loadable<Vec<Outpost>>,
    /// This computer as an Outpost: its engine and the last picture of it.
    pub outpost: OutpostPanel,
    pub coding: Loadable<Vec<CodingThread>>,
    /// A read of the thread list is out, and whether something changed since it was asked.
    pub coding_in_flight: bool,
    pub coding_again: bool,
    /// Whether the Coding page lists archived threads, and those threads.
    pub coding_archived: bool,
    pub coding_archive: Loadable<Vec<CodingThread>>,
    /// Who is signed in to each coding harness, with their subscription quota.
    pub vault: Loadable<VaultSummary>,
    pub vault_ui: VaultUi,
    pub vault_fetched_ms: Option<i64>,
    pub vault_generation: u64,
    pub sign_in_generation: u64,
    /// How long between looks at a sign-in that finishes by itself.
    pub sign_in_poll: std::time::Duration,
    /// The menu bar's popover, where there is one, and what it was last told.
    pub menubar: Option<MenuBarSink>,
    pub menubar_last: String,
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
    /// Settings / user menu asked whether to really disconnect.
    pub confirm_sign_out: bool,

    /// Tool calls waiting for a decision, and the ones whose answer is on its way.
    pub approvals: Loadable<Vec<Approval>>,
    pub deciding: HashSet<String>,
    /// Every approval seen so far, so a desktop notification is made once for each.
    pub seen_approvals: HashSet<String>,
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
    /// Whether the window is the one the person is looking at.
    pub focused: bool,
    pub clipboard_image: ClipboardImage,
    pub file_picker: FilePicker,
    pub uploads: UploadState,
    pub notifier: Notifier,
    pub launch_at_login: bool,
    /// Text a Copy button asked for, taken by the next frame (which has the `Tx` to copy with).
    pub pending_copy: Option<String>,
    /// Spawner for detaching a tab into a new Pim window.
    pub detach_spawner: DetachSpawner,
    /// The New Tab screen's prompt bar.
    pub new_tab: NewTabPrompt,
    /// Whether the left Arc sidebar is expanded.
    pub sidebar_open: bool,
    /// Full-window image inspector overlay opened by clicking any inline chat image.
    pub lightbox: Option<ImageLightbox>,
    /// Whether the Canvas card is expanded to full width (hiding the chat split).
    pub canvas_expanded: bool,
    /// Files open in the Canvas, and the one showing.
    pub canvas_tabs: Vec<String>,
    pub canvas_active: Option<String>,
    pub canvas_titles: HashMap<String, String>,
    /// Instant in-memory cache of loaded workspace files so switching Canvas tabs is 0ms with no Loading flash.
    pub canvas_file_cache: HashMap<String, CachedCanvasFile>,
    /// Listing of OpenUI apps in /workspace/apps for the Apps tab.
    pub apps_entries: Loadable<Vec<FileEntry>>,
    /// Parsed metadata (@title, @subtitle, @author, @theme, @banner) for OpenUI apps.
    pub apps_meta: HashMap<String, crate::pim_openui::OpenUiMeta>,
    /// True when the active Canvas app was opened standalone from the Apps tab (PiP offers New Chat with author).
    pub standalone_canvas: bool,
    /// Continuous 0..1 rotation phase for the native loading spinner.
    pub spin_phase: f32,
    /// Whether the transcript is near the oldest loaded turn, so the page before it is wanted.
    pub transcript_top: bool,
    /// Max sidebar chat rows rendered per frame (expands via Show more).
    pub sidebar_limit: usize,
    /// The sidebar's Done view (`done.rs`).
    pub done_view: DoneView,
    /// A phone or tablet: touch targets, the platform's pickers, and nothing a computer alone can do.
    pub mobile: bool,
    /// The compact layout's sidebar drawer is out.
    pub drawer_open: bool,
    /// Safe-area insets and keyboard height that headless phone scenes draw in place of the window's own.
    pub preview_insets: Option<([f32; 4], f32)>,
}

impl HostState for Pim {
    fn openui(&mut self) -> &mut OpenUiState {
        self.ui.live()
    }
    fn openui_ref(&self) -> &OpenUiState {
        self.ui.live_ref()
    }
}

fn default_detach_spawner() -> DetachSpawner {
    Arc::new(|args: &[String]| {
        let exe = std::env::current_exe().map_err(|e| format!("Could not locate Pim binary: {e}"))?;
        std::process::Command::new(exe).args(args).spawn().map(|_| ()).map_err(|e| format!("Could not open new window: {e}"))
    })
}

impl Pim {
    pub fn new(config_dir: PathBuf, store: Arc<dyn CredentialStore>) -> Pim {
        let prefs = Prefs::load(&config_dir);
        let server = prefs.server.clone().unwrap_or_default();
        let wallpaper_path = match &prefs.wallpaper {
            Wallpaper::CustomImage(path) => path.clone(),
            _ => String::new(),
        };
        Pim {
            web_view: NativeView::new(),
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
            model_providers: ModelProviders::default(),
            default_model: None,
            tabs: TabStrip::new(),
            launch_tab: None,
            popover: None,
            customize_scope: CustomizeScope::Global,
            wallpaper_input: line(&wallpaper_path),
            chat: None,
            trees: HashMap::new(),
            reply_mode: None,
            pip: PipState::new(),
            session_context: None,
            context_of: None,
            meta_asked: None,
            meta_seq: 0,
            session_cost: None,
            mcp_servers: Loadable::default(),
            mcp_page: McpPage::default(),
            composer: TextEdit::new(""),
            pasted_images: Vec::new(),
            composer_files: Vec::new(),
            pending_model: None,
            pending_thinking: None,
            menu: None,
            expanded: Default::default(),
            activity_choices: HashMap::new(),
            open_calls: HashSet::new(),
            panel_scrolls: HashMap::new(),
            ui_seen: Default::default(),
            canvas: Canvas { dir: FILES_ROOT.to_string(), entries: Loadable::default(), file: None, inline_ui_key: None, inline_ui_title: None },
            pending_canvas: HashMap::new(),
            auto_opened_canvas: HashSet::new(),
            watched_files: HashSet::new(),
            outposts: Loadable::default(),
            outpost: OutpostPanel::new(),
            coding: Loadable::default(),
            coding_in_flight: false,
            coding_again: false,
            coding_archived: false,
            coding_archive: Loadable::default(),
            vault: Loadable::default(),
            vault_ui: VaultUi::default(),
            vault_fetched_ms: None,
            vault_generation: 0,
            sign_in_generation: 0,
            sign_in_poll: std::time::Duration::from_secs(3),
            menubar: None,
            menubar_last: String::new(),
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
            focused: true,
            clipboard_image: Arc::new(crate::notify::clipboard_image_png),
            file_picker: Arc::new(crate::notify::pick_files),
            uploads: UploadState::default(),
            notifier: Arc::new(|_, _, _| {}),
            launch_at_login: false,
            pending_copy: None,
            detach_spawner: default_detach_spawner(),
            new_tab: NewTabPrompt::new(),
            sidebar_open: true,
            lightbox: None,
            canvas_expanded: false,
            canvas_tabs: Vec::new(),
            canvas_active: None,
            canvas_titles: HashMap::new(),
            canvas_file_cache: HashMap::new(),
            apps_entries: Loadable::default(),
            apps_meta: HashMap::new(),
            standalone_canvas: false,
            spin_phase: 0.0,
            transcript_top: false,
            sidebar_limit: 36,
            done_view: DoneView::default(),
            mobile: cfg!(mobile),
            drawer_open: false,
            preview_insets: None,
        }
    }

    /// Now, in milliseconds since the epoch.
    pub fn now(&self) -> i64 {
        self.now_ms.unwrap_or_else(|| std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0))
    }

    /// The resolved Global + Per-Agent theme for the currently active tab.
    pub fn resolved_theme(&self) -> ResolvedTheme {
        let agent_id = self.active_tab_agent_id();
        self.prefs.resolve_theme(agent_id.as_deref())
    }

    pub fn tokens(&self) -> Tokens {
        Tokens::resolve(&self.resolved_theme())
    }

    pub fn save_prefs(&self) {
        self.prefs.save(&self.config_dir);
    }

    /// Active tab's chat ID if it is a saved `Chat` tab.
    pub fn active_chat_id(&self) -> Option<&str> {
        match &self.tabs.active_tab().kind {
            TabKind::Chat { chat_id } => Some(chat_id.as_str()),
            _ => None,
        }
    }

    /// Active tab's page kind if it is a `Page` tab.
    pub fn active_page(&self) -> Option<PageKind> {
        match &self.tabs.active_tab().kind {
            TabKind::Page(p) => Some(*p),
            _ => None,
        }
    }

    /// Active tab's agent ID (for per-agent Customize overrides and badges).
    pub fn active_tab_agent_id(&self) -> Option<String> {
        match &self.tabs.active_tab().kind {
            TabKind::Chat { chat_id } => self.session(chat_id).and_then(|s| s.agent.as_ref()).map(|a| a.id.clone()),
            TabKind::NewChat { agent_id } => agent_id.clone().or_else(|| self.agents.iter().find(|a| a.default).map(|a| a.id.clone())),
            _ => None,
        }
    }

    /// Whether the active tab has full-bleed Canvas open.
    pub fn canvas_open(&self) -> bool {
        self.tabs.active_tab().canvas_open
    }

    /// Returns the `ConversationTree` for the active chat tab if any.
    pub fn active_tree(&self) -> Option<&ConversationTree> {
        let id = self.active_chat_id()?;
        self.trees.get(id)
    }

    pub fn active_tree_mut(&mut self) -> Option<&mut ConversationTree> {
        let id = self.active_chat_id()?.to_string();
        Some(self.trees.entry(id.clone()).or_insert_with(|| ConversationTree::new(id)))
    }

    /// Whether an activity of the active chat shows its steps.
    pub fn activity_open(&self, activity: &ActivitySummary) -> bool {
        let chat = self.active_chat_id().unwrap_or_default();
        self.activity_choices.get(&(chat.to_string(), activity.id.clone())).copied().unwrap_or(activity.running)
    }

    /// Opens or closes an activity of the active chat, and keeps it so as the run goes on. The run is not touched.
    pub fn set_activity_open(&mut self, id: &str, open: bool) {
        let chat = self.active_chat_id().unwrap_or_default().to_string();
        self.activity_choices.insert((chat, id.to_string()), open);
    }

    fn call_key(&self, activity: &str, call: &str) -> (String, String, String) {
        (self.active_chat_id().unwrap_or_default().to_string(), activity.to_string(), call.to_string())
    }

    /// Whether a Code Mode call of the active chat shows its script and result. Closed until opened.
    pub fn call_open(&self, activity: &str, call: &str) -> bool {
        self.open_calls.contains(&self.call_key(activity, call))
    }

    pub fn set_call_open(&mut self, activity: &str, call: &str, open: bool) {
        let key = self.call_key(activity, call);
        if open {
            self.open_calls.insert(key);
        } else {
            self.open_calls.remove(&key);
        }
    }

    /// A script or result panel reports where it is scrolled to. One built again reports that nothing has moved it:
    /// it is put back where it was.
    pub fn panel_scrolled(&mut self, panel: &str, at: ScrollPos, tx: &mut Tx) {
        let key = (self.active_chat_id().unwrap_or_default().to_string(), panel.to_string());
        if at.source != ScrollSource::None {
            self.panel_scrolls.insert(key, at.offset[1]);
        } else if at.offset[1] == 0.0
            && let Some(&y) = self.panel_scrolls.get(&key)
        {
            tx.scroll_to_y(panel, y);
        }
        tx.live_only();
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
        if self.account.is_none() {
            self.refresh_account();
        }
        self.refresh_agents_and_models();
        self.load_approvals();
        self.load_notifications();
        self.load_mcp_servers();
        self.load_apps();
        self.load_coding();
        self.load_vault();
        if let Some(kind) = self.launch_tab.take() {
            self.open_tab_kind(kind);
        }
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

    /// What went wrong: for a refused token the sign-in screen, for anything else a toast over the window.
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

    pub fn refresh_agents_and_models(&mut self) {
        self.load_agents();
        self.run(
            |c| c.models(),
            |s, models, _| {
                s.model_providers = models.model_providers();
                s.models = models.choices;
                s.default_model = Some(models.model);
            },
        );
    }

    /// What the context and cost of the active chat depend on.
    fn meta_key(&self, chat_id: &str) -> MetaKey {
        let session = self.session(chat_id);
        MetaKey {
            chat: chat_id.to_string(),
            tokens: session.and_then(|s| s.context_tokens),
            context_model: session.and_then(|s| s.context_model.clone()),
            model: self.effective_model().map(|m| ModelRef { provider: m.provider, id: m.id }),
            busy: session.is_some_and(|s| s.busy),
            compacting: session.is_some_and(|s| s.compacting),
        }
    }

    /// Asks for the active chat's context and cost again when its size, model or run changed since they were last asked for.
    pub fn refresh_session_meta(&mut self) {
        let Some(chat_id) = self.active_chat_id().map(str::to_string) else { return };
        if self.meta_asked.as_ref() != Some(&self.meta_key(&chat_id)) {
            self.load_session_meta(&chat_id);
        }
    }

    pub fn load_session_meta(&mut self, chat_id: &str) {
        if self.conn.is_none() {
            return;
        }
        let key = self.meta_key(chat_id);
        let tokens = key.tokens;
        self.meta_asked = Some(key);
        self.meta_seq += 1;
        let seq = self.meta_seq;
        let cid_ctx = chat_id.to_string();
        let cid_ctx_done = chat_id.to_string();
        self.run_with(
            move |c| c.session_context(&cid_ctx),
            move |s, ctx, _| {
                if s.meta_seq == seq && s.active_chat_id() == Some(cid_ctx_done.as_str()) {
                    s.session_context = ctx;
                    s.context_of = Some((cid_ctx_done, tokens));
                }
            },
            |_, _, _| {},
        );
        let cid_cost = chat_id.to_string();
        let cid_cost_done = chat_id.to_string();
        self.run_with(
            move |c| c.session_cost(&cid_cost),
            move |s, cost, _| {
                if s.meta_seq == seq && s.active_chat_id() == Some(cid_cost_done.as_str()) {
                    s.session_cost = Some(cost);
                }
            },
            |_, _, _| {},
        );
    }

    /// Drops what is held about a chat's context and cost.
    fn forget_session_meta(&mut self) {
        self.session_context = None;
        self.context_of = None;
        self.session_cost = None;
        self.meta_asked = None;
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
        self.trees.clear();
        self.activity_choices.clear();
        self.open_calls.clear();
        self.panel_scrolls.clear();
        self.tabs = TabStrip::new();
        self.popover = None;
        self.reply_mode = None;
        self.forget_attachments();
        self.forget_session_meta();
        self.mcp_servers = Loadable::default();
        self.mcp_page.reset();
        self.agents.clear();
        self.models.clear();
        self.model_providers = ModelProviders::default();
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
        self.done_view = DoneView::default();
        self.images = ImageCache::default();
        self.palette = None;
        self.canvas.file = None;
        self.canvas.inline_ui_key = None;
        self.canvas.inline_ui_title = None;
        self.canvas.entries = Loadable::default();
        self.pending_canvas.clear();
        self.auto_opened_canvas.clear();
        self.watched_files.clear();
        self.ui = UiHost::new();
        self.status = LiveStatus::Offline;
        self.socket_up = false;
        self.auth = AuthForm::new(self.prefs.server.as_deref().unwrap_or(""));
        self.auth.error = reason;
        self.phase = Phase::SignedOut;
        self.clear_vault();
        self.publish_menubar();
    }

    /// Takes what Live and the loads told since the last frame.
    pub fn drain(&mut self, tx: &mut Tx) {
        let Some(rx) = self.events.as_ref() else { return };
        let events: Vec<Event> = rx.try_iter().collect();
        for event in events {
            match event {
                Event::Status(s) => self.status = s,
                Event::Connection(up) => {
                    let reconnected = up && !self.socket_up;
                    self.socket_up = up;
                    if up {
                        self.rewatch_files();
                    }
                    // Coding notices sent while the socket was down are gone.
                    if reconnected {
                        self.load_coding();
                        if self.done_view.error.is_some() {
                            self.load_done();
                        }
                        // A request made while the connection was down may have failed.
                        self.meta_asked = None;
                    }
                }
                Event::Sidebar(s) => {
                    self.alert_new_replies(&s);
                    self.sidebar = s;
                }
                Event::SidebarReloaded => {
                    if self.done_view.open {
                        self.restart_done();
                    }
                }
                Event::DonePage { token, next_after } => self.done_page_arrived(token, next_after),
                Event::Chat(c) => {
                    // A page tab leaves the chat followed and held, so what arrives meanwhile is taken in: coming back
                    // asks for nothing again.
                    let on_screen = self.active_chat_id() == Some(c.id.as_str());
                    if on_screen || self.chat.as_ref().is_some_and(|held| held.id == c.id) {
                        let tree = self.trees.entry(c.id.clone()).or_insert_with(|| ConversationTree::new(&c.id));
                        let turns_before = tree.active_path().len();
                        tree.sync_from_chat(&c);
                        let turns = tree.active_path().len();
                        let waited = self.chat.as_ref().is_some_and(|held| held.id == c.id && held.earlier != Earlier::Idle);
                        let auto_open =
                            if on_screen && !self.canvas_open() { pim_client::transcript::latest_canvas_open_in_messages(&c.messages) } else { None };
                        let chat_id = c.id.clone();
                        self.chat = Some(c);
                        self.sync_ui_blocks();
                        // A page with nothing to draw, such as one of tool calls only, moves no row, so the list has
                        // nothing to report: the one before it is asked for here.
                        if on_screen && (turns == 0 || (waited && turns == turns_before && self.transcript_top)) {
                            self.reach_earlier();
                        }
                        if let Some((msg_id, path)) = auto_open
                            && self.auto_opened_canvas.insert(format!("{chat_id}:{msg_id}"))
                        {
                            self.open_file(&path);
                        }
                    }
                }
                Event::Notice { kind, data } => {
                    self.handle_notice(&kind, &data, tx);
                }
                Event::Unauthorized => {
                    self.sign_out(Some("Your session ended. Connect again with a token.".into()));
                    return;
                }
                Event::Error(e) => self.say(e),
            }
        }
        self.refresh_session_meta();
        tx.instant();
    }

    /// Handles one LiveSocket notice (used both by [`Pim::drain`] and directly in tests).
    pub fn handle_notice(&mut self, kind: &str, data: &serde_json::Value, tx: &mut Tx) {
        if kind == "coding" || kind == "coding.summary" {
            // The sidebar and the menu bar show threads wherever the person is.
            self.load_coding();
            if self.active_page() == Some(PageKind::Coding) && self.coding_ui.selected.is_some() {
                self.reload_thread();
            }
        }
        // A computer was paired or removed, came online or went offline.
        if kind == "computer" && self.outposts.data.is_some() {
            self.load_outposts();
        }
        if kind == "approval" {
            self.approval_arrived(data);
        }
        if kind == "notification" {
            self.load_notifications();
        }
        if kind == "file_changed" {
            self.load_files();
            if let Some(changed_path) = data.get("path").and_then(|v| v.as_str())
                && let Some(file) = self.canvas.file.as_ref()
            {
                let open_path = file.path.clone();
                let open_key = file.key();
                let open_kind = file.kind;
                let can_reload_file = !file.dirty() && !file.editing && open_kind != FileKind2::Image;
                if open_path == changed_path && can_reload_file {
                    self.open_file(&open_path);
                } else if open_kind == FileKind2::OpenUi && self.ui.doc_uses_path(&open_key, changed_path) {
                    self.ui.reload_doc(&open_key);
                    self.act_on_ui(tx);
                }
            }
        }
        if kind == "file_resync" {
            self.rewatch_files();
            self.load_files();
        }
        if let Some(canvas_notice) = parse_canvas_notice(kind, data) {
            self.handle_canvas_notice(canvas_notice, tx);
        }
    }

    pub(crate) fn handle_canvas_notice(&mut self, notice: CanvasNotice, tx: &mut Tx) {
        match notice {
            CanvasNotice::OpenFile { session, path, .. } => {
                let for_active = session.is_none() || session.as_deref() == self.active_chat_id();
                if for_active {
                    self.open_file(&path);
                } else if let Some(chat_id) = session {
                    self.pending_canvas.insert(chat_id, path);
                }
            }
            CanvasNotice::OpenApp { session, app_id, document } => {
                let for_active = session.is_none() || session.as_deref() == self.active_chat_id();
                if !for_active {
                    if let Some(chat_id) = session {
                        let target = match document {
                            Some(doc) => format!("/computer-apps/{app_id}?document={doc}"),
                            None => format!("/computer-apps/{app_id}"),
                        };
                        self.pending_canvas.insert(chat_id, target);
                    }
                    return;
                }
                self.open_computer_app(&app_id, document);
            }
            CanvasNotice::OpenBrowser { url } => {
                self.open_link(&url, tx);
            }
            CanvasNotice::Query { session, request, .. } => {
                if self.active_chat_id() != Some(session.as_str()) {
                    return;
                }
                let (tabs, active) = match &self.canvas.file {
                    Some(file) if self.canvas_open() => (vec![serde_json::json!({ "path": file.path, "dirty": file.dirty() })], Some(file.path.clone())),
                    _ => (Vec::new(), None),
                };
                if let Some(conn) = &self.conn {
                    conn.engine.say(
                        "canvas_answer",
                        Some(serde_json::json!({
                            "request": request,
                            "tabs": tabs,
                            "active": active,
                            "selection": serde_json::Value::Null,
                        })),
                    );
                }
            }
        }
    }

    pub fn watch_file(&mut self, path: &str) {
        if self.watched_files.insert(path.to_string())
            && let Some(conn) = &self.conn
        {
            conn.engine.say("watch_file", Some(serde_json::json!({ "path": path })));
        }
    }

    fn rewatch_files(&self) {
        if let Some(conn) = &self.conn {
            for path in &self.watched_files {
                conn.engine.say("watch_file", Some(serde_json::json!({ "path": path })));
            }
        }
    }

    // ---- tabs & navigation ----

    /// Activates whatever tab is now selected in `self.tabs` (syncs Live follow, page loads, Reply Mode).
    pub fn sync_active_tab(&mut self) {
        self.popover = None;
        self.menu = None;
        self.pending_model = None;
        self.pending_thinking = None;
        if let Some(conn) = &self.conn {
            let chats = self.tabs.tabs.iter().filter_map(|t| match &t.kind {
                TabKind::Chat { chat_id } => Some(chat_id.clone()),
                _ => None,
            });
            conn.engine.hold(chats.collect());
        }
        match self.tabs.active_tab().kind.clone() {
            TabKind::NewTab => {
                self.chat = None;
                self.reply_mode = None;
                self.forget_session_meta();
                if let Some(conn) = &self.conn {
                    conn.engine.follow(None, true);
                }
            }
            TabKind::NewChat { .. } => {
                self.chat = None;
                self.forget_session_meta();
                self.reply_mode = Some(ReplyMode::targeting(None, 1));
                self.composer.focused = true;
                if let Some(conn) = &self.conn {
                    conn.engine.follow(None, true);
                }
            }
            TabKind::Chat { chat_id } => {
                self.reply_mode = None;
                if self.chat.as_ref().is_none_or(|c| c.id != chat_id) {
                    self.chat = None;
                    self.forget_session_meta();
                }
                if let Some(conn) = &self.conn {
                    conn.engine.follow(Some(&chat_id), true);
                }
                if self.session(&chat_id).is_some_and(|s| s.unread) {
                    let id = chat_id.clone();
                    self.run_with(move |c| c.mark_read(&id), |_, _, _| {}, |_, _, _| {});
                }
                self.load_session_meta(&chat_id);
                if let Some(path) = self.pending_canvas.remove(&chat_id) {
                    self.open_file(&path);
                }
            }
            TabKind::Page(page) => {
                self.reply_mode = None;
                match page {
                    PageKind::Agents => self.refresh_agents_and_models(),
                    PageKind::Mcp => self.load_mcp(),
                    PageKind::Triggers => self.load_triggers(),
                    PageKind::Memory => self.load_memory(),
                    PageKind::Notifications => self.load_notifications(),
                    PageKind::Outpost => self.load_outposts(),
                    PageKind::Approvals => {
                        if self.approvals.data.is_none() {
                            self.load_approvals();
                        }
                    }
                    PageKind::Apps => self.load_apps(),
            PageKind::Coding => {
                        self.load_coding();
                        self.load_vault();
                        self.load_outposts();
                    }
                    PageKind::Files => self.load_files(),
                    PageKind::Settings => {}
                }
            }
        }
    }

    pub fn open_tab_kind(&mut self, kind: TabKind) {
        match kind {
            TabKind::NewTab => {
                self.tabs.open_new_tab();
                self.sync_active_tab();
            }
            TabKind::NewChat { agent_id } => self.new_chat(agent_id),
            TabKind::Chat { chat_id } => self.open_chat(&chat_id),
            TabKind::Page(page) => self.open_page(page),
        }
    }

    pub fn open_new_tab(&mut self) {
        self.standalone_canvas = false;
        self.tabs.open_new_tab();
        self.tabs.active_tab_mut().canvas_open = false;
        self.sync_active_tab();
    }

    pub fn select_tab(&mut self, id: u64) {
        if self.tabs.select_id(id) {
            self.sync_active_tab();
        }
    }

    pub fn select_tab_shortcut(&mut self, digit: u8) {
        if self.tabs.select_shortcut(digit) {
            self.sync_active_tab();
        }
    }

    pub fn cycle_tabs(&mut self, delta: isize) {
        self.tabs.cycle(delta);
        self.sync_active_tab();
    }

    pub fn close_tab(&mut self, id: u64) {
        self.tabs.close_tab(id);
        self.sync_active_tab();
    }

    pub fn close_active_tab(&mut self) {
        self.tabs.close_active();
        self.sync_active_tab();
    }

    pub fn move_tab(&mut self, from: usize, to: usize) {
        self.tabs.move_tab(from, to);
    }

    /// Detaches a tab into a new Pim window spawned with `--chat <id>` / `--tab <spec>`.
    pub fn detach_tab(&mut self, id: u64) {
        let Some(tab) = self.tabs.tabs.iter().find(|t| t.id == id) else { return };
        let args = tab.kind.to_cli_args();
        match (self.detach_spawner)(&args) {
            Ok(()) => {
                self.tabs.close_tab(id);
                self.sync_active_tab();
                self.say("Opened tab in a new window");
            }
            Err(err) => self.say(err),
        }
    }

    pub fn open_chat(&mut self, id: &str) {
        self.drawer_open = false;
        self.standalone_canvas = false;
        self.tabs.open_chat(id);
        self.sync_active_tab();
    }

    pub fn new_chat(&mut self, agent: Option<String>) {
        self.drawer_open = false;
        self.standalone_canvas = false;
        if agent.is_some() {
            self.new_tab.agent = agent;
        } else if self.new_tab.agent.is_none() {
            self.new_tab.agent = self.agents.iter().find(|a| a.default).or(self.agents.first()).map(|a| a.id.clone());
        }
        self.tabs.open_new_tab();
        self.tabs.active_tab_mut().canvas_open = false;
        self.sync_active_tab();
    }

    pub fn open_page(&mut self, page: PageKind) {
        self.drawer_open = false;
        self.standalone_canvas = false;
        self.tabs.open_page(page);
        self.tabs.active_tab_mut().canvas_open = false;
        self.sync_active_tab();
    }

    /// Chats with an unread reply, newest first: what the header Bell lists. Done chats and the chat being read are not
    /// listed, since there is nothing to come back to.
    pub fn unread_chats(&self) -> Vec<&Session> {
        let reading = self.active_chat_id();
        let mut chats: Vec<&Session> = self.sidebar.sessions.iter().filter(|c| c.unread && !c.done && Some(c.id.as_str()) != reading).collect();
        chats.sort_by_key(|c| std::cmp::Reverse(c.updated_at));
        chats
    }

    /// Opens (or focuses) an unread chat as a tab and marks it read, in the list at once and on the server.
    pub fn open_unread_chat(&mut self, id: &str) {
        self.popover = None;
        if let Some(chat) = Arc::make_mut(&mut self.sidebar).sessions.iter_mut().find(|c| c.id == id) {
            chat.unread = false;
        }
        self.open_chat(id);
    }

    /// The agent the New Tab prompt bar sends to: the one picked, else the default, else the first.
    pub fn new_tab_agent(&self) -> Option<&Agent> {
        self.new_tab
            .agent
            .as_ref()
            .and_then(|id| self.agents.iter().find(|a| a.id == *id))
            .or_else(|| self.agents.iter().find(|a| a.default))
            .or(self.agents.first())
    }

    pub fn set_new_tab_agent(&mut self, agent_id: String) {
        self.new_tab.agent = Some(agent_id);
        self.popover = None;
    }

    /// Starts a chat with what the New Tab prompt bar holds, right in that tab: the tab becomes the new chat once it exists.
    pub fn send_new_tab(&mut self, tx: &mut Tx) {
        let raw = self.new_tab.input.text.trim().to_string();
        let empty = raw.is_empty() && self.new_tab.files.is_empty() && self.new_tab.pasted_images.is_empty();
        if empty || self.conn.is_none() || !self.tabs.active_tab().kind.is_new_tab() {
            return;
        }
        let Some(agent) = self.new_tab_agent().map(|a| a.id.clone()) else { return };
        if !self.attachments_ready(AttachTarget::NewTab) {
            return;
        }
        let (text, images) = self.message_with_attachments(AttachTarget::NewTab, raw);
        let tab_id = self.tabs.active_tab().id;
        self.new_tab.input.clear();
        self.new_tab.files.clear();
        self.new_tab.pasted_images.clear();
        self.menu = None;
        let (model, thinking) = (self.pending_model.take(), self.pending_thinking.take());
        tx.instant();
        let operation = uuid::Uuid::new_v4().to_string();
        self.run(
            move |c| {
                let id = c.create_chat(Some(agent.as_str()), None)?.id;
                apply_overrides(&c, &id, model.as_ref(), thinking.as_deref())?;
                c.send_message_with_images(&id, &text, &images, &operation, false)?;
                Ok(id)
            },
            move |s, id, _| {
                if s.tabs.promote_tab(tab_id, &id) {
                    if s.tabs.active_tab().id == tab_id {
                        s.sync_active_tab();
                    }
                } else {
                    s.open_chat(&id);
                }
            },
        );
    }

    /// The window gained or lost focus. Coming back checks the Live socket at once: it may have died unnoticed while the
    /// computer slept or changed networks, and what arrived since is then caught up.
    pub fn set_focused(&mut self, focused: bool) {
        if focused
            && !self.focused
            && let Some(conn) = &self.conn
        {
            conn.engine.probe();
        }
        // A sign-in finishes in the browser.
        if focused && !self.focused && self.active_page() == Some(PageKind::Mcp) {
            self.load_mcp_servers();
        }
        self.focused = focused;
    }

    /// Reads an image from the OS clipboard and attaches it to the active prompt (New Tab or chat composer). `false`
    /// when nothing was attached, so that the paste goes on to the text field.
    pub fn paste_image_if_available(&mut self) -> bool {
        let on_new_tab = self.tabs.active_tab().kind.is_new_tab();
        let on_chat = matches!(self.tabs.active_tab().kind, TabKind::Chat { .. } | TabKind::NewChat { .. });
        if !on_new_tab && !on_chat {
            return false;
        }
        let attached = if on_new_tab { self.new_tab.pasted_images.len() } else { self.pasted_images.len() };
        if attached >= MAX_PASTED_IMAGES {
            return false;
        }
        let Some(png) = (self.clipboard_image)() else { return false };
        let Ok(decoded) = image::load_from_memory(&png) else { return false };
        let rgba = decoded.to_rgba8();
        let (w, h) = rgba.dimensions();
        if w == 0 || h == 0 {
            return false;
        }
        let pixels = rune::Pixels::from_rgba(w, h, rgba.into_raw());
        let b64 = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &png);
        let item = PastedImage { base64: b64, mime_type: "image/png".into(), pixels, width: w, height: h };
        if on_new_tab {
            self.new_tab.pasted_images.push(item);
        } else {
            self.pasted_images.push(item);
        }
        true
    }

    pub fn remove_pasted_image(&mut self, index: usize) {
        if index < self.pasted_images.len() {
            self.pasted_images.remove(index);
        }
    }

    pub fn remove_new_tab_pasted_image(&mut self, index: usize) {
        if index < self.new_tab.pasted_images.len() {
            self.new_tab.pasted_images.remove(index);
        }
    }

    pub fn toggle_popover(&mut self, pop: Popover) {
        if self.popover == Some(pop) {
            self.popover = None;
            return;
        }
        self.popover = Some(pop);
        self.menu = None;
        match pop {
            Popover::Outposts => {
                // Read on each opening: a computer may have gone while this app was not hearing Pim's notices.
                self.load_outposts();
                if self.mcp_servers.data.is_none() {
                    self.load_mcp_servers();
                }
            }
            Popover::Context | Popover::SessionInfo => {
                if let Some(chat_id) = self.active_chat_id().map(str::to_string) {
                    self.load_session_meta(&chat_id);
                }
            }
            Popover::Customize => {
                // Default to Global; if an agent is active, user can toggle to This Agent.
                if let CustomizeScope::Agent(ref id) = self.customize_scope
                    && self.active_tab_agent_id().as_deref() != Some(id.as_str())
                {
                    self.customize_scope = CustomizeScope::Global;
                }
                if let Wallpaper::CustomImage(path) = &self.prefs.wallpaper {
                    self.wallpaper_input.replace_text(path);
                }
            }
            Popover::Minimap | Popover::UserMenu | Popover::Unread | Popover::NewTabAgent => {}
        }
    }

    pub fn close_popover(&mut self) {
        self.popover = None;
        self.confirm_sign_out = false;
    }

    // ---- chats, Reply Mode, Forking, Compaction ----

    pub fn session(&self, id: &str) -> Option<&Session> {
        self.sidebar.session(id)
    }

    pub fn agent_of(&self, chat: &str) -> Option<&Agent> {
        let id = &self.session(chat)?.agent.as_ref()?.id;
        self.agents.iter().find(|a| a.id == *id)
    }

    /// The agent the open chat, or the new one, talks with.
    pub fn current_agent(&self) -> Option<&Agent> {
        match &self.tabs.active_tab().kind {
            TabKind::Chat { chat_id } => self.agent_of(chat_id).or_else(|| self.agents.iter().find(|a| a.default)),
            TabKind::NewChat { agent_id } => {
                agent_id.as_ref().and_then(|id| self.agents.iter().find(|a| a.id == *id)).or_else(|| self.agents.iter().find(|a| a.default))
            }
            _ => self.agents.iter().find(|a| a.default).or(self.agents.first()),
        }
    }

    pub fn set_new_chat_agent(&mut self, agent_id: String) {
        if let TabKind::NewChat { agent_id: slot } = &mut self.tabs.active_tab_mut().kind {
            *slot = Some(agent_id);
        }
    }

    /// The model the next message runs on: the one chosen in the composer, else the chat's own, its agent's, or the default.
    pub fn effective_model(&self) -> Option<ModelInfo> {
        let find = |m: &ModelRef| self.models.iter().find(|c| c.provider == m.provider && c.id == m.id).cloned();
        let chosen = self.pending_model.as_ref().and_then(find);
        let chats = || match &self.tabs.active_tab().kind {
            TabKind::Chat { chat_id } => {
                self.session(chat_id).and_then(|s| s.model.as_ref()).map(|m| m.model.clone()).and_then(|m| find(&ModelRef { provider: m.provider, id: m.id }))
            }
            _ => None,
        };
        let agents = || self.current_agent().and_then(|a| a.model.as_ref()).and_then(find);
        chosen
            .or_else(chats)
            .or_else(agents)
            .or_else(|| self.default_model.clone().map(|m| find(&ModelRef { provider: m.provider.clone(), id: m.id.clone() }).unwrap_or(m)))
    }

    /// A model's name, with its provider when the name alone would not say which it is.
    pub fn model_title(&self, model: &ModelInfo) -> String {
        self.model_providers.title(model, &self.models)
    }

    /// The choices of a model picker, each saying who serves it.
    pub fn model_options(&self) -> Vec<rune_kit::SelectOption> {
        self.models.iter().map(|m| rune_kit::SelectOption::new(format!("{}|{}", m.provider, m.id), self.model_providers.label(m))).collect()
    }

    pub fn effective_thinking(&self) -> Option<String> {
        let model = self.effective_model()?;
        let chosen = self.pending_thinking.clone().or_else(|| match &self.tabs.active_tab().kind {
            TabKind::Chat { chat_id } => self.session(chat_id).and_then(|s| s.thinking_level.clone()),
            _ => None,
        });
        thinking_level_for(&model.thinking_levels, chosen.as_deref())
    }

    /// Opens 50/50 Reply Mode targeting `node_id` (or the latest assistant message when `None`).
    pub fn enter_reply_mode(&mut self, node_id: Option<String>, turn: Option<usize>) {
        self.popover = None;
        let (target_id, target_turn) = match (node_id, turn) {
            (Some(id), Some(t)) => (Some(id), t),
            (Some(id), None) => {
                let t = self.active_tree().and_then(|tr| tr.nodes.get(&id)).map(|n| n.turn_index).unwrap_or(1);
                (Some(id), t)
            }
            (None, _) => {
                if let Some((id, t)) = self.active_tree().and_then(|tr| tr.active_leaf_target()) {
                    (Some(id), t)
                } else {
                    (None, 1)
                }
            }
        };
        self.reply_mode = Some(ReplyMode::targeting(target_id, target_turn));
        self.composer.focused = true;
    }

    pub fn exit_reply_mode(&mut self) {
        self.reply_mode = None;
        self.menu = None;
    }

    /// Sends what is in the composer linearly (no UI forks).
    pub fn send(&mut self, tx: &mut Tx) {
        let raw_text = self.composer.text.trim().to_string();
        let empty = raw_text.is_empty() && self.composer_files.is_empty() && self.pasted_images.is_empty();
        if empty || self.conn.is_none() || !self.attachments_ready(AttachTarget::Composer) {
            return;
        }
        let (text, images) = self.message_with_attachments(AttachTarget::Composer, raw_text);
        self.composer.clear();
        self.composer_files.clear();
        self.pasted_images.clear();
        self.reply_mode = None;
        self.menu = None;
        tx.instant();

        let (model, thinking) = (self.pending_model.take(), self.pending_thinking.take());
        let operation = uuid::Uuid::new_v4().to_string();
        match self.tabs.active_tab().kind.clone() {
            TabKind::Chat { chat_id } => {
                self.post_message_with_images(chat_id, text, images, operation, model, thinking);
            }
            TabKind::NewChat { .. } => {
                let agent = self.current_agent().map(|a| a.id.clone());
                self.run(
                    move |c| {
                        let id = c.create_chat(agent.as_deref(), None)?.id;
                        apply_overrides(&c, &id, model.as_ref(), thinking.as_deref())?;
                        c.send_message_with_images(&id, &text, &images, &operation, false)?;
                        Ok(id)
                    },
                    |s, id, _| {
                        s.tabs.promote_active_new_chat(&id);
                        s.sync_active_tab();
                    },
                );
            }
            _ => {}
        }
    }

    /// Sends a quick message directly from the PiP chat popup input.
    pub fn send_pip(&mut self, tx: &mut Tx) {
        let text = self.pip.input.text.trim().to_string();
        if text.is_empty() || self.conn.is_none() {
            return;
        }
        self.pip.input.clear();
        tx.instant();
        if let Some(chat_id) = self.active_chat_id().map(str::to_string) {
            self.post_message(chat_id, text, uuid::Uuid::new_v4().to_string(), None, None);
        }
    }

    /// Retries a specific assistant message in place on the server (linear, no UI forks).
    pub fn retry_message(&mut self, message_id: &str) {
        let Some(chat_id) = self.active_chat_id().map(str::to_string) else { return };
        let target_user_id = self.trees.get(&chat_id).and_then(|t| t.nodes.get(message_id)).and_then(|n| match n.kind {
            crate::tree::NodeKind::User { .. } => Some(n.id.clone()),
            _ => n.parent_id.clone(),
        });
        if let Some(user_id) = target_user_id {
            let cid = chat_id.clone();
            self.run_with(move |c| c.retry_from_message(&cid, &user_id).or_else(|_| c.retry(&cid)), |_, _, _| {}, |s, e, _| s.say(e.message()));
        } else {
            self.run_with(move |c| c.retry(&chat_id), |_, _, _| {}, |s, e, _| s.say(e.message()));
        }
    }

    /// Forks the active chat at `message_id` and opens the new branched session.
    pub fn fork_from_message(&mut self, message_id: &str) {
        let Some(chat_id) = self.active_chat_id().map(str::to_string) else { return };
        let at_id = message_id.to_string();
        self.say("Forking chat…");
        self.run_with(
            move |c| c.fork_chat(&chat_id, &at_id),
            |s, forked, _| {
                s.say("Forked chat");
                s.open_chat(&forked.id);
            },
            |s, e, _| {
                if e.is_unauthorized() {
                    s.fail(e);
                } else {
                    s.say(e.message());
                }
            },
        );
    }

    /// Compacts the active chat linearly on the server (no UI forks).
    pub fn compact_at(&mut self, _anchor_id: &str) {
        let Some(chat_id) = self.active_chat_id().map(str::to_string) else { return };
        self.say("Compacting chat…");
        self.run_with(
            move |c| c.compact_chat(&chat_id),
            |s, _, _| {
                s.say("Chat compacted");
                s.meta_asked = None;
                s.refresh_session_meta();
            },
            |s, e, _| {
                if e.is_unauthorized() {
                    s.fail(e);
                } else {
                    s.say(e.message());
                }
            },
        );
    }

    /// Switches a branch point in the active chat's `ConversationTree` to a specific node ID.
    pub fn focus_tree_node(&mut self, node_id: &str) {
        if let Some(tree) = self.active_tree_mut() {
            tree.select_node(node_id);
        }
    }

    /// Switches to the previous (`-1`) or next (`+1`) sibling fork of `node_id`.
    pub fn switch_fork_sibling(&mut self, node_id: &str, delta: isize) {
        if let Some(tree) = self.active_tree_mut() {
            tree.switch_sibling(node_id, delta);
        }
    }

    fn post_message(&self, chat: String, text: String, operation: String, model: Option<ModelRef>, thinking: Option<String>) {
        self.post_message_with_images(chat, text, Vec::new(), operation, model, thinking);
    }

    fn post_message_with_images(
        &self,
        chat: String,
        text: String,
        images: Vec<(String, String)>,
        operation: String,
        model: Option<ModelRef>,
        thinking: Option<String>,
    ) {
        self.run(
            move |c| {
                apply_overrides(&c, &chat, model.as_ref(), thinking.as_deref())?;
                c.send_message_with_images(&chat, &text, &images, &operation, false)
            },
            |_, _, _| {},
        );
    }

    /// Sends a turn a form or button in a reply asked for.
    pub fn send_turn(&mut self, text: String) {
        if let Some(id) = self.active_chat_id().map(str::to_string) {
            self.post_message(id, text, uuid::Uuid::new_v4().to_string(), None, None);
        }
    }

    pub fn abort(&self) {
        if let Some(id) = self.active_chat_id().map(str::to_string) {
            self.run(move |c| c.abort(&id), |_, _, _| {});
        }
    }

    pub fn toggle_done(&mut self) {
        // A chat the list has no row for is not known to be Done or not, or even to exist still.
        let Some((id, done)) = self.active_chat_id().and_then(|id| self.session(id)).map(|s| (s.id.clone(), s.done)) else { return };
        self.run(move |c| if done { c.reopen(&id) } else { c.mark_done(&id) }, |_, _, _| {});
    }

    pub fn load_earlier(&self) {
        if let Some(conn) = &self.conn {
            conn.engine.load_earlier();
        }
    }

    /// Reads the page before the oldest loaded message, unless that is under way or failed last time.
    fn reach_earlier(&self) {
        if self.chat.as_ref().is_some_and(|c| c.next_before.is_some() && c.earlier == Earlier::Idle) {
            self.load_earlier();
        }
    }

    /// The transcript reports the first turn in view, as it scrolls and as turns arrive.
    pub fn transcript_shows_from(&mut self, first: usize) {
        self.transcript_top = first < EARLIER_AHEAD;
        if self.transcript_top {
            self.reach_earlier();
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
        let canvas_holds_openui =
            self.canvas_open() && (self.canvas.inline_ui_key.is_some() || self.canvas.file.as_ref().is_some_and(|f| f.kind == FileKind2::OpenUi));
        if let Some(key) = newest {
            let known = self.ui_seen.contains(&key);
            if !known {
                self.ui_seen.insert(key.clone());
                if !canvas_holds_openui {
                    self.ui.focus(&key);
                }
            }
        }
    }

    /// Does what the live document asked for: `@ToAssistant`, `@Copy`, `@OpenUrl`, and async
    /// `Query("workspace_read", ...)` / `Mutation("workspace_write", ...)` / `Query("workspace_list", ...)` fetches.
    pub fn act_on_ui(&mut self, tx: &mut Tx) -> bool {
        let mut changed = self.ui.pump_live_assets();
        let actions = self.ui.take_actions();
        if !actions.is_empty() {
            changed = true;
        }
        for action in actions {
            match action {
                UiAction::Send { message, context, form } => {
                    let key = self.ui.focus.clone().unwrap_or_default();
                    let readable = UiHost::form_markdown(&message, &form);
                    let turn = if key.starts_with("canvas:") {
                        match context.filter(|c| !c.is_null()) {
                            Some(serde_json::Value::String(ctx)) if !ctx.is_empty() => format!("{readable}\n\n{ctx}"),
                            Some(ctx) => format!("{readable}\n\n{ctx}"),
                            None => readable,
                        }
                    } else {
                        let block = key.rsplit(':').next().unwrap_or("").to_string();
                        let message_id = key.strip_prefix("msg:").and_then(|k| k.split(':').next()).map(str::to_string);
                        let values = crate::ui_host::values_of(&form);
                        ui_turn(&readable, &block, message_id.as_deref(), &values, &Default::default(), context.as_ref())
                    };
                    if self.active_chat_id().is_some() {
                        self.send_turn(turn);
                    } else {
                        self.say("Open a chat to send messages to an agent");
                    }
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
        // Dispatch any newly issued `Query`/`Mutation` fetches off the UI thread against Pim's workspace API.
        if self.conn.is_some() {
            let fetches = self.ui.take_pending_fetches();
            if !fetches.is_empty() {
                changed = true;
            }
            for fetch in fetches {
                let doc_key = fetch.doc_key.clone();
                let doc_key_err = fetch.doc_key.clone();
                let generation = fetch.generation;
                let id = fetch.id;
                let tool = fetch.tool;
                let args = fetch.args;
                self.run_with(
                    move |c| crate::ui_host::execute_workspace_tool(&c, &tool, &args),
                    move |s, (outcome, watched_path), tx| {
                        let now_ms = s.now().max(0) as u64;
                        if let Some(path) = watched_path
                            && s.ui.record_queried_path(&doc_key, &path)
                        {
                            s.watch_file(&path);
                        }
                        s.ui.complete_fetch(&doc_key, generation, id, outcome, now_ms);
                        s.act_on_ui(tx);
                        tx.instant();
                    },
                    move |s, e, tx| {
                        let now_ms = s.now().max(0) as u64;
                        s.ui.complete_fetch(&doc_key_err, generation, id, openui_rune::FetchOutcome::Failed(e.message()), now_ms);
                        if e.is_unauthorized() {
                            s.fail(e);
                        }
                        tx.instant();
                    },
                );
            }
        }
        changed
    }

    pub fn open_link(&mut self, url: &str, tx: &mut Tx) {
        if let Some((app_id, document)) = parse_computer_app_link(url) {
            self.open_computer_app(&app_id, document);
            return;
        }
        if let Some(path) = crate::images::canonical_workspace_path(url) {
            self.open_file(&path);
            return;
        }
        match crate::ui_host::safe_https_url(url) {
            Some(url) => {
                if tx.open_url(&url).is_err() {
                    self.say("Could not open that link");
                }
            }
            None => self.say(format!("Only https links open from a reply: {url}")),
        }
    }

    // ---- full-bleed Canvas, files, outposts, coding ----

    /// Opens an inline OpenUI block from a chat message in full-bleed Canvas mode (collapsing chat to PiP).
    pub fn open_ui_in_canvas(&mut self, key: &str, title: &str) {
        self.ui.focus(key);
        self.canvas.file = None;
        self.canvas.inline_ui_key = Some(key.to_string());
        self.canvas.inline_ui_title = Some(title.to_string());
        self.tabs.active_tab_mut().canvas_open = true;
        self.reply_mode = None;
    }

    pub fn close_canvas(&mut self) {
        self.canvas_expanded = false;
        self.tabs.active_tab_mut().canvas_open = false;
        self.canvas.inline_ui_key = None;
        self.canvas.inline_ui_title = None;
        self.canvas_tabs.clear();
        self.canvas_active = None;
        if let TabKind::NewChat { agent_id } = self.tabs.active_tab().kind.clone() {
            if agent_id.is_some() {
                self.new_tab.agent = agent_id;
            }
            self.tabs.active_tab_mut().kind = TabKind::NewTab;
            self.sync_active_tab();
        }
    }

    pub fn reload_canvas_web(&mut self) {
        if let Some(file) = self.canvas.file.as_mut() {
            file.reload_seq = file.reload_seq.wrapping_add(1);
        }
    }

    /// Opens a Pim static computer app (/computer-apps/:id) inside the Canvas WebView.
    pub fn open_computer_app(&mut self, app_id: &str, document: Option<String>) {
        let tab_key = format!("/computer-apps/{app_id}");
        if !self.canvas_tabs.contains(&tab_key) {
            self.canvas_tabs.push(tab_key.clone());
        }
        self.canvas_active = Some(tab_key.clone());
        self.canvas.inline_ui_key = None;
        self.canvas.inline_ui_title = None;
        self.tabs.active_tab_mut().canvas_open = true;
        self.reply_mode = None;
        self.canvas.file = Some(OpenFile {
            path: tab_key.clone(),
            kind: FileKind2::WebApp,
            edit: TextEdit::new(""),
            saved: String::new(),
            sha256: None,
            loading: true,
            saving: false,
            editing: false,
            error: None,
            web_url: None,
            title: Some("App".into()),
            reload_seq: 0,
        });
        let id = app_id.to_string();
        let target_ok = tab_key.clone();
        let target_err = tab_key;
        self.run_with(
            move |c| c.computer_app(&id),
            move |s, app, tx| {
                let server = s.conn.as_ref().map(|c| c.client.credentials().server.clone());
                let title = app.get("title").and_then(|v| v.as_str()).map(str::to_string);
                if let Some(t) = title.as_ref() {
                    s.canvas_titles.insert(target_ok.clone(), t.clone());
                }
                let asset_base = app.get("assetBase").and_then(|v| v.as_str());
                let entry = app.get("entry").and_then(|v| v.as_str()).unwrap_or("index.html");
                if let (Some(server), Some(base)) = (server, asset_base) {
                    let mut rel = format!("{base}{entry}");
                    if let Some(doc) = &document {
                        rel.push_str("?document=");
                        rel.push_str(doc);
                    }
                    let full_url = server.join(&rel);
                    if let Some(file) = s.canvas.file.as_mut().filter(|f| f.path == target_ok) {
                        file.web_url = Some(full_url);
                        if title.is_some() {
                            file.title = title;
                        }
                        file.loading = false;
                        file.error = None;
                    }
                } else if let Some(doc) = app.get("document").and_then(|v| v.as_str()).and_then(crate::images::canonical_workspace_path) {
                    s.open_file(&doc);
                } else if let Some(root) = app.get("root").and_then(|v| v.as_str()).and_then(crate::images::canonical_workspace_path) {
                    let entry_path = format!("{root}/{entry}");
                    s.open_file(&entry_path);
                } else if let Some(file) = s.canvas.file.as_mut().filter(|f| f.path == target_ok) {
                    file.loading = false;
                    file.error = Some("App did not return an asset URL.".into());
                }
                tx.instant();
            },
            move |s, e, tx| {
                if e.is_unauthorized() {
                    return s.fail(e);
                }
                if let Some(file) = s.canvas.file.as_mut().filter(|f| f.path == target_err) {
                    file.loading = false;
                    file.error = Some(e.message());
                }
                tx.instant();
            },
        );
    }

    pub fn toggle_sidebar(&mut self) {
        self.sidebar_open = !self.sidebar_open;
    }

    pub fn is_chat_pinned(&self, id: &str) -> bool {
        self.prefs.pinned_chats.iter().any(|p| p == id)
    }

    pub fn toggle_pin_chat(&mut self, id: &str) {
        if let Some(pos) = self.prefs.pinned_chats.iter().position(|p| p == id) {
            self.prefs.pinned_chats.remove(pos);
        } else {
            self.prefs.pinned_chats.push(id.to_string());
        }
        self.save_prefs();
    }

    pub fn open_lightbox(&mut self, key: impl Into<String>, caption: Option<String>) {
        self.close_popover();
        self.menu = None;
        self.lightbox = Some(ImageLightbox {
            key: key.into(),
            caption: caption.filter(|c| !c.trim().is_empty()),
            zoom: 1.0,
        });
    }

    pub fn close_lightbox(&mut self) {
        self.lightbox = None;
    }

    pub fn lightbox_zoom_in(&mut self) {
        if let Some(lb) = self.lightbox.as_mut() {
            lb.zoom = match lb.zoom {
                z if z < 1.49 => 1.5,
                z if z < 1.99 => 2.0,
                z if z < 2.99 => 3.0,
                _ => 4.0,
            };
        }
    }

    pub fn lightbox_zoom_out(&mut self) {
        if let Some(lb) = self.lightbox.as_mut() {
            lb.zoom = match lb.zoom {
                z if z > 3.01 => 3.0,
                z if z > 2.01 => 2.0,
                z if z > 1.51 => 1.5,
                _ => 1.0,
            };
        }
    }

    pub fn lightbox_reset_zoom(&mut self) {
        if let Some(lb) = self.lightbox.as_mut() {
            lb.zoom = 1.0;
        }
    }

    pub fn lightbox_toggle_zoom(&mut self) {
        if let Some(lb) = self.lightbox.as_mut() {
            lb.zoom = if lb.zoom > 1.01 { 1.0 } else { 2.0 };
        }
    }

    /// Saves the currently inspected lightbox image as a PNG in ~/Downloads.
    pub fn download_lightbox_image(&mut self) {
        let Some(lb) = &self.lightbox else {
            return;
        };
        let (w, h, rgba) = match self.images.get(lb.key.trim()) {
            Some(crate::images::Slot::Ready { size: (w, h), rgba, .. }) => (*w, *h, rgba.clone()),
            _ => {
                self.say("Image is still loading");
                return;
            }
        };
        let ws = crate::images::canonical_workspace_path(&lb.key);
        let base_stem = ws
            .as_deref()
            .and_then(|p| p.rsplit('/').next())
            .or(lb.caption.as_deref())
            .unwrap_or("pim-image");
        let stem = base_stem.rsplit_once('.').map(|(s, _)| s).unwrap_or(base_stem);
        let clean: String = stem
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' })
            .collect();
        let clean = clean.trim_matches('-');
        let clean = if clean.is_empty() { "pim-image" } else { clean };
        let home = std::env::var_os("HOME").map(std::path::PathBuf::from).unwrap_or_else(std::env::temp_dir);
        let dir = home.join("Downloads");
        let _ = std::fs::create_dir_all(&dir);
        let mut target = dir.join(format!("{clean}.png"));
        let mut n = 1usize;
        while target.exists() {
            target = dir.join(format!("{clean}-{n}.png"));
            n += 1;
        }
        match image::save_buffer_with_format(&target, &rgba, w, h, image::ColorType::Rgba8, image::ImageFormat::Png) {
            Ok(()) => {
                let name = target.file_name().and_then(|f| f.to_str()).unwrap_or("image.png");
                self.say(format!("Saved {name} to Downloads"));
            }
            Err(e) => {
                self.say(format!("Could not save image: {e}"));
            }
        }
    }

    pub fn toggle_canvas_expanded(&mut self) {
        self.canvas_expanded = !self.canvas_expanded;
    }

    pub fn toggle_canvas(&mut self) {
        let open = !self.tabs.active_tab().canvas_open;
        self.tabs.active_tab_mut().canvas_open = open;
        if open {
            self.reply_mode = None;
            if self.canvas.entries.data.is_none() {
                self.load_files();
            }
        } else {
            self.canvas.inline_ui_key = None;
            self.canvas.inline_ui_title = None;
            self.canvas_tabs.clear();
            self.canvas_active = None;
        }
    }

    pub fn open_canvas_tab(&mut self, path: &str) {
        if !self.canvas_tabs.contains(&path.to_string()) {
            self.canvas_tabs.push(path.to_string());
        }
        self.canvas_active = Some(path.to_string());
        self.tabs.active_tab_mut().canvas_open = true;
        self.open_file(path);
    }

    pub fn select_canvas_tab(&mut self, path: &str) {
        if self.canvas_tabs.contains(&path.to_string()) {
            self.canvas_active = Some(path.to_string());
            self.open_file(path);
        }
    }

    pub fn close_canvas_tab(&mut self, path: &str) {
        self.canvas_tabs.retain(|p| p != path);
        if self.canvas_active.as_deref() == Some(path) {
            self.canvas_active = self.canvas_tabs.last().cloned();
            if let Some(next) = self.canvas_active.clone() {
                self.open_file(&next);
            } else {
                self.close_canvas();
            }
        }
    }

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
        if let Some((app_id, document)) = parse_computer_app_link(path) {
            self.open_computer_app(&app_id, document);
            return;
        }
        if !self.canvas_tabs.contains(&path.to_string()) {
            self.canvas_tabs.push(path.to_string());
        }
        self.canvas_active = Some(path.to_string());
        let kind = if crate::images::is_image_path(path) {
            FileKind2::Image
        } else if path.ends_with(".openui") {
            FileKind2::OpenUi
        } else if path.ends_with(".html") || path.ends_with(".htm") {
            FileKind2::Html
        } else if path.ends_with(".md") || path.ends_with(".markdown") {
            FileKind2::Markdown
        } else {
            FileKind2::Text
        };
        self.canvas.inline_ui_key = None;
        self.canvas.inline_ui_title = None;
        self.tabs.active_tab_mut().canvas_open = true;
        self.reply_mode = None;
        // Save current loaded file to cache before switching so going back is 0ms.
        if let Some(cur) = self.canvas.file.as_ref() {
            if !cur.loading && cur.kind != FileKind2::Image {
                self.canvas_file_cache.insert(
                    cur.path.clone(),
                    CachedCanvasFile {
                        path: cur.path.clone(),
                        kind: cur.kind,
                        text: cur.saved.clone(),
                        sha256: cur.sha256.clone(),
                        title: cur.title.clone(),
                        web_url: cur.web_url.clone(),
                    },
                );
            }
        }
        let cached = self.canvas_file_cache.get(path).cloned();
        if let Some(c) = cached {
            let key = format!("canvas:{}", c.path);
            let meta = if c.kind == FileKind2::OpenUi { Some(crate::pim_openui::parse_meta(&c.text)) } else { None };
            if let Some(m) = meta.as_ref() {
                if let Some(title) = m.title.as_ref() {
                    self.canvas_titles.insert(c.path.clone(), title.clone());
                }
                if let Some(banner) = m.banner.as_ref() {
                    self.request_image(banner);
                }
                self.apps_meta.insert(c.path.clone(), m.clone());
            }
            self.canvas.file = Some(OpenFile {
                path: c.path.clone(),
                kind: c.kind,
                edit: TextEdit::new(c.text.clone()),
                saved: c.text.clone(),
                sha256: c.sha256.clone(),
                loading: false,
                saving: false,
                editing: false,
                error: None,
                web_url: c.web_url.clone(),
                title: c.title.clone().or_else(|| meta.and_then(|m| m.title)),
                reload_seq: 0,
            });
            if c.kind == FileKind2::OpenUi {
                if !self.ui.has(&key) {
                    self.ui.feed(&key, &c.text, true);
                }
                self.ui.focus(&key);
                self.watch_file(path);
            }
            return;
        } else {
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
                web_url: None,
                title: None,
                reload_seq: 0,
            });
        }
        if kind == FileKind2::Image {
            if let Some(file) = self.canvas.file.as_mut() {
                file.loading = false;
            }
            self.request_image(path);
            return;
        }
        if kind == FileKind2::OpenUi {
            self.watch_file(path);
        }
        let target = path.to_string();
        self.run_with(
            {
                let target = target.clone();
                move |c| c.read_file(&target)
            },
            {
                let target = target.clone();
                move |s, read, tx| {
                    let text = read.text();
                    let new_sha = read.sha256.clone();
                    let meta = if target.ends_with(".openui") { Some(crate::pim_openui::parse_meta(&text)) } else { None };
                    if let Some(m) = meta.as_ref() {
                        if let Some(title) = m.title.as_ref() {
                            s.canvas_titles.insert(target.clone(), title.clone());
                        }
                        if let Some(banner) = m.banner.as_ref() {
                            s.request_image(banner);
                        }
                        s.apps_meta.insert(target.clone(), m.clone());
                    }
                    s.canvas_file_cache.insert(
                        target.clone(),
                        CachedCanvasFile {
                            path: target.clone(),
                            kind,
                            text: text.clone(),
                            sha256: new_sha.clone(),
                            title: meta.as_ref().and_then(|m| m.title.clone()),
                            web_url: None,
                        },
                    );
                    let Some(file) = s.canvas.file.as_mut().filter(|f| f.path == target) else { return };
                    let unchanged = !file.loading && file.sha256.is_some() && file.sha256 == new_sha;
                    if unchanged {
                        return;
                    }
                    file.edit = TextEdit::new(text.clone());
                    file.saved = text;
                    file.sha256 = new_sha;
                    file.loading = false;
                    file.editing = false;
                    if let Some(t) = meta.and_then(|m| m.title) {
                        file.title = Some(t);
                    }
                    if file.kind == FileKind2::OpenUi {
                        let (key, source) = (file.key(), file.saved.clone());
                        s.ui.feed(&key, &source, true);
                        s.ui.focus(&key);
                        s.act_on_ui(tx);
                    } else if file.kind == FileKind2::Html && file.web_url.is_none() {
                        if let Some((parent, name)) = target.rsplit_once('/') {
                            if name == "index.html" && parent.starts_with("/workspace/") {
                                let root_dir = parent.to_string();
                                let target_path = target.clone();
                                s.run_with(
                                    move |c| {
                                        let opened = c.open_computer_app(&root_dir)?;
                                        let id = opened.get("id").and_then(|v| v.as_str()).unwrap_or_default().to_string();
                                        if id.is_empty() {
                                            return Ok(opened);
                                        }
                                        c.computer_app(&id)
                                    },
                                    move |s, app, tx| {
                                        let server = s.conn.as_ref().map(|c| c.client.credentials().server.clone());
                                        let asset_base = app.get("assetBase").and_then(|v| v.as_str());
                                        let entry = app.get("entry").and_then(|v| v.as_str()).unwrap_or("index.html");
                                        if let (Some(server), Some(base)) = (server, asset_base) {
                                            let full_url = server.join(&format!("{base}{entry}"));
                                            if let Some(t) = app.get("title").and_then(|v| v.as_str()) {
                                                s.canvas_titles.insert(target_path.clone(), t.to_string());
                                            }
                                            if let Some(f) = s.canvas.file.as_mut().filter(|f| f.path == target_path) {
                                                f.web_url = Some(full_url);
                                                if let Some(t) = app.get("title").and_then(|v| v.as_str()) {
                                                    f.title = Some(t.to_string());
                                                }
                                            }
                                            tx.instant();
                                        }
                                    },
                                    |_, _, _| {},
                                );
                            }
                        }
                    }
                    tx.instant();
                }
            },
            move |s, e, tx| {
                if e.is_unauthorized() {
                    return s.fail(e);
                }
                if let Some(file) = s.canvas.file.as_mut().filter(|f| f.path == target) {
                    file.loading = false;
                    file.error = Some(e.message());
                }
                tx.instant();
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
                move |s, (written, text): (FileWrite, String), tx| {
                    let Some(file) = s.canvas.file.as_mut().filter(|f| f.path == target) else { return };
                    file.saving = false;
                    file.saved = text.clone();
                    file.sha256 = written.sha256;
                    if file.kind == FileKind2::OpenUi {
                        let key = file.key();
                        s.ui.feed(&key, &text, true);
                        s.act_on_ui(tx);
                    }
                    s.say("Saved");
                    tx.instant();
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
        if self.active_page() == Some(PageKind::Files) {
            self.tabs.active_tab_mut().canvas_open = false;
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

    pub fn load_apps(&mut self) {
        if self.apps_entries.data.is_some() {
            return;
        }
        self.refresh_apps();
    }

    pub fn refresh_apps(&mut self) {
        self.apps_entries.loading = true;
        self.run_with(
            |c| c.list_files("/workspace/apps"),
            |s, listing, _| {
                let openui_paths: Vec<String> = listing
                    .entries
                    .iter()
                    .filter(|e| e.name.ends_with(".openui"))
                    .map(|e| e.path.clone())
                    .collect();
                s.apps_entries = Loadable { data: Some(listing.entries), loading: false, error: None };
                for path in openui_paths {
                    let p = path.clone();
                    s.run_with(
                        move |c| c.read_file(&p),
                        move |s, read, tx| {
                            let txt = read.text();
                            let meta = crate::pim_openui::parse_meta(&txt);
                            if let Some(title) = meta.title.as_ref() {
                                s.canvas_titles.insert(path.clone(), title.clone());
                            }
                            if let Some(banner) = meta.banner.as_ref() {
                                s.request_image(banner);
                            }
                            s.apps_meta.insert(path.clone(), meta.clone());
                            let doc_key = format!("canvas:{path}");
                            s.ui.feed(&doc_key, &txt, true);
                            s.canvas_file_cache.insert(
                                path.clone(),
                                CachedCanvasFile {
                                    path: path.clone(),
                                    kind: FileKind2::OpenUi,
                                    text: txt,
                                    sha256: read.sha256,
                                    title: meta.title,
                                    web_url: None,
                                },
                            );
                            tx.instant();
                        },
                        |_, _, _| {},
                    );
                }
            },
            |s, e, _| {
                s.apps_entries.loading = false;
                if e.is_unauthorized() {
                    s.fail(e);
                } else {
                    s.apps_entries.error = Some(e.message());
                }
            },
        );
    }

    pub fn app_author_agent(&self, path: &str) -> Option<&Agent> {
        let wanted = self.apps_meta.get(path).and_then(|m| m.author.as_deref());
        if let Some(name) = wanted {
            if let Some(a) = self.agents.iter().find(|a| a.name.eq_ignore_ascii_case(name)) {
                return Some(a);
            }
        }
        self.agents.iter().find(|a| a.default).or_else(|| self.agents.first())
    }

    pub fn is_view_loading(&self) -> bool {
        self.canvas.file.as_ref().is_some_and(|f| f.loading)
            || self.apps_entries.loading
            || self.canvas.entries.loading
            || (self.coding.loading && self.coding.data.is_none())
            || self.outposts.loading
            || self.approvals.loading
            || self.triggers.list.loading
            || self.notifications.loading
            || (self.active_chat_id().is_some() && self.active_tree().is_none())
    }

    pub fn open_standalone_app(&mut self, path: &str) {
        self.standalone_canvas = true;
        self.open_canvas_tab(path);
    }

    pub fn start_new_chat_for_app(&mut self, path: &str) {
        let agent_id = self.app_author_agent(path).map(|a| a.id.clone());
        let chosen = agent_id.or_else(|| self.agents.iter().find(|a| a.default).or(self.agents.first()).map(|a| a.id.clone()));
        self.standalone_canvas = false;
        self.tabs.open_new_chat(chosen);
        self.sync_active_tab();
        self.pip.minimized = false;
        self.open_canvas_tab(path);
    }

    /// Reads the thread list. Notices come in bursts and a read is costly for Pim, so only one is out at a time.
    pub fn load_coding(&mut self) {
        if self.conn.is_none() || self.handle.is_none() {
            return;
        }
        if self.coding_in_flight {
            self.coding_again = true;
            return;
        }
        self.coding_in_flight = true;
        self.coding.loading = true;
        self.run_with(
            |c| c.coding_threads(false),
            |s, list, _| {
                s.coding = Loadable { data: Some(list), loading: false, error: None };
                s.coding_read();
            },
            |s, e, _| {
                s.coding.loading = false;
                if e.is_unauthorized() {
                    s.fail(e);
                } else {
                    s.coding.error = Some(e.message());
                    s.coding_read();
                }
            },
        );
        if self.coding_archived {
            self.load_coding_archive();
        }
    }

    fn coding_read(&mut self) {
        self.coding_in_flight = false;
        if std::mem::take(&mut self.coding_again) {
            self.load_coding();
        }
        self.publish_menubar();
    }

    pub fn load_coding_archive(&mut self) {
        self.load_into(
            |s| &mut s.coding_archive,
            |c| Ok(c.coding_threads(true)?.into_iter().filter(|t| t.state == "archived").collect()),
        );
    }

    pub fn show_archived_threads(&mut self, archived: bool) {
        self.coding_archived = archived;
        if archived {
            self.load_coding_archive();
        }
    }

    // ---- Customize (Global + Per-Agent) ----

    fn agent_override_mut(&mut self, agent_id: &str) -> &mut AgentThemeOverride {
        self.prefs.per_agent.entry(agent_id.to_string()).or_default()
    }

    pub fn set_appearance(&mut self, appearance: Appearance) {
        match self.customize_scope.clone() {
            CustomizeScope::Global => self.prefs.appearance = appearance,
            CustomizeScope::Agent(id) => self.agent_override_mut(&id).appearance = Some(appearance),
        }
        self.save_prefs();
    }

    pub fn set_global_appearance(&mut self, appearance: Appearance) {
        self.prefs.appearance = appearance;
        self.save_prefs();
    }

    pub fn set_accent(&mut self, accent: AccentColor) {
        match self.customize_scope.clone() {
            CustomizeScope::Global => self.prefs.accent = accent,
            CustomizeScope::Agent(id) => self.agent_override_mut(&id).accent = Some(accent),
        }
        self.save_prefs();
    }

    pub fn set_font(&mut self, font: FontChoice) {
        match self.customize_scope.clone() {
            CustomizeScope::Global => self.prefs.font = font,
            CustomizeScope::Agent(id) => self.agent_override_mut(&id).font = Some(font),
        }
        self.save_prefs();
    }

    pub fn set_font_size(&mut self, font_size: FontSizeChoice) {
        match self.customize_scope.clone() {
            CustomizeScope::Global => self.prefs.font_size = font_size,
            CustomizeScope::Agent(id) => self.agent_override_mut(&id).font_size = Some(font_size),
        }
        self.save_prefs();
    }

    pub fn set_wallpaper(&mut self, wallpaper: Wallpaper) {
        if let Wallpaper::CustomImage(ref path) = wallpaper {
            self.wallpaper_input.replace_text(path);
        }
        self.prefs.wallpaper = wallpaper;
        self.save_prefs();
    }

    pub fn apply_custom_wallpaper(&mut self) {
        let path = self.wallpaper_input.text.trim().to_string();
        if path.is_empty() {
            self.prefs.wallpaper = Wallpaper::DaylightMist;
        } else {
            self.prefs.wallpaper = Wallpaper::CustomImage(path.clone());
            self.request_local_wallpaper(&path);
        }
        self.save_prefs();
    }

    pub fn reset_agent_customize(&mut self, agent_id: &str) {
        self.prefs.per_agent.remove(agent_id);
        self.prefs.prune_agent_overrides();
        self.save_prefs();
    }

    // ---- desktop notifications & macOS keep-alive ----

    /// A notification, when the person wants them and is not looking at the window.
    pub fn alert(&self, title: &str, body: &str, chat_id: Option<&str>) {
        if self.prefs.notifications && !self.focused {
            (self.notifier)(title, body, chat_id);
        }
    }

    /// Sends a test desktop notification that opens the active (or first) chat when clicked.
    pub fn send_test_notification(&self) {
        let chat_id = self.active_chat_id().map(str::to_string).or_else(|| self.sidebar.sessions.first().map(|c| c.id.clone()));
        (self.notifier)("Pim", "Notifications are working. Click to open chat.", chat_id.as_deref());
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
            self.alert(who, "has a new reply", Some(&chat.id));
        }
    }

    /// An approval Live announced: the list is read again, and a new one that waits is told about once.
    pub(crate) fn approval_arrived(&mut self, data: &serde_json::Value) {
        self.load_approvals();
        let Some(approval) = data.get("approval").or(Some(data)).and_then(|v| serde_json::from_value::<Approval>(v.clone()).ok()) else { return };
        if approval.is_pending() && self.seen_approvals.insert(approval.id.clone()) {
            self.alert("Pim", "An agent needs your approval", approval.session.as_deref());
        }
    }

    /// The window was closed: end the app unless it keeps this computer's Outpost up.
    pub fn window_closed(&mut self, tx: &mut Tx) {
        if !self.keeps_running(cfg!(target_os = "macos")) {
            tx.quit();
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

    pub fn set_launch_at_login(&mut self, on: bool) {
        let res = if on { crate::background::install() } else { crate::background::uninstall() };
        if res.is_ok() {
            self.launch_at_login = on;
        }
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

/// Parses a relative or full /computer-apps/<id>[?document=<path>] link.
pub fn parse_computer_app_link(raw: &str) -> Option<(String, Option<String>)> {
    let trimmed = raw.trim();
    let tail = if let Some(rest) = trimmed.strip_prefix("/computer-apps/") {
        rest
    } else if let Ok(parsed) = url::Url::parse(trimmed) {
        parsed.path().strip_prefix("/computer-apps/")?;
        let idx = trimmed.find("/computer-apps/")?;
        &trimmed[idx + "/computer-apps/".len()..]
    } else {
        return None;
    };
    let (id_part, query_part) = match tail.split_once('?') {
        Some((a, b)) => (a, Some(b)),
        None => (tail, None),
    };
    let id = id_part.trim_end_matches('/').trim();
    if id.is_empty() || id.contains('/') {
        return None;
    }
    let document = query_part.and_then(|q| {
        q.split('&').find_map(|pair| {
            let (k, v) = pair.split_once('=')?;
            if k == "document" && !v.is_empty() {
                Some(v.to_string())
            } else {
                None
            }
        })
    });
    Some((id.to_string(), document))
}
