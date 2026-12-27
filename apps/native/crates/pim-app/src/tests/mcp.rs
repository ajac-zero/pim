//! The MCP servers page, driven like a person would, against a fake Pim: nothing here connects or disconnects a real
//! server.

use super::*;
use crate::mcp::McpView;

fn server(id: &str, name: &str, state: &str) -> Value {
    json!({ "id": id, "app": format!("pim.apps/{id}"), "name": name, "url": format!("https://{id}.example.com/mcp"), "state": state, "error": null, "authUrl": null, "agents": [], "tools": [] })
}

fn entry(id: &str, name: &str) -> Value {
    json!({ "ref": format!("pim.apps/{id}"), "name": name, "description": format!("{name} for your agents."), "url": format!("https://{id}.example.com/mcp") })
}

fn directory() -> Value {
    json!({ "apps": [entry("linear", "Linear"), entry("sentry", "Sentry"), entry("neon", "Neon"), { "ref": "pim.apps/spotify", "name": "Spotify", "description": "", "url": null }] })
}

/// The app signed in to a Pim with these connections, on the MCP servers page once it has loaded.
fn boot(servers: Value) -> Harness {
    boot_sized(servers, (1180.0, 1000.0), false)
}

fn boot_sized(servers: Value, size: (f32, f32), mobile: bool) -> Harness {
    let fake = Fake::new();
    fake.answer("GET", "/api/mcp", 200, json!({ "servers": servers }));
    fake.answer("GET", "/api/app-directory", 200, directory());
    let scene: fn(&mut Pim) = if mobile {
        |s| {
            scenes::open_chat(s, false);
            s.mobile = true;
        }
    } else {
        |s| scenes::open_chat(s, false)
    };
    let mut h = Harness::boot_sized(fake, Arc::new(MemoryStore::new()), scene, true, size);
    h.rt.update(|s, _| s.open_page(PageKind::Mcp));
    h.until("the servers", |s| s.mcp_page.directory.data.is_some() && !s.mcp_servers.loading);
    h.frames(3);
    h
}

fn said(h: &Harness) -> String {
    h.rt.accessibility_json().to_string()
}

fn opened(h: &mut Harness) -> Vec<String> {
    h.rt.take_url_requests().into_iter().map(|u| u.to_string()).collect()
}

#[test]
fn the_menu_opens_the_remote_servers_with_their_tools_and_agents_and_never_their_secrets() {
    let mut linear = server("linear", "Linear", "ready");
    linear["url"] = json!("https://mcp.linear.app/t/path-secret?key=query-secret");
    linear["agents"] = json!(["ag2", "gone"]);
    linear["tools"] = json!([{ "name": "delete_issue" }]);
    let fake = Fake::new();
    let gmail = json!({ "id": "gmail", "app": "pim.apps/gmail", "name": "Gmail", "url": "", "state": "ready", "tools": [] });
    fake.answer("GET", "/api/mcp", 200, json!({ "servers": [gmail, linear] }));
    fake.answer("GET", "/api/app-directory", 200, directory());
    fake.answer(
        "GET",
        "/api/permissions",
        200,
        json!({ "tools": [{ "app": "linear", "tool": "delete_issue", "description": "Deletes one issue.", "readOnly": false, "destructive": true }] }),
    );
    let mut h = Harness::boot_with(fake, Arc::new(MemoryStore::new()), |s| scenes::open_chat(s, false), true);
    h.open_menu_page("mcp");
    h.until("the tools", |s| s.mcp_page.directory.data.is_some() && s.mcp_page.tools.data.is_some());
    h.frames(3);
    assert!(h.has("mcp-server-linear") && !h.has("mcp-server-gmail"), "Pim's own connector is not an MCP server");
    let page = said(&h);
    for expected in ["MCP servers", "Deletes one issue.", "Can delete", "Used by Bo", "mcp.linear.app", "not a live check"] {
        assert!(page.contains(expected), "{expected}");
    }
    assert!(!page.contains("path-secret") && !page.contains("query-secret"), "only the host is shown");
    assert_eq!(h.fake.count("GET", "/api/permissions?agent=ag1"), 1, "the default agent describes the tools, once");
}

