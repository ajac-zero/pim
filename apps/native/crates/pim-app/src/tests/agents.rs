//! The Agents page, driven like a person would against a fake Pim.

use super::pages::has_like;
use super::*;
use crate::palette::Command;

fn agent_json(id: &str, name: &str, role: &str, instructions: &str) -> Value {
    json!({ "id": id, "name": name, "role": role, "instructions": instructions, "description": "", "default": id == "ag1", "model": null })
}

fn list_json(agents: &[Value]) -> Value {
    json!({ "agents": agents })
}

fn ada() -> Value {
    agent_json("ag1", "Ada", "Researcher", "Cite sources.\nBe brief.")
}

fn bo() -> Value {
    agent_json("ag2", "Bo", "Analyst", "")
}

/// Opens the page and waits for Pim's list.
fn open_agents(h: &mut Harness) {
    let before = h.fake.count("GET", "/api/agents");
    h.rt.update(|s, _| s.open_page(PageKind::Agents));
    h.until_sent("the agents", "GET", "/api/agents", before + 1);
    h.until("the list", |s| !s.agents_page.loading);
}

fn page_with(agents: &[Value]) -> Harness {
    let mut h = Harness::boot(scenes::signed_in);
    h.fake.answer("GET", "/api/agents", 200, list_json(agents));
    open_agents(&mut h);
    h
}

fn reload(h: &mut Harness, agents: &[Value]) {
    h.fake.answer("GET", "/api/agents", 200, list_json(agents));
    h.rt.update(|s, _| s.load_agents());
    h.until("the list again", |s| !s.agents_page.loading);
    h.frames(2);
}

fn retype(h: &mut Harness, key: &str, text: &str) {
    h.click(key);
    let edit = h.rt.state.agents_page.edit.as_ref().unwrap();
    let typed = if key == "agent-name" { &edit.name } else { &edit.role };
    for _ in 0..typed.text.chars().count() {
        h.press(Key::Backspace);
    }
    h.type_text(text);
}

fn name_typed(s: &Pim) -> Option<&str> {
    s.agents_page.edit.as_ref().map(|e| e.name.text.as_str())
}

