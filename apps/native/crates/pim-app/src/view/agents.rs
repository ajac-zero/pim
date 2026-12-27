//! The Agents page: the person's agents and the form of the one chosen. Side by side where there is room; on a phone or
//! in a narrow window the two take turns, with a Back button to the list.

use pim_client::model::{Agent, ModelRef};
use rune::{El, ScrollSpec, col, row, spacer, text, text_input};
use rune_kit::{ControlSize, Kit, Select, SelectOption};

use crate::agents::AgentEdit;
use crate::state::{Menu, Pim};
use crate::theme::Tokens;
use crate::view::pages::{note, page, row_card};
use crate::widgets::*;

/// Narrower than this, the list and the form take turns.
const SPLIT_FROM: f32 = 660.0;
const LIST_WIDTH: f32 = 288.0;

pub fn agents(s: &Pim, t: &Tokens, k: &Kit, width: f32, layer: &mut Vec<El>) -> El {
    let new = pill("agents-new", "New agent", t, |s| s.edit_agent(None));
    // Each form scrolls and takes focus on its own.
    let form_key = format!("agents-form-{}", s.agents_page.edit.as_ref().and_then(|e| e.id.as_deref()).unwrap_or("new"));
    if !t.phone && width >= SPLIT_FROM {
        let form = match &s.agents_page.edit {
            Some(edit) => agent_form(s, edit, t, k, layer),
            None => meta("Choose an agent to see and change it, or make a new one.", t.muted_foreground).wrap(),
        };
        let head =
            row().w_full().h(48.0).px(16.0).gap(10.0).center_y().child(text("Agents").font(t.title_font(600.0)).color(t.foreground)).child(spacer()).child(new);
        return row()
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .child(
                col().key("agents-list").w(LIST_WIDTH).h_full().min_h(0.0).border_sides([0.0, 1.0, 0.0, 0.0], t.border).child(head).child(
                    col()
                        .key("agents-list-rows")
                        .w_full()
                        .grow(1.0)
                        .min_h(0.0)
                        .scroll(ScrollSpec { stick_bottom: false })
                        .child(col().w_full().px(12.0).pb(16.0).child(agent_list(s, t))),
                ),
            )
            .child(
                col()
                    .key(form_key)
                    .grow(1.0)
                    .min_w(0.0)
                    .h_full()
                    .min_h(0.0)
                    .scroll(ScrollSpec { stick_bottom: false })
                    .child(row().w_full().justify_center().child(col().w_full().max_w(640.0).px(20.0).py(20.0).child(form))),
            );
    }
    match &s.agents_page.edit {
        Some(edit) => {
            let back = row().w_full().child(ghost("agents-back", "‹ All agents", t, |s| s.close_agent_editor()));
            let body = col().w_full().gap(10.0).child(back).child(agent_form(s, edit, t, k, layer));
            col().key(form_key).w_full().grow(1.0).min_h(0.0).child(page(s, t, "Agents", None, body))
        }
        None => col().key("agents-list").w_full().grow(1.0).min_h(0.0).child(page(s, t, "Agents", Some(new), agent_list(s, t))),
    }
}

/// The agents, or why there are none to show.
fn agent_list(s: &Pim, t: &Tokens) -> El {
    let mut list = col().w_full().gap(8.0);
    if s.agents_page.error.is_some() {
        list = list.child(
            col()
                .key("agents-load-error")
                .w_full()
                .gap(6.0)
                .child(meta("Could not load your agents.", t.foreground))
                .child(note(&s.agents_page.error, t))
                .child(row().child(pill("agents-retry", "Try again", t, |s| s.refresh_agents_and_models()))),
        );
    }
    if s.agents.is_empty() {
        if s.agents_page.loading {
            list = list.child(meta("Loading…", t.muted_foreground).key("agents-loading"));
        } else if s.agents_page.error.is_none() {
            list = list.child(meta("No agents yet", t.muted_foreground).key("agents-empty"));
        }
    }
    for agent in &s.agents {
        list = list.child(agent_row(s, agent, t));
    }
    list
}

fn model_name(s: &Pim, model: &ModelRef) -> String {
    s.models.iter().find(|c| c.provider == model.provider && c.id == model.id).map(|c| s.model_title(c)).unwrap_or_else(|| model.id.clone())
}

