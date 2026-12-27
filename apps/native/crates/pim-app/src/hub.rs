//! What the pages beyond chats know and do: approvals, notifications, agents, triggers, memory, coding threads and the
//! file tools. Views only read this; every request runs off the UI thread through [`Pim::run_with`].

use std::collections::HashMap;

use pim_client::api::valid_file_name;
use pim_client::model::*;
use pim_client::{Client, Error};
use rune::{TextEdit, Tx};

use crate::state::{Loadable, Menu, Pim, line};
use crate::tabs::PageKind;

pub fn loaded<T>(data: T) -> Loadable<T> {
    Loadable { data: Some(data), loading: false, error: None }
}

/// How long a search waits after the last key before it asks Pim, in seconds.
const SEARCH_DELAY: f64 = 0.3;

// ---- the pages' state ----

/// The agent being edited, or made.
pub struct AgentEdit {
    /// `None` for a new agent.
    pub id: Option<String>,
    pub name: TextEdit,
    pub role: TextEdit,
    pub instructions: TextEdit,
    /// `None` follows the default model.
    pub model: Option<ModelRef>,
    pub saving: bool,
    pub error: Option<String>,
}

impl AgentEdit {
    pub fn new(agent: Option<&Agent>) -> AgentEdit {
        let mut instructions = TextEdit::new(agent.map(|a| a.instructions.as_str()).unwrap_or(""));
        instructions.set_single_line(false);
        AgentEdit {
            id: agent.map(|a| a.id.clone()),
            name: line(agent.map(|a| a.name.as_str()).unwrap_or("")),
            role: line(agent.map(|a| a.role.as_str()).unwrap_or("")),
            instructions,
            model: agent.and_then(|a| a.model.clone()),
            saving: false,
            error: None,
        }
    }
}

#[derive(Default)]
pub struct AgentsPage {
    pub edit: Option<AgentEdit>,
}

#[derive(Default)]
pub struct TriggersPage {
    pub list: Loadable<Vec<Trigger>>,
    pub selected: Option<String>,
    pub runs: HashMap<String, Loadable<Vec<TriggerRun>>>,
    pub confirm_delete: Option<String>,
}

pub struct MemoryPage {
    pub search: TextEdit,
    pub scope: Option<String>,
    pub summary: Loadable<MemorySummary>,
    pub entries: Loadable<Vec<MemoryEntry>>,
    /// The search the entries were asked for, so a changed field asks again.
    pub asked: String,
    pub due: Option<f64>,
    pub generation: u64,
}

impl Default for MemoryPage {
    fn default() -> Self {
        MemoryPage { search: line(""), scope: None, summary: Loadable::default(), entries: Loadable::default(), asked: String::new(), due: None, generation: 0 }
    }
}

/// The form for a new coding thread.
pub struct StartForm {
    pub repo: TextEdit,
    pub task: TextEdit,
    /// A harness other than Pi takes its model typed.
    pub model: TextEdit,
    pub harness: String,
    /// A Pi thread runs on one of the space's models.
    pub pi_model: Option<ModelRef>,
    /// The paired Outpost to run on; none lets Pim place it.
    pub outpost: Option<String>,
    pub error: Option<String>,
    pub busy: bool,
}

impl StartForm {
    pub fn new(default_model: Option<&ModelInfo>) -> StartForm {
        let mut task = TextEdit::new("");
        task.set_single_line(false);
        StartForm {
            repo: line(""),
            task,
            model: line(""),
            harness: "pi".into(),
            pi_model: default_model.map(|m| ModelRef { provider: m.provider.clone(), id: m.id.clone() }),
            outpost: None,
            error: None,
            busy: false,
        }
    }

    pub fn start(&self) -> StartCoding {
        let (provider, model) = match (self.harness.as_str(), &self.pi_model) {
            ("pi", Some(m)) => (m.provider.clone(), m.id.clone()),
            _ => (String::new(), self.model.text.clone()),
        };
        StartCoding { repo: self.repo.text.clone(), task: self.task.text.clone(), harness: self.harness.clone(), provider, model, outpost: self.outpost.clone() }
    }
}