#[test]
fn agents_are_listed_edited_given_a_model_and_made() {
    let mut h = Harness::boot(scenes::signed_in);
    h.fake.answer("GET", "/api/agents", 200, list_json(&[ada(), bo()]));
    h.open_menu_page("agents");
    h.until("the list", |s| !s.agents_page.loading);
    h.frames(3);
    assert!(h.has("agent-row-ag1") && h.has("agent-row-ag2") && h.has("agents-new"));
    let tree = h.rt.accessibility_json().to_string();
    assert!(tree.contains("Edit Ada, Researcher, Default model"), "a row names the agent, its role and its model");

    h.click("agent-row-ag1");
    for key in ["agent-editor", "agent-name", "agent-role", "agent-instructions", "agent-save", "agent-row-ag2"] {
        assert!(h.has(key), "no {key}: a wide window shows the list beside the form");
    }
    assert!(has_like(&h, "agent-model"), "the model is chosen from a menu");
    retype(&mut h, "agent-name", "Ada Lovelace");
    h.rt.update(|s, _| s.agents_page.edit.as_mut().unwrap().model = Some(pim_client::model::ModelRef { provider: "own:gateway".into(), id: "small".into() }));
    h.fake.answer("PUT", "/api/agents/ag1", 200, agent_json("ag1", "Ada Lovelace", "Researcher", "Cite sources.\nBe brief."));
    h.fake.answer("PUT", "/api/agents/ag1/model", 204, json!(null));
    let mut saved = agent_json("ag1", "Ada Lovelace", "Researcher", "Cite sources.\nBe brief.");
    saved["model"] = json!({ "provider": "own:gateway", "id": "small" });
    h.fake.answer("GET", "/api/agents", 200, list_json(&[saved, bo()]));
    h.click("agent-save");
    h.until_sent("the model", "PUT", "/api/agents/ag1/model", 1);
    assert_eq!(
        h.fake.sent("PUT", "/api/agents/ag1")[0],
        json!({ "name": "Ada Lovelace", "instructions": "Cite sources.\nBe brief.", "role": "Researcher" }),
        "lines of instructions survive the form"
    );
    assert_eq!(h.fake.sent("PUT", "/api/agents/ag1/model")[0], json!({ "provider": "own:gateway", "id": "small" }));
    h.until("saved", |s| s.notice.as_deref() == Some("Saved"));
    h.until_sent("the agents read again", "GET", "/api/agents", 2);
    h.frames(3);
    assert_eq!(name_typed(&h.rt.state), Some("Ada Lovelace"), "the saved agent stays open");
    assert!(h.rt.accessibility_json().to_string().contains("Edit Ada Lovelace, Researcher"));

    // A new agent: it needs a name, and is made with what was typed.
    h.click("agents-new");
    h.click("agent-save");
    assert!(h.rt.accessibility_json().to_string().contains("An agent needs a name."));
    assert_eq!(h.fake.count("POST", "/api/agents"), 0);
    assert!(!h.has("agent-delete") && !h.has("agent-chat"), "there is nothing to delete or talk to yet");
    h.fake.answer("POST", "/api/agents", 201, agent_json("ag9", "Eve", "Eve", "Edit well"));
    h.fake.answer("GET", "/api/agents", 200, list_json(&[ada(), bo(), agent_json("ag9", "Eve", "Eve", "Edit well")]));
    h.click("agent-name");
    h.type_text("Eve");
    h.click("agent-instructions");
    h.type_text("Edit well");
    h.click("agent-save");
    h.until_sent("the new agent", "POST", "/api/agents", 1);
    assert_eq!(h.fake.sent("POST", "/api/agents")[0], json!({ "name": "Eve", "description": "", "instructions": "Edit well", "apps": [] }));
    h.until("it is open", |s| s.agents_page.edit.as_ref().is_some_and(|e| e.id.as_deref() == Some("ag9") && !e.saving));
    h.frames(3);
    assert!(h.has("agent-row-ag9") && h.has("agent-delete"));
    assert_eq!(h.fake.count("PUT", "/api/agents/ag9/model"), 0, "the default model is left alone");
}

#[test]
fn a_refused_agent_save_keeps_what_was_typed_and_says_why() {
    let mut h = page_with(&[ada(), bo()]);
    h.fake.answer("PUT", "/api/agents/ag2", 409, json!({ "error": "agent_name_taken", "message": "You already have an agent named Ada" }));
    h.click("agent-row-ag2");
    retype(&mut h, "agent-name", "Ada");
    h.click("agent-save");
    h.until("the refusal", |s| s.agents_page.edit.as_ref().is_some_and(|e| e.error.is_some()));
    h.frames(2);
    assert!(h.has("agent-error") && h.has("agent-editor"));
    assert_eq!(name_typed(&h.rt.state), Some("Ada"));
    assert!(!h.rt.state.agents_page.edit.as_ref().unwrap().saving);
}

#[test]
fn a_new_agent_whose_model_is_refused_is_not_made_twice() {
    let mut h = page_with(&[ada(), bo()]);
    let eve = agent_json("ag9", "Eve", "Eve", "");
    h.fake.answer("POST", "/api/agents", 201, eve.clone());
    h.fake.answer("PUT", "/api/agents/ag9", 200, eve.clone());
    h.fake.answer("GET", "/api/agents", 200, list_json(&[ada(), bo(), eve]));
    // Newest first: the model's own path is answered before the agent's.
    h.fake.answer("PUT", "/api/agents/ag9/model", 400, json!({ "error": "bad_request", "message": "That model is gone" }));
    h.click("agents-new");
    h.click("agent-name");
    h.type_text("Eve");
    h.rt.update(|s, _| s.agents_page.edit.as_mut().unwrap().model = Some(pim_client::model::ModelRef { provider: "own:gateway".into(), id: "gone".into() }));
    h.click("agent-save");
    h.until("the refusal", |s| s.agents_page.edit.as_ref().is_some_and(|e| e.error.is_some()));
    assert!(h.rt.state.agents_page.edit.as_ref().unwrap().error.as_ref().unwrap().contains("That model is gone"));
    h.until("the list", |s| !s.agents_page.loading);
    h.frames(2);
    h.click("agent-save");
    h.until_sent("the second try", "PUT", "/api/agents/ag9/model", 2);
    assert_eq!(h.fake.count("POST", "/api/agents"), 1);
}

