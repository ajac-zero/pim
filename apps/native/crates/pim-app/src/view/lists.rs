//! The pages that list what Pim keeps: agents, triggers and schedules, memory, and notifications.

use pim_client::model::{Agent, MemoryEntry, Notification, Trigger, TriggerRun};
use rune::{El, col, el, row, spacer, text, text_input};
use rune_kit::{ControlSize, Kit, Select, SelectOption};

use crate::hub::AgentEdit;
use crate::state::{Loadable, Menu, Pim};
use crate::theme::Tokens;
use crate::view::chat::approval_card;
use crate::view::pages::{note, page, row_card};
use crate::widgets::*;

fn empty_or_loading<T>(slot: &Loadable<T>, none: &str, t: &Tokens) -> Option<El> {
    match slot {
        Loadable { data: None, loading: true, .. } => Some(meta("Loading…", t.muted_foreground)),
        Loadable { data: None, error: Some(_), .. } => None,
        Loadable { data: Some(_), .. } => None,
        _ => Some(meta(none, t.muted_foreground)),
    }
}

// ---- agents ----

pub fn agents(s: &Pim, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let mut body = col().w_full().gap(10.0);
    if let Some(edit) = &s.agents_page.edit {
        body = body.child(agent_editor(s, edit, t, k, layer));
    }
    if s.agents.is_empty() {
        body = body.child(meta("No agents yet", t.muted_foreground));
    }
    for agent in &s.agents {
        body = body.child(agent_row(s, agent, t));
    }
    page(s, t, "Agents", Some(pill("agents-new", "New agent", t, |s| s.edit_agent(None))), body)
}

fn agent_row(s: &Pim, agent: &Agent, t: &Tokens) -> El {
    let id = agent.id.clone();
    let editing = s.agents_page.edit.as_ref().and_then(|e| e.id.as_deref()) == Some(agent.id.as_str());
    let model = agent
        .model
        .as_ref()
        .and_then(|m| s.models.iter().find(|c| c.provider == m.provider && c.id == m.id))
        .map(|m| m.display_name().to_string())
        .or_else(|| agent.model.as_ref().map(|m| m.id.clone()))
        .unwrap_or_else(|| "Default model".into());
    row_card(t)
        .key(format!("agent-row-{}", agent.id))
        .role("button")
        .label(format!("Edit {}", agent.name))
        .checked(editing)
        .focusable(true)
        .hover_fill(t.secondary)
        .child(agent_avatar(s, Some(agent), &agent.name, 30.0, t))
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(2.0)
                .child(text(agent.name.clone()).font(font(BODY, 400.0)).color(t.foreground).truncate().shrink())
                .child(meta(&format!("{} · {model}", if agent.role.is_empty() { "Agent" } else { &agent.role }), t.muted_foreground).truncate().shrink()),
        )
        .child(if agent.default { tag("Default", t) } else { el().size(0.0, 0.0) })
        .on_press(move |s: &mut Pim| s.edit_agent(Some(&id)))
}