#[test]
fn a_page_that_cannot_load_says_so_and_retries_into_the_empty_state() {
    let fake = Fake::new();
    fake.answer("GET", "/api/mcp", 200, json!({ "servers": [] }));
    fake.answer("GET", "/api/app-directory", 500, json!({ "error": "oops", "message": "The directory is down" }));
    let mut h = Harness::boot_with(fake, Arc::new(MemoryStore::new()), |s| scenes::open_chat(s, false), true);
    h.rt.update(|s, _| s.open_page(PageKind::Mcp));
    h.until("the failure", |s| s.mcp_page.directory.error.is_some() && !s.mcp_servers.loading);
    h.frames(3);
    assert!(h.has("mcp-load-failed") && said(&h).contains("The directory is down"));
    assert!(!h.has("mcp-add"), "nothing is offered from a list that did not load");

    h.fake.answer("GET", "/api/app-directory", 200, directory());
    h.click("mcp-retry");
    h.until("the directory", |s| s.mcp_page.directory.data.is_some());
    h.frames(3);
    assert!(h.has("mcp-empty") && h.has("mcp-add-server"), "with no server, a wide page offers the ones to add");
    assert!(h.has("mcp-connect-pim.apps/linear"));
    assert!(!h.has("mcp-connect-pim.apps/spotify"), "a connector without a server is not offered");

    // A later failure keeps what was loaded, and says it may be old.
    h.fake.answer("GET", "/api/mcp", 500, json!({ "message": "Try later" }));
    h.click("mcp-refresh");
    h.until("the failed refresh", |s| s.mcp_servers.error.is_some());
    h.frames(3);
    assert!(h.has("mcp-add-server") && said(&h).contains("may be out of date"));
}

#[test]
fn connecting_a_listed_server_opens_its_sign_in_and_follows_it_until_it_finishes() {
    let mut h = boot(json!([]));
    h.click("mcp-search");
    h.type_text("sentry");
    assert!(h.has("mcp-connect-pim.apps/sentry") && !h.has("mcp-connect-pim.apps/linear"), "the search narrows the list");

    let sign_in = "https://auth.example.com/authorize?state=abc";
    let mut waiting = server("new", "Sentry", "authenticating");
    waiting["app"] = json!("pim.apps/sentry");
    waiting["authUrl"] = json!(sign_in);
    h.fake.answer("POST", "/api/mcp", 201, json!({ "id": "new", "state": "authenticating", "authUrl": sign_in }));
    h.fake.answer("GET", "/api/mcp", 200, json!({ "servers": [waiting.clone()] }));
    h.click("mcp-connect-pim.apps/sentry");
    h.until("the new server", |s| s.mcp_page.view == McpView::Server("new".into()) && s.remote_mcp_servers().count() == 1);
    h.frames(3);
    assert_eq!(h.fake.sent("POST", "/api/mcp"), [json!({ "app": "pim.apps/sentry" })]);
    assert_eq!(opened(&mut h), [sign_in]);
    h.click("mcp-sign-in");
    assert_eq!(opened(&mut h), [sign_in], "the link can be opened again");

    // The sign-in finishes in the browser: the list is read again without being asked.
    let mut ready = waiting;
    ready["state"] = json!("ready");
    ready["authUrl"] = Value::Null;
    h.fake.answer("GET", "/api/mcp", 200, json!({ "servers": [ready] }));
    h.until("the finished sign-in", |s| s.remote_mcp_servers().all(|c| c.state == "ready"));
    h.frames(3);
    assert!(!h.has("mcp-sign-in"));

    // With nothing waiting, only coming back to the window reads it again.
    let reads = h.fake.count("GET", "/api/mcp");
    h.frames(400);
    assert_eq!(h.fake.count("GET", "/api/mcp"), reads);
    h.rt.update(|s, _| {
        s.set_focused(false);
        s.set_focused(true);
    });
    h.until_sent("the read on focus", "GET", "/api/mcp", reads + 1);
}