fn agent_row(s: &Pim, agent: &Agent, t: &Tokens) -> El {
    let id = agent.id.clone();
    let editing = s.agents_page.edit.as_ref().and_then(|e| e.id.as_deref()) == Some(agent.id.as_str());
    let model = agent.model.as_ref().map(|m| model_name(s, m)).unwrap_or_else(|| "Default model".into());
    let role = if agent.role.is_empty() { "Agent" } else { &agent.role };
    let mut card = row_card(t);
    if editing {
        card = card.fill(t.secondary).border(1.0, t.primary);
    }
    card.key(format!("agent-row-{}", agent.id))
        .role("button")
        .label(format!("Edit {}, {role}, {model}", agent.name))
        .checked(editing)
        .focusable(true)
        .hover_fill(t.secondary)
        .child(agent_avatar(s, Some(agent), &agent.name, 30.0, t))
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(2.0)
                .child(
                    row()
                        .w_full()
                        .gap(8.0)
                        .center_y()
                        .child(text(agent.name.clone()).font(font(BODY, 400.0)).color(t.foreground).truncate().shrink())
                        .children(agent.default.then(|| tag("Default", t))),
                )
                .child(meta(&format!("{role} · {model}"), t.muted_foreground).truncate().shrink()),
        )
        .on_press(move |s: &mut Pim| s.edit_agent(Some(&id)))
}

fn agent_form(s: &Pim, edit: &AgentEdit, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let listed = edit.id.as_ref().and_then(|id| s.agents.iter().find(|a| a.id == *id));
    let deleting = edit.id.as_ref().is_some_and(|id| s.agents_page.deleting.contains(id));

    let title = listed.map(|a| a.name.clone()).unwrap_or_else(|| if edit.id.is_some() { "Edit agent".into() } else { "New agent".into() });
    let mut head = row().w_full().gap(10.0).center_y();
    if let Some(agent) = listed {
        head = head.child(agent_avatar(s, Some(agent), &agent.name, 34.0, t));
    }
    head = head.child(text(title).key("agent-title").font(t.body_font(600.0)).color(t.foreground).truncate().shrink().grow(1.0));
    if let Some(agent) = listed {
        if agent.default {
            head = head.child(tag("Default", t));
        }
        let id = agent.id.clone();
        head = head.child(pill("agent-chat", "Chat", t, move |s| s.new_chat(Some(id.clone()))));
    }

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
    options.extend(s.model_options());
    // A model Pim no longer offers is still the one the agent names.
    if let Some(model) = &edit.model
        && !s.models.iter().any(|c| c.provider == model.provider && c.id == model.id)
    {
        options.push(SelectOption::new(format!("{}|{}", model.provider, model.id), model.id.clone()));
    }
    let current = edit.model.as_ref().map(|m| format!("{}|{}", m.provider, m.id)).unwrap_or_else(|| "default".into());
    let model = Select::options("agent-model", options)
        .current(Some(&current))
        .open(s.menu == Some(Menu::AgentModel))
        .control_size(ControlSize::Large)
        .on_toggle(|s: &mut Pim| s.toggle_menu(Menu::AgentModel))
        .on_close(|s: &mut Pim| s.menu = None)
        .on_choose(|s: &mut Pim, id: &str, _| {
            if let Some(edit) = s.agents_page.edit.as_mut() {
                edit.model = id.split_once('|').map(|(provider, id)| ModelRef { provider: provider.into(), id: id.into() });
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
        .child(head)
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
    card = card.child(
        row()
            .gap(8.0)
            .center_y()
            .child(primary("agent-save", if edit.saving { "Saving…" } else { "Save" }, t, !edit.saving && !deleting, |s| s.save_agent()))
            .child(pill("agent-cancel", "Cancel", t, |s| s.close_agent_editor())),
    );
    match listed {
        Some(agent) => card.child(hairline_h(t)).child(delete_agent(s, edit, &agent.name, deleting, t)),
        None => card,
    }
}

/// Delete, then what it takes with it and a second press to mean it.
fn delete_agent(s: &Pim, edit: &AgentEdit, name: &str, deleting: bool, t: &Tokens) -> El {
    if s.agents.len() < 2 {
        return meta("This is your only agent, so it can't be deleted. Make another first.", t.muted_foreground).key("agent-delete-last").wrap();
    }
    if !edit.confirm_delete && !deleting {
        return row().child(ghost("agent-delete", "Delete agent…", t, |s| {
            if let Some(edit) = s.agents_page.edit.as_mut() {
                edit.confirm_delete = true;
                edit.error = None;
            }
        }));
    }
    let enabled = !deleting && !edit.saving;
    let mut confirm = primary("agent-delete-confirm", if deleting { "Deleting…" } else { "Delete" }, t, enabled, |s| s.delete_agent());
    if enabled {
        confirm = confirm.fill(t.destructive);
    }
    let mut buttons = row().gap(8.0).center_y().child(confirm);
    if !deleting {
        buttons = buttons.child(pill("agent-delete-keep", "Keep", t, |s| {
            if let Some(edit) = s.agents_page.edit.as_mut() {
                edit.confirm_delete = false;
            }
        }));
    }
    col()
        .key("agent-delete-question")
        .w_full()
        .gap(8.0)
        .child(text(format!("Delete {name}? This can't be undone.")).font(t.body_font(500.0)).color(t.foreground).wrap())
        .child(meta("Its triggers stop working, and anything you published or shared from it is taken down.", t.muted_foreground).wrap())
        .child(buttons)
}