pub struct CodingPage {
    pub selected: Option<String>,
    pub detail: Loadable<CodingDetail>,
    pub transcript: Loadable<Vec<Message>>,
    pub diff: Loadable<CodingDiff>,
    pub checks: Loadable<Vec<CodingCheck>>,
    pub steer: TextEdit,
    /// Whether a steering message also stops what the agent is doing.
    pub interrupt: bool,
    pub form: Option<StartForm>,
    /// A steer or stop is on its way.
    pub acting: bool,
    /// The action pressed once and waiting to be confirmed.
    pub confirm: Option<ThreadAction>,
}

/// What ends a thread's part in the list.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ThreadAction {
    Archive,
    /// Delete the files of a workspace that was kept.
    Discard,
    /// Give up a thread that has not started.
    Cancel,
}

impl Default for CodingPage {
    fn default() -> Self {
        let mut steer = TextEdit::new("");
        steer.set_single_line(false);
        CodingPage {
            selected: None,
            detail: Loadable::default(),
            transcript: Loadable::default(),
            diff: Loadable::default(),
            checks: Loadable::default(),
            steer,
            interrupt: false,
            form: None,
            acting: false,
            confirm: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Creating {
    File,
    Folder,
}

pub struct FilesUi {
    pub search: TextEdit,
    pub results: Loadable<Vec<FileEntry>>,
    pub asked: String,
    pub due: Option<f64>,
    pub generation: u64,
    pub creating: Option<Creating>,
    pub name: TextEdit,
    pub confirm_delete: Option<String>,
}

impl Default for FilesUi {
    fn default() -> Self {
        FilesUi {
            search: line(""),
            results: Loadable::default(),
            asked: String::new(),
            due: None,
            generation: 0,
            creating: None,
            name: line(""),
            confirm_delete: None,
        }
    }
}

// ---- loading ----

impl Pim {
    /// Loads into a field: the last answer stays while the next loads, and a refused token signs the person out.
    pub fn load_into<T: Send + 'static>(&mut self, field: fn(&mut Pim) -> &mut Loadable<T>, work: impl FnOnce(Client) -> Result<T, Error> + Send + 'static) {
        field(self).loading = true;
        self.run_with(
            work,
            move |s, value, _| *field(s) = loaded(value),
            move |s, e, _| {
                let slot = field(s);
                slot.loading = false;
                if e.is_unauthorized() {
                    s.fail(e);
                } else {
                    field(s).error = Some(e.message());
                }
            },
        );
    }

    // ---- approvals ----

    pub fn load_approvals(&mut self) {
        self.approvals.loading = true;
        self.run_with(
            |c| c.approvals(Some("pending")),
            |s, list, _| {
                s.seen_approvals.extend(list.iter().map(|a| a.id.clone()));
                s.approvals = loaded(list);
            },
            |s, e, _| {
                s.approvals.loading = false;
                if e.is_unauthorized() {
                    s.fail(e);
                }
            },
        );
    }

    pub fn pending_approvals(&self) -> impl Iterator<Item = &Approval> {
        self.approvals.data.iter().flatten().filter(|a| a.is_pending())
    }

    pub fn approvals_for<'a>(&'a self, chat: &'a str) -> impl Iterator<Item = &'a Approval> {
        self.pending_approvals().filter(move |a| a.session.as_deref() == Some(chat))
    }

    /// Approves or denies one call. `choice` answers a connected service's own question.
    pub fn decide_approval(&mut self, id: &str, approve: bool, always: bool, choice: Option<String>) {
        if !self.deciding.insert(id.to_string()) {
            return;
        }
        let (asked, done, failed) = (id.to_string(), id.to_string(), id.to_string());
        self.run_with(
            move |c| c.decide_approval(&asked, approve, always, choice.as_deref()),
            move |s, _, _| {
                s.deciding.remove(&done);
                if let Some(list) = s.approvals.data.as_mut() {
                    list.retain(|a| a.id != done);
                }
            },
            move |s, e, _| {
                s.deciding.remove(&failed);
                s.fail(e);
                // Someone else may have decided it already: the list says what is still waiting.
                s.load_approvals();
            },
        );
    }

    // ---- notifications ----

    pub fn load_notifications(&mut self) {
        self.load_into(|s| &mut s.notifications, |c| c.notifications());
    }

    pub fn unread_notifications(&self) -> usize {
        self.notifications.data.iter().flatten().filter(|n| n.unread()).count()
    }

    pub fn mark_notification_read(&mut self, id: &str) {
        let now = self.now();
        let Some(n) = self.notifications.data.iter_mut().flatten().find(|n| n.id == id && n.unread()) else { return };
        n.read_at = Some(now);
        let id = id.to_string();
        self.run_with(
            move |c| c.mark_notification_read(&id),
            |_, _, _| {},
            |s, e, _| {
                s.fail(e);
                s.load_notifications();
            },
        );
    }

    pub fn mark_all_notifications_read(&mut self) {
        let ids: Vec<String> = self.notifications.data.iter().flatten().filter(|n| n.unread()).map(|n| n.id.clone()).collect();
        if ids.is_empty() {
            return;
        }
        let now = self.now();
        for n in self.notifications.data.iter_mut().flatten() {
            n.read_at.get_or_insert(now);
        }
        self.run_with(
            move |c| ids.iter().try_for_each(|id| c.mark_notification_read(id)),
            |_, _, _| {},
            |s, e, _| {
                s.fail(e);
                s.load_notifications();
            },
        );
    }

    /// A notification pressed: its chat opens, and it is read.
    pub fn open_notification(&mut self, id: &str) {
        let session = self.notifications.data.iter().flatten().find(|n| n.id == id).and_then(|n| n.session.clone());
        self.mark_notification_read(id);
        if let Some(chat) = session {
            self.open_chat(&chat);
        }
    }

    // ---- agents ----

    pub fn edit_agent(&mut self, id: Option<&str>) {
        let agent = id.and_then(|id| self.agents.iter().find(|a| a.id == id));
        self.agents_page.edit = Some(AgentEdit::new(agent));
        self.menu = None;
    }

    pub fn save_agent(&mut self) {
        let Some(edit) = self.agents_page.edit.as_mut().filter(|e| !e.saving) else { return };
        let name = edit.name.text.trim().to_string();
        if name.is_empty() {
            edit.error = Some("An agent needs a name.".into());
            return;
        }
        edit.saving = true;
        edit.error = None;
        let (id, role, instructions, model) = (edit.id.clone(), edit.role.text.trim().to_string(), edit.instructions.text.clone(), edit.model.clone());
        let unchanged_model = id.as_ref().and_then(|id| self.agents.iter().find(|a| a.id == *id)).map(|a| a.model == model).unwrap_or(model.is_none());
        self.run_with(
            move |c| {
                let agent = match &id {
                    Some(id) => c.update_agent(id, &name, &role, &instructions)?,
                    None => c.create_agent(&name, &role, "", &instructions)?,
                };
                if !unchanged_model {
                    c.set_agent_model(&agent.id, model.as_ref())?;
                }
                Ok(agent.id)
            },
            |s, _, _| {
                s.agents_page.edit = None;
                s.say("Saved");
                s.refresh_agents_and_models();
            },
            |s, e, _| {
                if e.is_unauthorized() {
                    return s.fail(e);
                }
                if let Some(edit) = s.agents_page.edit.as_mut() {
                    edit.saving = false;
                    edit.error = Some(e.message());
                }
            },
        );
    }

    // ---- triggers ----

    pub fn load_triggers(&mut self) {
        self.load_into(
            |s| &mut s.triggers.list,
            |c| match c.triggers(None) {
                Ok(page) => Ok(page.triggers.into_iter().filter(|t| t.lifecycle != "deleted").collect()),
                Err(Error::Status { status: 404, .. }) => Err(Error::Config("Triggers are not turned on in this Pim.".into())),
                Err(e) => Err(e),
            },
        );
    }

    pub fn select_trigger(&mut self, id: &str) {
        if self.triggers.selected.as_deref() == Some(id) {
            self.triggers.selected = None;
            return;
        }
        self.triggers.selected = Some(id.to_string());
        self.triggers.runs.insert(id.to_string(), Loadable { data: None, loading: true, error: None });
        let asked = id.to_string();
        let (done, failed) = (id.to_string(), id.to_string());
        self.run_with(
            move |c| c.trigger_runs(&asked),
            move |s, runs, _| {
                s.triggers.runs.insert(done, loaded(runs));
            },
            move |s, e, _| {
                if e.is_unauthorized() {
                    return s.fail(e);
                }
                s.triggers.runs.insert(failed, Loadable { data: None, loading: false, error: Some(e.message()) });
            },
        );
    }

    /// Pauses an enabled trigger and resumes a paused one.
    pub fn toggle_trigger(&mut self, id: &str) {
        let Some(t) = self.triggers.list.data.iter().flatten().find(|t| t.id == id) else { return };
        let (revision, pause) = (t.revision, t.enabled());
        if !pause && !t.paused() {
            return;
        }
        let id = id.to_string();
        self.run_with(
            move |c| if pause { c.pause_trigger(&id, revision) } else { c.resume_trigger(&id, revision) },
            |s, _, _| s.load_triggers(),
            |s, e, _| {
                s.fail(e);
                s.load_triggers();
            },
        );
    }

    pub fn delete_trigger(&mut self, id: &str) {
        let Some(t) = self.triggers.list.data.iter().flatten().find(|t| t.id == id) else { return };
        let revision = t.revision;
        self.triggers.confirm_delete = None;
        if self.triggers.selected.as_deref() == Some(id) {
            self.triggers.selected = None;
        }
        let id = id.to_string();
        self.run_with(
            move |c| c.delete_trigger(&id, revision),
            |s, _, _| s.load_triggers(),
            |s, e, _| {
                s.fail(e);
                s.load_triggers();
            },
        );
    }

    // ---- memory ----

    pub fn load_memory(&mut self) {
        self.load_into(|s| &mut s.memory.summary, |c| c.memory());
        self.load_memory_entries();
    }

    pub fn load_memory_entries(&mut self) {
        self.memory.generation += 1;
        let generation = self.memory.generation;
        self.memory.asked = self.memory.search.text.trim().to_string();
        self.memory.due = None;
        self.memory.entries.loading = true;
        let (scope, search) = (self.memory.scope.clone(), self.memory.asked.clone());
        self.run_with(
            move |c| c.memory_log(scope.as_deref(), Some(&search)),
            move |s, entries, _| {
                if s.memory.generation == generation {
                    s.memory.entries = loaded(entries);
                }
            },
            move |s, e, _| {
                if e.is_unauthorized() {
                    return s.fail(e);
                }
                if s.memory.generation == generation {
                    s.memory.entries.loading = false;
                    s.memory.entries.error = Some(e.message());
                }
            },
        );
    }

    pub fn choose_memory_scope(&mut self, scope: Option<String>) {
        self.memory.scope = if self.memory.scope == scope { None } else { scope };
        self.load_memory_entries();
    }

    /// A changed search asks Pim once the typing pauses.
    fn memory_tick(&mut self, now: f64, tx: &mut Tx) -> bool {
        if self.active_page() != Some(PageKind::Memory) {
            return false;
        }
        if self.memory.search.text.trim() == self.memory.asked {
            self.memory.due = None;
            return false;
        }
        let due = *self.memory.due.get_or_insert(now + SEARCH_DELAY);
        if now >= due {
            self.load_memory_entries();
            return true;
        }
        tx.wake_after(std::time::Duration::from_millis(100));
        false
    }

    // ---- coding threads ----

    pub fn open_thread(&mut self, id: &str) {
        let page = &mut self.coding_ui;
        *page = CodingPage { form: None, ..CodingPage::default() };
        page.selected = Some(id.to_string());
        self.reload_thread();
        let id = id.to_string();
        // Read again once Pim knows, so the sidebar's unread mark goes.
        self.run_with(move |c| c.coding_seen(&id), |s, _, _| s.load_coding(), |_, _, _| {});
    }

    pub fn close_thread(&mut self) {
        self.coding_ui.selected = None;
        self.coding_ui.form = None;
        self.load_coding();
    }

    /// Reads the open thread again: its state, transcript, diff and checks.
    pub fn reload_thread(&mut self) {
        let Some(id) = self.coding_ui.selected.clone() else { return };
        let is_open = |s: &Pim, id: &str| s.coding_ui.selected.as_deref() == Some(id);
        self.coding_ui.detail.loading = true;
        self.coding_ui.transcript.loading = true;
        self.coding_ui.diff.loading = true;
        self.coding_ui.checks.loading = true;
        macro_rules! fetch {
            ($field:ident, $call:ident) => {{
                let (asked, done, failed) = (id.clone(), id.clone(), id.clone());
                self.run_with(
                    move |c| c.$call(&asked),
                    move |s, value, _| {
                        if is_open(s, &done) {
                            s.coding_ui.$field = loaded(value);
                        }
                    },
                    move |s, e, _| {
                        if e.is_unauthorized() {
                            return s.fail(e);
                        }
                        if is_open(s, &failed) {
                            s.coding_ui.$field.loading = false;
                            s.coding_ui.$field.error = Some(e.message());
                        }
                    },
                );
            }};
        }
        fetch!(detail, coding_thread);
        fetch!(transcript, coding_transcript);
        fetch!(diff, coding_diff);
        fetch!(checks, coding_checks);
    }

    /// Tells the open thread something while it works.
    pub fn steer_thread(&mut self) {
        let Some(id) = self.coding_ui.selected.clone() else { return };
        let text = self.coding_ui.steer.text.trim().to_string();
        if text.is_empty() || self.coding_ui.acting {
            return;
        }
        let interrupt = self.coding_ui.interrupt;
        self.coding_ui.steer.clear();
        self.coding_ui.acting = true;
        self.run_with(
            move |c| c.steer_coding(&id, &text, interrupt),
            |s, _, _| {
                s.coding_ui.acting = false;
                s.reload_thread();
            },
            |s, e, _| {
                s.coding_ui.acting = false;
                s.fail(e);
            },
        );
    }

    /// Stops what the open thread is doing now.
    pub fn interrupt_thread(&mut self) {
        let Some(id) = self.coding_ui.selected.clone() else { return };
        if self.coding_ui.acting {
            return;
        }
        self.coding_ui.acting = true;
        self.run_with(
            move |c| c.abort_coding(&id),
            |s, _, _| {
                s.coding_ui.acting = false;
                s.reload_thread();
            },
            |s, e, _| {
                s.coding_ui.acting = false;
                s.fail(e);
            },
        );
    }

    /// Archives the open thread, discards its kept workspace or cancels it, on the second press.
    pub fn end_thread(&mut self, action: ThreadAction) {
        let Some(id) = self.coding_ui.selected.clone() else { return };
        if self.coding_ui.confirm != Some(action) {
            self.coding_ui.confirm = Some(action);
            return;
        }
        if self.coding_ui.acting {
            return;
        }
        self.coding_ui.confirm = None;
        self.coding_ui.acting = true;
        self.run_with(
            move |c| match action {
                ThreadAction::Archive => c.archive_coding(&id, false),
                ThreadAction::Discard => c.archive_coding(&id, true),
                ThreadAction::Cancel => c.cancel_coding(&id),
            },
            |s, _, _| {
                s.coding_ui.acting = false;
                s.reload_thread();
                s.load_coding();
            },
            |s, e, _| {
                s.coding_ui.acting = false;
                s.fail(e);
            },
        );
    }

    pub fn new_thread_form(&mut self) {
        if self.outposts.data.is_none() {
            self.load_outposts();
        }
        self.coding_ui.form = Some(StartForm::new(self.default_model.as_ref()));
        self.coding_ui.selected = None;
        self.menu = None;
    }

    pub fn start_thread(&mut self) {
        let Some(form) = self.coding_ui.form.as_mut().filter(|f| !f.busy) else { return };
        let start = form.start();
        if let Some(problem) = start.problem() {
            form.error = Some(problem.to_string());
            return;
        }
        form.busy = true;
        form.error = None;
        self.run_with(
            move |c| c.start_coding(&start),
            |s, created, _| {
                s.coding_ui.form = None;
                s.open_thread(&created.id);
                s.load_coding();
            },
            |s, e, _| {
                if e.is_unauthorized() {
                    return s.fail(e);
                }
                if let Some(form) = s.coding_ui.form.as_mut() {
                    form.busy = false;
                    form.error = Some(e.message());
                }
            },
        );
    }

    // ---- chats ----

    /// Asks the model again in the open chat, after a failed run.
    pub fn retry_chat(&mut self) {
        if let Some(id) = self.active_chat_id().map(str::to_string) {
            self.run(move |c| c.retry(&id), |_, _, _| {});
        }
    }

    /// Has a queued message join the agent's work now.
    pub fn steer_queued(&mut self, id: i64) {
        if let Some(chat) = self.active_chat_id().map(str::to_string) {
            self.run(move |c| c.steer_queued(&chat, id), |_, _, _| {});
        }
    }

    pub fn cancel_queued(&mut self, id: i64) {
        if let Some(chat) = self.active_chat_id().map(str::to_string) {
            self.run(move |c| c.cancel_queued(&chat, id), |_, _, _| {});
        }
    }

    // ---- files ----

    pub fn begin_create(&mut self, what: Creating) {
        self.files_ui.creating = Some(what);
        self.files_ui.name.clear();
        self.files_ui.name.focused = true;
    }

    /// Makes the file or folder named in the field, inside the folder being browsed.
    pub fn finish_create(&mut self) {
        let Some(what) = self.files_ui.creating else { return };
        let name = self.files_ui.name.text.trim().to_string();
        if !valid_file_name(&name) {
            return self.say("Use a plain name: no slashes, and not empty.");
        }
        let path = format!("{}/{name}", self.canvas.dir.trim_end_matches('/'));
        self.files_ui.creating = None;
        self.files_ui.name.clear();
        let target = path.clone();
        self.run_with(
            move |c| match what {
                Creating::File => c.write_file(&target, "", None, true).map(|_| ()),
                Creating::Folder => c.create_folder(&target),
            },
            move |s, _, _| {
                s.load_files();
                if what == Creating::File {
                    s.open_file(&path);
                    if let Some(file) = s.canvas.file.as_mut() {
                        file.editing = true;
                    }
                }
            },
            |s, e, _| match e {
                Error::Conflict { .. } => s.say("There is already something with that name."),
                e => s.fail(e),
            },
        );
    }

    pub fn delete_path(&mut self, path: &str) {
        self.files_ui.confirm_delete = None;
        if self.canvas.file.as_ref().is_some_and(|f| f.path == path || f.path.starts_with(&format!("{path}/"))) {
            self.close_file();
        }
        let target = path.to_string();
        self.run_with(
            move |c| c.delete_file(&target),
            |s, _, _| {
                s.say("Deleted");
                s.load_files();
                s.files_ui.asked = "\u{0}".into();
            },
            |s, e, _| s.fail(e),
        );
    }

    /// A changed search looks through the folders once the typing pauses.
    fn files_tick(&mut self, now: f64, tx: &mut Tx) -> bool {
        let wanted = self.files_ui.search.text.trim().to_string();
        if wanted == self.files_ui.asked {
            self.files_ui.due = None;
            return false;
        }
        let due = *self.files_ui.due.get_or_insert(now + SEARCH_DELAY);
        if now < due {
            tx.wake_after(std::time::Duration::from_millis(100));
            return false;
        }
        self.files_ui.due = None;
        self.files_ui.asked = wanted.clone();
        self.files_ui.generation += 1;
        let generation = self.files_ui.generation;
        if wanted.is_empty() {
            self.files_ui.results = Loadable::default();
            return true;
        }
        self.files_ui.results.loading = true;
        let root = self.canvas.dir.clone();
        self.run_with(
            move |c| c.search_files(&root, &wanted),
            move |s, found, _| {
                if s.files_ui.generation == generation {
                    s.files_ui.results = loaded(found);
                }
            },
            move |s, e, _| {
                if e.is_unauthorized() {
                    return s.fail(e);
                }
                if s.files_ui.generation == generation {
                    s.files_ui.results = Loadable { data: None, loading: false, error: Some(e.message()) };
                }
            },
        );
        true
    }

    /// The per-frame work of the pages: debounced searches.
    pub fn tick_pages(&mut self, now: f64, tx: &mut Tx) -> bool {
        let a = self.memory_tick(now, tx);
        let b = self.files_tick(now, tx);
        let d = self.mcp_tick(now, tx);
        let c = if self.is_view_loading() {
            self.spin_phase = ((now * 1.15) % 1.0) as f32;
            true
        } else {
            false
        };
        a | b | d
    }

    // ---- menus ----

    pub fn toggle_menu(&mut self, menu: Menu) {
        self.menu = if self.menu == Some(menu) { None } else { Some(menu) };
    }
}

/// What the Settings page shows for a boolean.
pub fn on_off(on: bool) -> &'static str {
    if on { "On" } else { "Off" }
}
