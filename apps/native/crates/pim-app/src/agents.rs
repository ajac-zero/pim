//! The Agents page's state and requests: reading the person's agents, the draft of the one being changed or made, and
//! deleting one. `view/agents.rs` draws it. Every request runs off the UI thread through [`Pim::run_with`].

use std::collections::HashSet;

use pim_client::Error;
use pim_client::model::{Agent, ModelRef};
use rune::TextEdit;

use crate::state::{CustomizeScope, Menu, Pim, line};
use crate::tabs::{PageKind, TabKind};

/// What the form holds, to tell whether the person changed it.
#[derive(Debug, Clone, Default, PartialEq)]
struct Fields {
    name: String,
    role: String,
    instructions: String,
    model: Option<ModelRef>,
}

impl Fields {
    fn of(agent: &Agent) -> Fields {
        Fields { name: agent.name.clone(), role: agent.role.clone(), instructions: agent.instructions.clone(), model: agent.model.clone() }
    }
}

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
    /// Delete was pressed once and waits to be confirmed.
    pub confirm_delete: bool,
    pub error: Option<String>,
    /// What the form was filled with.
    filled: Fields,
    /// Tells this draft from a later one, so a late answer lands only on the draft that asked.
    serial: u64,
}

impl AgentEdit {
    fn new(agent: Option<&Agent>, serial: u64) -> AgentEdit {
        let filled = agent.map(Fields::of).unwrap_or_default();
        let mut instructions = TextEdit::new(filled.instructions.as_str());
        instructions.set_single_line(false);
        AgentEdit {
            id: agent.map(|a| a.id.clone()),
            name: line(&filled.name),
            role: line(&filled.role),
            instructions,
            model: filled.model.clone(),
            saving: false,
            confirm_delete: false,
            error: None,
            filled,
            serial,
        }
    }

    fn fields(&self) -> Fields {
        Fields {
            name: self.name.text.trim().to_string(),
            role: self.role.text.trim().to_string(),
            instructions: self.instructions.text.clone(),
            model: self.model.clone(),
        }
    }

    fn changed(&self) -> bool {
        self.fields() != self.filled
    }
}

#[derive(Default)]
pub struct AgentsPage {
    pub edit: Option<AgentEdit>,
    pub loading: bool,
    /// Why the list could not be read; the last list stays shown.
    pub error: Option<String>,
    /// Agents whose deletion is on its way.
    pub deleting: HashSet<String>,
    /// Numbers the reads of the list, so that only the newest one's answer is kept.
    reads: u64,
    drafts: u64,
}

impl Pim {
    pub fn load_agents(&mut self) {
        if self.conn.is_none() {
            return;
        }
        self.agents_page.reads += 1;
        let read = self.agents_page.reads;
        self.agents_page.loading = true;
        self.agents_page.error = None;
        self.run_with(
            |c| c.agents(),
            move |s, agents, _| {
                if s.agents_page.reads != read {
                    return;
                }
                s.agents_page.loading = false;
                s.agents_page.error = None;
                s.agents = agents;
                s.request_agent_icons();
                s.follow_agent_changes();
            },
            move |s, e, _| {
                if e.is_unauthorized() {
                    return s.fail(e);
                }
                if s.agents_page.reads != read {
                    return;
                }
                s.agents_page.loading = false;
                s.agents_page.error = Some(e.message());
                // The page says it itself; anywhere else it is a line over the window.
                if s.active_page() != Some(PageKind::Agents) {
                    s.say(e.message());
                }
            },
        );
    }

    /// Brings the open draft up to what was just read, unless the person has typed in it.
    fn follow_agent_changes(&mut self) {
        let Some(edit) = self.agents_page.edit.as_ref().filter(|e| !e.saving) else { return };
        let Some(id) = edit.id.as_deref().filter(|id| !self.agents_page.deleting.contains(*id)) else { return };
        match self.agents.iter().find(|a| a.id == id) {
            None => {
                self.agents_page.edit = None;
                self.say("That agent no longer exists.");
            }
            Some(agent) if !edit.changed() && edit.filled != Fields::of(agent) => {
                self.agents_page.edit = Some(AgentEdit::new(Some(agent), edit.serial));
            }
            Some(_) => {}
        }
    }

    /// Opens an agent's form, or an empty one for a new agent. The form already open keeps what was typed in it.
    pub fn edit_agent(&mut self, id: Option<&str>) {
        self.menu = None;
        if let (Some(id), Some(edit)) = (id, self.agents_page.edit.as_ref())
            && edit.id.as_deref() == Some(id)
        {
            return;
        }
        let agent = id.and_then(|id| self.agents.iter().find(|a| a.id == id));
        self.agents_page.drafts += 1;
        self.agents_page.edit = Some(AgentEdit::new(agent, self.agents_page.drafts));
    }

    pub fn close_agent_editor(&mut self) {
        self.menu = None;
        self.agents_page.edit = None;
    }