fn agent_editor(s: &Pim, edit: &AgentEdit, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let single = |key: &str, label: &str, value: &rune::TextEdit, f: fn(&mut Pim) -> &mut rune::TextEdit| {
        text_input(value, font(BODY, 400.0)).key(key.to_string()).label(label.to_string()).color(t.foreground).grow(1.0).on_edit(f)
    };
    let name = single("agent-name", "Name", &edit.name, |s| &mut s.agents_page.edit.as_mut().expect("an agent is being edited").name);
    let role = single("agent-role", "Role", &edit.role, |s| &mut s.agents_page.edit.as_mut().expect("an agent is being edited").role);
    let instructions = text_input(&edit.instructions, font(BODY, 400.0))
        .key("agent-instructions")
        .label("Instructions")
        .placeholder("How this agent should work", t.muted_foreground)
        .color(t.foreground)
        .w_full()
        .min_h(110.0)
        .max_h(260.0)
        .return_inserts_newline(true)
        .on_edit(|s: &mut Pim| &mut s.agents_page.edit.as_mut().expect("an agent is being edited").instructions);
    let mut options = vec![SelectOption::new("default", "Default model")];
    options.extend(s.models.iter().map(|m| SelectOption::new(format!("{}|{}", m.provider, m.id), m.display_name().to_string())));
    let current = edit.model.as_ref().map(|m| format!("{}|{}", m.provider, m.id)).unwrap_or_else(|| "default".into());
    let model = Select::options("agent-model", options)
        .current(Some(&current))
        .open(s.menu == Some(Menu::AgentModel))
        .control_size(ControlSize::Large)
        .on_toggle(|s: &mut Pim| s.toggle_menu(Menu::AgentModel))
        .on_close(|s: &mut Pim| s.menu = None)
        .on_choose(|s: &mut Pim, id: &str, _| {
            if let Some(edit) = s.agents_page.edit.as_mut() {
                edit.model = id.split_once('|').map(|(provider, id)| pim_client::model::ModelRef { provider: provider.into(), id: id.into() });
            }
            s.menu = None;
        })
        .build(k, layer)
        .label("Model");
    let mut card = col()
        .key("agent-editor")
        .w_full()
        .px(16.0)
        .py(16.0)
        .gap(12.0)
        .radius(12.0)
        .border(1.0, t.border)
        .child(text(if edit.id.is_some() { "Edit agent" } else { "New agent" }.to_string()).font(font(BODY, 500.0)).color(t.foreground))
        .child(field("Name", name, t))
        .child(field("Role", role, t))
        .child(
            col()
                .w_full()
                .gap(6.0)
                .child(meta("Instructions", t.muted_foreground))
                .child(col().w_full().px(12.0).py(10.0).radius(12.0).fill(t.background).border(1.0, t.input).child(instructions)),
        )
        .child(col().w_full().gap(6.0).child(meta("Model", t.muted_foreground)).child(row().child(model)));
    if let Some(error) = &edit.error {
        card = card.child(text(error.clone()).key("agent-error").font(font(META, 400.0)).color(t.destructive).wrap());
    }
    card.child(row().gap(8.0).child(primary("agent-save", if edit.saving { "Saving…" } else { "Save" }, t, !edit.saving, |s| s.save_agent())).child(pill(
        "agent-cancel",
        "Cancel",
        t,
        |s| s.agents_page.edit = None,
    )))
}

// ---- triggers and schedules ----

pub fn triggers(s: &Pim, t: &Tokens) -> El {
    let list = &s.triggers.list;
    let mut body = col().w_full().gap(10.0).child(note(&list.error, t));
    if let Some(line) = empty_or_loading(list, "No triggers or schedules yet. Ask an agent to set one up.", t) {
        body = body.child(line);
    }
    if let Some(items) = &list.data {
        if items.is_empty() {
            body = body.child(meta("No triggers or schedules yet. Ask an agent to set one up.", t.muted_foreground));
        }
        for trigger in items {
            body = body.child(trigger_card(s, trigger, t));
        }
    }
    page(s, t, "Triggers", Some(ghost("triggers-refresh", "Refresh", t, |s| s.load_triggers())), body)
}

fn trigger_card(s: &Pim, trigger: &Trigger, t: &Tokens) -> El {
    let id = trigger.id.clone();
    let selected = s.triggers.selected.as_deref() == Some(trigger.id.as_str());
    let (state, color) = match trigger.lifecycle.as_str() {
        "enabled" if trigger.health_note().is_some() => ("Active", t.agent(Some("amber"))),
        "enabled" => ("Active", t.success),
        "paused" => ("Paused", t.muted_foreground),
        "draft" => ("Draft", t.muted_foreground),
        "ended" => ("Ended", t.muted_foreground),
        _ => ("Unknown", t.muted_foreground),
    };
    let title = if trigger.label.is_empty() { pim_client::transcript::truncate(&trigger.instruction, 60) } else { trigger.label.clone() };
    let next = match (trigger.enabled(), trigger.next_run_at()) {
        (true, Some(at)) => format!(" · Next {}", ahead(s.now(), at)),
        _ => String::new(),
    };
    let mut meta_line = format!("{state} · {}{next}", trigger.source_summary());
    if let Some(note) = trigger.health_note() {
        meta_line.push_str(&format!(" · {note}"));
    }
    let mut actions = row().gap(6.0).center_y();
    if trigger.enabled() || trigger.paused() {
        let (tid, paused) = (trigger.id.clone(), trigger.paused());
        actions = actions.child(pill(&format!("trigger-toggle-{}", trigger.id), if paused { "Resume" } else { "Pause" }, t, move |s| s.toggle_trigger(&tid)));
    }
    let delete: El = if s.triggers.confirm_delete.as_deref() == Some(trigger.id.as_str()) {
        let confirm = trigger.id.clone();
        row().gap(6.0).child(pill(&format!("trigger-delete-cancel-{}", trigger.id), "Keep", t, |s| s.triggers.confirm_delete = None)).child(pill(
            &format!("trigger-delete-confirm-{}", trigger.id),
            "Delete",
            t,
            move |s| s.delete_trigger(&confirm),
        ))
    } else {
        let tid = trigger.id.clone();
        pill(&format!("trigger-delete-{}", trigger.id), "Delete", t, move |s| s.triggers.confirm_delete = Some(tid.clone()))
    };
    actions = actions.child(delete);
    let head = row_card(t)
        .key(format!("trigger-{}", trigger.id))
        .role("button")
        .label(title.clone())
        .checked(selected)
        .focusable(true)
        .hover_fill(t.secondary)
        .child(icon_el(LucideIcon::Clock, 16.0, color))
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(2.0)
                .child(text(title).font(font(BODY, 400.0)).color(t.foreground).truncate().shrink())
                .child(meta(&meta_line, t.muted_foreground).truncate().shrink()),
        )
        .on_press(move |s: &mut Pim| s.select_trigger(&id));
    let mut card = col().w_full().gap(6.0).child(head);
    if selected {
        card = card.child(row().w_full().px(16.0).child(spacer()).child(actions)).child(runs_list(s, trigger, t));
    }
    card
}