#[test]
fn a_late_answer_does_not_touch_the_form_opened_meanwhile() {
    let mut h = page_with(&[ada(), bo()]);
    h.fake.answer("PUT", "/api/agents/ag1", 400, json!({ "error": "bad_request", "message": "Too long" }));
    // Both before a frame runs, so the answer arrives with the other agent open.
    h.rt.update(|s, _| {
        s.edit_agent(Some("ag1"));
        s.save_agent();
        s.edit_agent(Some("ag2"));
    });
    h.until("the refusal said", |s| s.notice.as_deref() == Some("Too long"));
    let edit = h.rt.state.agents_page.edit.as_ref().unwrap();
    assert_eq!((edit.id.as_deref(), edit.error.as_deref(), edit.saving), (Some("ag2"), None, false));
}

#[test]
fn the_list_says_it_is_loading_why_it_failed_and_reads_again() {
    let mut h = Harness::boot(|s| {
        scenes::signed_in(s);
        s.agents.clear();
    });
    h.fake.answer("GET", "/api/agents", 500, json!({ "error": "internal", "message": "Database is away" }));
    h.rt.update(|s, _| s.open_page(PageKind::Agents));
    assert!(h.rt.state.agents_page.loading);
    h.until("the failure", |s| s.agents_page.error.is_some());
    h.frames(2);
    assert!(h.has("agents-load-error") && h.has("agents-retry") && !h.has("agents-empty"));
    assert!(h.rt.accessibility_json().to_string().contains("Database is away"));
    assert_eq!(h.rt.state.notice, None, "the page says it, so no toast repeats it");

    h.fake.answer("GET", "/api/agents", 200, list_json(&[ada()]));
    h.click("agents-retry");
    h.until("the list", |s| !s.agents.is_empty());
    h.frames(2);
    assert!(h.has("agent-row-ag1") && !h.has("agents-load-error"));

    // An answer with nobody in it is said too.
    reload(&mut h, &[]);
    assert!(h.has("agents-empty") && !h.has("agent-row-ag1"));
}

#[test]
fn the_open_form_follows_pim_unless_something_was_typed() {
    let mut h = page_with(&[ada(), bo()]);
    h.click("agent-row-ag2");
    reload(&mut h, &[ada(), agent_json("ag2", "Bob", "Analyst", "")]);
    assert_eq!(name_typed(&h.rt.state), Some("Bob"));

    retype(&mut h, "agent-name", "Bobby");
    reload(&mut h, &[ada(), agent_json("ag2", "Robert", "Analyst", "")]);
    assert_eq!(name_typed(&h.rt.state), Some("Bobby"));
    h.click("agent-row-ag2");
    assert_eq!(name_typed(&h.rt.state), Some("Bobby"), "pressing the open agent again keeps what was typed");

    reload(&mut h, &[ada()]);
    assert!(h.rt.state.agents_page.edit.is_none() && !h.has("agent-editor"), "deleted elsewhere");
}