#[test]
fn a_sign_in_address_that_is_not_https_is_not_opened() {
    let mut waiting = server("linear", "Linear", "authenticating");
    waiting["authUrl"] = json!("file:///etc/passwd");
    let mut h = boot(json!([waiting]));
    h.click("mcp-sign-in");
    assert!(opened(&mut h).is_empty());
    assert!(h.has("mcp-error"));
}

#[test]
fn reconnect_and_disconnect_say_what_is_lost_and_wait_to_be_confirmed() {
    let mut failed = server("linear", "Linear", "failed");
    failed["error"] = json!("Refused at https://linear.example.com/token?code=s3cret");
    let mut h = boot(json!([failed]));
    assert!(h.has("mcp-server-error") && !said(&h).contains("s3cret"));

    h.click("mcp-reconnect");
    assert!(said(&h).contains("tool permissions set on it for your agents are lost"));
    h.click("mcp-confirm-cancel");
    assert!(!h.has("mcp-confirmation"));
    h.click("mcp-disconnect");
    assert!(said(&h).contains("lose its tools and the permissions"));
    h.press(Key::Escape);
    assert!(!h.has("mcp-confirmation"));
    assert_eq!((h.fake.count("POST", "/api/mcp"), h.fake.count("DELETE", "/api/mcp")), (0, 0), "nothing changed unconfirmed");

    // A connection that answers but cannot list its tools is kept, with why.
    let mut again = server("linear", "Linear", "failed");
    again["id"] = json!("again");
    again["error"] = json!("No tools came back");
    h.fake.answer("POST", "/api/mcp", 201, json!({ "id": "again", "state": "failed", "error": "No tools came back" }));
    h.fake.answer("GET", "/api/mcp", 200, json!({ "servers": [again] }));
    h.click("mcp-reconnect");
    h.click("mcp-confirm");
    h.until("the new connection", |s| s.remote_mcp_servers().any(|c| c.id == "again"));
    h.frames(3);
    assert_eq!(h.fake.sent("POST", "/api/mcp"), [json!({ "app": "pim.apps/linear" })]);
    assert_eq!(h.rt.state.notice.as_deref(), Some("No tools came back"));
    assert!(opened(&mut h).is_empty());

    // A refused disconnect keeps the server and says why.
    h.fake.answer("DELETE", "/api/mcp/again", 500, json!({ "message": "Pim is busy" }));
    h.click("mcp-disconnect");
    h.click("mcp-confirm");
    h.until("the refusal", |s| s.mcp_page.error.is_some() && !s.mcp_servers.loading);
    h.frames(3);
    assert!(h.has("mcp-server-again") && said(&h).contains("Couldn't disconnect Linear: Pim is busy"));

    h.fake.answer("DELETE", "/api/mcp/again", 200, json!({ "deleted": true }));
    h.fake.answer("GET", "/api/mcp", 200, json!({ "servers": [] }));
    h.click("mcp-disconnect");
    h.click("mcp-confirm");
    h.until("it leaves the list", |s| s.remote_mcp_servers().count() == 0 && s.mcp_page.busy.is_none());
    h.frames(3);
    assert!(!h.has("mcp-server-again") && h.has("mcp-empty"));
    assert_eq!(h.fake.count("DELETE", "/api/mcp/again"), 2);
}

#[test]
fn a_connect_that_is_not_ready_is_not_reported_as_connected() {
    let mut h = boot(json!([]));
    for (state, notice) in
        [("authenticating", "Neon is waiting for a sign-in, but Pim sent no link"), ("connecting", "Neon is still connecting"), ("ready", "Connected")]
    {
        h.fake.answer("POST", "/api/mcp", 201, json!({ "id": "n", "state": state }));
        h.rt.update(|s, _| {
            s.notice = None;
            s.connect_mcp("pim.apps/neon");
        });
        h.until("the answer", |s| s.mcp_page.busy.is_none() && s.notice.is_some());
        assert_eq!(h.rt.state.notice.as_deref(), Some(notice), "{state}");
    }
    assert!(opened(&mut h).is_empty());
}