fn runs_list(s: &Pim, trigger: &Trigger, t: &Tokens) -> El {
    let mut list = col().key(format!("trigger-runs-{}", trigger.id)).w_full().px(16.0).gap(4.0).child(meta("Recent runs", t.muted_foreground));
    match s.triggers.runs.get(&trigger.id) {
        None | Some(Loadable { data: None, loading: true, .. }) => list = list.child(meta("Loading…", t.muted_foreground)),
        Some(Loadable { error: Some(e), .. }) => list = list.child(note(&Some(e.clone()), t)),
        Some(Loadable { data: Some(runs), .. }) if runs.is_empty() => list = list.child(meta("It has not run yet", t.muted_foreground)),
        Some(Loadable { data: Some(runs), .. }) => {
            for run in runs {
                list = list.child(run_row(s, run, t));
            }
        }
        _ => {}
    }
    list
}

fn run_row(s: &Pim, run: &TriggerRun, t: &Tokens) -> El {
    let ok = matches!(run.state.as_str(), "completed" | "accepted" | "running");
    let bad = matches!(run.state.as_str(), "failed" | "outcome_unknown" | "missed");
    let line = row()
        .key(format!("run-{}", run.id))
        .w_full()
        .h(28.0)
        .gap(8.0)
        .center_y()
        .child(dot(
            6.0,
            if bad {
                t.destructive
            } else if ok {
                t.success
            } else {
                t.muted_foreground
            },
        ))
        .child(meta(&run.state.replace('_', " "), t.foreground))
        .child(meta(&format!("{} ago", ago(s.now(), run.due_at)), t.muted_foreground));
    match run.chat_id.clone() {
        Some(chat) => line.role("button").label("Open the run's chat").focusable(true).hover_fill(t.muted).on_press(move |s: &mut Pim| s.open_chat(&chat)),
        None => line,
    }
}

// ---- memory ----

pub fn memory(s: &Pim, t: &Tokens) -> El {
    let page_state = &s.memory;
    let search = text_input(&page_state.search, font(BODY, 400.0))
        .key("memory-search")
        .label("Search memories")
        .placeholder("Search memories", t.muted_foreground)
        .color(t.foreground)
        .grow(1.0)
        .on_edit(|s: &mut Pim| &mut s.memory.search)
        .on_submit(|s: &mut Pim, _| s.load_memory_entries());
    let mut body = col().w_full().gap(10.0).child(
        row()
            .w_full()
            .h(40.0)
            .px(12.0)
            .radius(12.0)
            .gap(8.0)
            .center_y()
            .fill(t.muted)
            .child(icon_el(LucideIcon::Search, 14.5, t.muted_foreground))
            .child(search),
    );
    if let Some(summary) = &page_state.summary.data {
        let mut chips = row().w_full().gap(6.0);
        for scope in &summary.scopes {
            let selected = page_state.scope.as_deref() == Some(scope.key.as_str());
            let key = scope.key.clone();
            chips = chips.child(
                row()
                    .key(format!("memory-scope-{}", scope.key))
                    .h(26.0)
                    .px(10.0)
                    .radius(13.0)
                    .center()
                    .role("radio")
                    .label(scope.label())
                    .checked(selected)
                    .focusable(true)
                    .fill(if selected { t.secondary } else { rune::Color::TRANSPARENT })
                    .border(1.0, if selected { t.input } else { t.border })
                    .hover_fill(t.muted)
                    .child(text(format!("{} · {}", scope.label(), scope.count)).font(font(12.0, 400.0)).color(if selected {
                        t.foreground
                    } else {
                        t.muted_foreground
                    }))
                    .on_press(move |s: &mut Pim| s.choose_memory_scope(Some(key.clone()))),
            );
        }
        body = body.child(chips);
    }
    body = body.child(note(&page_state.entries.error, t));
    match &page_state.entries {
        Loadable { data: None, loading: true, .. } => body = body.child(meta("Loading…", t.muted_foreground)),
        Loadable { data: Some(entries), .. } if entries.is_empty() => {
            body = body.child(meta(if page_state.asked.is_empty() { "No memories yet" } else { "No memories match" }, t.muted_foreground))
        }
        Loadable { data: Some(entries), .. } => {
            for entry in entries {
                body = body.child(memory_row(entry, t));
            }
        }
        _ => {}
    }
    page(s, t, "Memory", Some(ghost("memory-refresh", "Refresh", t, |s| s.load_memory())), body)
}