#[test]
fn deleting_asks_first_and_leaves_nothing_pointing_at_the_agent() {
    let mut h = page_with(&[ada(), bo()]);
    h.rt.state.new_tab.agent = Some("ag2".into());
    let waiting = h.rt.state.tabs.open_new_chat(Some("ag2".into()));
    h.rt.update(|s, _| s.open_page(PageKind::Agents));
    h.frames(2);
    h.click("agent-row-ag2");
    h.click("agent-delete");
    assert!(h.has("agent-delete-question"));
    assert!(h.rt.accessibility_json().to_string().contains("Delete Bo? This can't be undone."));
    h.click("agent-delete-keep");
    assert!(!h.has("agent-delete-question") && h.has("agent-delete"));
    h.click("agent-delete");
    assert_eq!(h.fake.count("DELETE", "/api/agents/"), 0, "nothing is sent until it is confirmed");

    h.fake.answer("GET", "/api/agents", 200, list_json(&[ada()]));
    // Twice before the answer: one request.
    h.rt.update(|s, _| {
        s.delete_agent();
        s.delete_agent();
    });
    h.until("it is gone", |s| s.agents.len() == 1 && s.agents_page.deleting.is_empty() && !s.agents_page.loading);
    h.frames(2);
    assert_eq!(h.fake.count("DELETE", "/api/agents/ag2"), 1);
    assert!(!h.has("agent-row-ag2") && !h.has("agent-editor"));
    assert_eq!(h.rt.state.notice.as_deref(), Some("Bo deleted"));
    assert_eq!(h.rt.state.new_tab.agent, None);
    let tab = h.rt.state.tabs.tabs.iter().find(|tab| tab.id == waiting).unwrap();
    assert_eq!(tab.kind, TabKind::NewChat { agent_id: None }, "a chat not yet started falls back to the default agent");

    h.click("agent-row-ag1");
    assert!(h.has("agent-delete-last") && !h.has("agent-delete"), "Pim keeps the last agent");
}

#[test]
fn a_refused_delete_keeps_the_agent_and_the_session() {
    let mut h = page_with(&[ada(), bo()]);
    h.fake.answer("DELETE", "/api/agents/ag2", 403, json!({ "error": "forbidden" }));
    h.click("agent-row-ag2");
    h.click("agent-delete");
    h.click("agent-delete-confirm");
    h.until("the refusal", |s| s.agents_page.edit.as_ref().is_some_and(|e| e.error.is_some()));
    h.frames(2);
    assert_eq!(h.rt.state.phase, Phase::Ready, "not being allowed is not a bad token");
    assert!(h.has("agent-row-ag2") && h.has("agent-error") && h.has("agent-delete-confirm"), "it can be tried again");
    assert!(h.rt.accessibility_json().to_string().contains("not allowed"));
}

#[test]
fn the_sidebar_the_palette_and_chat_lead_to_and_from_the_page() {
    let mut h = Harness::boot(|s| scenes::open_chat(s, false));
    h.click("sidebar-agents");
    assert_eq!(h.rt.state.active_page(), Some(PageKind::Agents));

    h.rt.update(|s, _| s.open_new_tab());
    assert!(h.rt.state.palette_entries().iter().any(|e| e.label == "Agents" && e.command == Command::Go(PageKind::Agents)));
    h.rt.update(|s, _| s.palette_run(Command::Go(PageKind::Agents)));
    h.until("the list", |s| !s.agents_page.loading);
    h.frames(2);
    assert_eq!(h.rt.state.active_page(), Some(PageKind::Agents));

    h.click("agent-row-ag2");
    h.click("agent-chat");
    assert_eq!(h.rt.state.tabs.active_tab().kind, TabKind::NewTab);
    assert_eq!(h.rt.state.new_tab_agent().map(|a| a.id.as_str()), Some("ag2"));
}

#[test]
fn a_narrow_screen_takes_turns_between_the_list_and_the_form() {
    let mut h = Harness::boot_sized(Fake::new(), Arc::new(MemoryStore::new()), scenes::signed_in, true, (390.0, 844.0));
    h.rt.state.mobile = true;
    h.fake.answer("GET", "/api/agents", 200, list_json(&[ada(), bo()]));
    h.frames(2);
    h.click("compact-menu");
    h.click("sidebar-agents");
    h.until("the list", |s| !s.agents_page.loading);
    h.frames(2);
    assert!(!h.has("drawer") && h.has("agent-row-ag1") && !h.has("agent-editor"));

    h.click("agent-row-ag1");
    assert!(h.has("agent-editor") && h.has("agents-back") && !h.has("agent-row-ag2"));
    h.click("agents-back");
    assert!(h.has("agent-row-ag2") && !h.has("agent-editor"));

    // Android's Back arrives as Escape.
    h.click("agent-row-ag2");
    h.press(Key::Escape);
    assert!(h.has("agent-row-ag1") && !h.has("agent-editor"));
    assert_eq!(h.rt.state.active_page(), Some(PageKind::Agents));
}