#[test]
fn a_change_that_is_not_allowed_says_so_and_only_a_refused_token_signs_out() {
    for disconnect in [false, true] {
        let mut h = boot(json!([server("linear", "Linear", "ready")]));
        let (method, path, what) = if disconnect { ("DELETE", "/api/mcp/linear", "disconnect Linear") } else { ("POST", "/api/mcp", "connect Neon") };
        let change = move |s: &mut Pim| if disconnect { s.disconnect_mcp("linear") } else { s.connect_mcp("pim.apps/neon") };

        h.fake.answer(method, path, 403, json!({ "error": "scope" }));
        h.rt.update(|s, _| change(s));
        h.until("the refusal", |s| s.mcp_page.error.is_some() && !s.mcp_servers.loading);
        assert_eq!(h.rt.state.phase, Phase::Ready, "not being allowed is not a bad token");
        assert_eq!(h.rt.state.mcp_page.error, Some(format!("Couldn't {what}: Pim says you are not allowed to do that here.")));
        assert_eq!(h.rt.state.remote_mcp_servers().count(), 1);

        h.fake.answer(method, path, 401, json!({ "error": "unauthorized" }));
        h.rt.update(|s, _| change(s));
        h.until("the sign-out", |s| s.phase == Phase::SignedOut);
    }
}

#[test]
fn back_closes_what_the_page_in_front_has_open_and_leaves_the_other_pages_alone() {
    let mut h = boot_sized(json!([server("linear", "Linear", "ready")]), (390.0, 844.0), true);
    h.rt.update(|s, _| {
        s.open_page(PageKind::Agents);
        s.edit_agent(Some("ag1"));
    });
    h.rt.update(|s, _| s.open_page(PageKind::Mcp));
    h.frames(2);
    h.click("mcp-server-linear");
    h.press(Key::Escape);
    assert_eq!(h.rt.state.mcp_page.view, McpView::List);
    assert!(h.rt.state.agents_page.edit.is_some(), "the agent form behind is kept");

    h.rt.update(|s, _| s.show_mcp(McpView::Add));
    h.rt.update(|s, _| s.open_page(PageKind::Agents));
    h.frames(2);
    h.press(Key::Escape);
    assert!(h.rt.state.agents_page.edit.is_none());
    assert_eq!(h.rt.state.mcp_page.view, McpView::Add, "the MCP page behind is kept");
}

#[test]
fn only_one_change_is_sent_at_a_time() {
    let mut h = boot(json!([server("linear", "Linear", "ready")]));
    h.fake.answer("POST", "/api/mcp", 201, json!({ "id": "x", "state": "ready" }));
    h.rt.update(|s, _| {
        s.connect_mcp("pim.apps/neon");
        s.connect_mcp("pim.apps/sentry");
        s.disconnect_mcp("linear");
    });
    h.until("the answer", |s| s.mcp_page.busy.is_none());
    assert_eq!((h.fake.count("POST", "/api/mcp"), h.fake.count("DELETE", "/api/mcp")), (1, 0));
}

#[test]
fn a_narrow_screen_goes_from_the_list_to_one_server_and_back() {
    let mut h = boot_sized(json!([server("linear", "Linear", "ready")]), (390.0, 844.0), true);
    assert!(h.has("mcp-server-linear") && !h.has("mcp-title") && !h.has("mcp-back"), "the list alone");
    h.click("mcp-server-linear");
    assert!(h.has("mcp-title") && !h.has("mcp-server-linear"), "the server in its place");
    h.click("mcp-back");
    assert!(h.has("mcp-server-linear") && !h.has("mcp-title"));
    h.click("mcp-add");
    assert!(h.has("mcp-add-server"));
    // Android's Back is Escape.
    h.press(Key::Escape);
    assert!(h.has("mcp-server-linear") && !h.has("mcp-add-server"));
}