fn memory_row(entry: &MemoryEntry, t: &Tokens) -> El {
    row_card(t).key(format!("memory-entry-{}", entry.id_text())).child(icon_el(LucideIcon::BookOpen, 16.0, t.muted_foreground)).child(
        col()
            .grow(1.0)
            .min_w(0.0)
            .gap(2.0)
            .child(text(entry.text.clone()).font(font(BODY, 400.0)).color(t.foreground).wrap().selectable(true))
            .child(meta(&format!("{}{}", entry.scope, if entry.date.is_empty() { String::new() } else { format!(" · {}", entry.date) }), t.muted_foreground)),
    )
}

// ---- notifications ----

pub fn notifications(s: &Pim, t: &Tokens) -> El {
    let list = &s.notifications;
    let mut body = col().w_full().gap(8.0).child(note(&list.error, t));
    if let Some(line) = empty_or_loading(list, "No notifications", t) {
        body = body.child(line);
    }
    if let Some(items) = &list.data {
        if items.is_empty() {
            body = body.child(meta("You are all caught up", t.muted_foreground));
        }
        for n in items {
            body = body.child(notification_row(s, n, t));
        }
    }
    let unread = s.unread_notifications();
    let trailing = if unread > 0 { Some(pill("notifs-read-all", "Mark all read", t, |s| s.mark_all_notifications_read())) } else { None };
    page(s, t, "Notifications", trailing, body)
}

// ---- approvals ----

pub fn approvals(s: &Pim, t: &Tokens) -> El {
    let pending: Vec<&pim_client::model::Approval> = s.pending_approvals().collect();
    let mut body = col().w_full().gap(10.0).child(note(&s.approvals.error, t));
    if s.approvals.loading && s.approvals.data.is_none() {
        body = body.child(meta("Loading…", t.muted_foreground));
    } else if pending.is_empty() {
        body = body.child(meta("No approvals waiting. Tool calls that ask permission appear here and inline in their chats.", t.muted_foreground).wrap());
    } else {
        for a in pending {
            let mut wrap = col().w_full().gap(6.0).child(approval_card(s, a, t));
            if let Some(chat_id) = &a.session {
                let cid = chat_id.clone();
                wrap = wrap.child(row().px(4.0).child(ghost(&format!("approval-open-chat-{}", a.id), "Open chat", t, move |s| s.open_chat(&cid))));
            }
            body = body.child(wrap);
        }
    }
    page(s, t, "Approvals", Some(ghost("approvals-refresh", "Refresh", t, |s| s.load_approvals())), body)
}

fn notification_row(s: &Pim, n: &Notification, t: &Tokens) -> El {
    let (open, read) = (n.id.clone(), n.id.clone());
    let mut line = row_card(t)
        .key(format!("notif-{}", n.id))
        .role("button")
        .label(n.title.clone())
        .focusable(true)
        .hover_fill(t.secondary)
        .child(if n.unread() { dot(8.0, t.link) } else { dot(8.0, rune::Color::TRANSPARENT) })
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(2.0)
                .child(text(n.title.clone()).font(font(BODY, if n.unread() { 500.0 } else { 400.0 })).color(t.foreground).truncate().shrink())
                .child(meta(&n.body, t.muted_foreground).truncate().shrink()),
        )
        .child(meta(&ago(s.now(), n.created_at), t.muted_foreground));
    line = line.on_press(move |s: &mut Pim| s.open_notification(&open));
    if n.unread() {
        line = line.child(ghost(&format!("notif-read-{}", n.id), "Mark read", t, move |s| s.mark_notification_read(&read)));
    }
    line
}