    pub fn save_agent(&mut self) {
        let Some(edit) = self.agents_page.edit.as_mut().filter(|e| !e.saving) else { return };
        if edit.id.as_ref().is_some_and(|id| self.agents_page.deleting.contains(id)) {
            return;
        }
        let sent = edit.fields();
        if sent.name.is_empty() {
            edit.error = Some("An agent needs a name.".into());
            return;
        }
        edit.saving = true;
        edit.confirm_delete = false;
        edit.error = None;
        let (id, serial) = (edit.id.clone(), edit.serial);
        let model_changed = sent.model != edit.filled.model;
        if self.menu == Some(Menu::AgentModel) {
            self.menu = None;
        }
        let fields = sent.clone();
        self.run_with(
            move |c| {
                let mut agent = match &id {
                    Some(id) => c.update_agent(id, &fields.name, &fields.role, &fields.instructions)?,
                    None => c.create_agent(&fields.name, &fields.role, "", &fields.instructions)?,
                };
                // The agent is saved by now even if its model is refused. The form has to know, or saving again would
                // make a second one.
                let refused = if model_changed { c.set_agent_model(&agent.id, fields.model.as_ref()).err() } else { None };
                if model_changed && refused.is_none() {
                    agent.model = fields.model;
                }
                Ok((agent, refused))
            },
            move |s, (agent, refused), _| s.agent_saved(serial, sent, agent, refused),
            move |s, e, _| {
                if e.is_unauthorized() {
                    return s.fail(e);
                }
                // Gone: the list is read again, which closes the form.
                let gone = matches!(e, Error::Status { status: 404, .. });
                match s.agents_page.edit.as_mut().filter(|edit| edit.serial == serial) {
                    Some(edit) => {
                        edit.saving = false;
                        edit.error = Some(e.message());
                    }
                    None => s.say(e.message()),
                }
                if gone {
                    s.load_agents();
                }
            },
        );
    }

    fn agent_saved(&mut self, serial: u64, sent: Fields, agent: Agent, refused: Option<Error>) {
        match self.agents.iter_mut().find(|a| a.id == agent.id) {
            Some(listed) => *listed = agent.clone(),
            None => self.agents.push(agent.clone()),
        }
        self.request_agent_icons();
        if let Some(edit) = self.agents_page.edit.as_mut().filter(|e| e.serial == serial) {
            edit.saving = false;
            edit.id = Some(agent.id.clone());
            // What was typed while it saved stays in the form.
            let typed_since = edit.fields() != sent;
            edit.filled = Fields::of(&agent);
            if let Some(e) = &refused {
                edit.error = Some(format!("Saved, but the model was not changed: {}", e.message()));
            } else if !typed_since {
                *edit = AgentEdit::new(Some(&agent), serial);
            }
        }
        match refused {
            Some(e) if e.is_unauthorized() => return self.fail(e),
            Some(e) if self.agents_page.edit.as_ref().is_none_or(|edit| edit.serial != serial) => self.say(e.message()),
            Some(_) => {}
            None => self.say("Saved"),
        }
        self.load_agents();
    }

    /// Deletes the agent whose deletion was confirmed. Pim keeps the last agent, so that one is never asked for.
    pub fn delete_agent(&mut self) {
        let Some(edit) = self.agents_page.edit.as_mut().filter(|e| e.confirm_delete && !e.saving) else { return };
        let Some(id) = edit.id.clone() else { return };
        if self.agents.len() < 2 || !self.agents_page.deleting.insert(id.clone()) {
            return;
        }
        edit.error = None;
        let name = self.agents.iter().find(|a| a.id == id).map(|a| a.name.clone()).unwrap_or_else(|| "The agent".into());
        let (asked, done, failed) = (id.clone(), id.clone(), id);
        self.run_with(
            move |c| c.delete_agent(&asked),
            move |s, _, _| {
                s.agents_page.deleting.remove(&done);
                s.forget_agent(&done);
                s.say(format!("{name} deleted"));
                s.load_agents();
            },
            move |s, e, _| {
                s.agents_page.deleting.remove(&failed);
                if e.is_unauthorized() {
                    return s.fail(e);
                }
                match s.agents_page.edit.as_mut().filter(|edit| edit.id.as_deref() == Some(failed.as_str())) {
                    Some(edit) => edit.error = Some(e.message()),
                    None => s.say(e.message()),
                }
                // It may be gone already, or be the last one by now.
                s.load_agents();
            },
        );
    }

    /// Drops a deleted agent from the list, its form, and everything that would still start a chat with it.
    fn forget_agent(&mut self, id: &str) {
        self.agents.retain(|a| a.id != id);
        if self.agents_page.edit.as_ref().is_some_and(|e| e.id.as_deref() == Some(id)) {
            self.close_agent_editor();
        }
        if self.new_tab.agent.as_deref() == Some(id) {
            self.new_tab.agent = None;
        }
        for tab in &mut self.tabs.tabs {
            if let TabKind::NewChat { agent_id } = &mut tab.kind
                && agent_id.as_deref() == Some(id)
            {
                *agent_id = None;
            }
        }
        if self.customize_scope == CustomizeScope::Agent(id.to_string()) {
            self.customize_scope = CustomizeScope::Global;
        }
    }
}
