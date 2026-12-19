//! The client against a running Pim: `PIM_TEST_URL=http://localhost:8787 PIM_TEST_TOKEN=pim_… cargo test -p pim-client
//! --test real_server -- --ignored`. Make the token in Settings → Account, or against the dev preview with
//! `/__dev/sign-in/<name>` and `POST /auth/tokens`. It creates a chat, a file and an Outpost in that space and removes the Outpost.

use std::sync::Arc;
use std::sync::mpsc;
use std::time::{Duration, Instant};

use pim_client::live::LiveStatus;
use pim_client::model::*;
use pim_client::{Client, Credentials, Engine, Event, ServerUrl};

fn client() -> Option<Client> {
    let url = std::env::var("PIM_TEST_URL").ok()?;
    let token = std::env::var("PIM_TEST_TOKEN").ok()?;
    Some(Client::new(Credentials::new(ServerUrl::parse(&url).unwrap(), token)))
}

#[test]
#[ignore = "needs PIM_TEST_URL and PIM_TEST_TOKEN"]
fn the_whole_client_against_a_real_pim() {
    let client = client().expect("PIM_TEST_URL and PIM_TEST_TOKEN");
    let account = client.account().unwrap();
    assert!(account.username.is_some(), "{account:?}");

    // A wrong token is refused as unauthorized.
    let wrong = Client::new(Credentials::new(client.credentials().server.clone(), "pim_wrong"));
    assert!(wrong.account().unwrap_err().is_unauthorized());

    let agents = client.agents().unwrap();
    let agent = agents.iter().find(|a| a.default).or(agents.first()).expect("an agent");
    let models = client.models().unwrap();
    assert!(!models.choices.is_empty());

    // Follow the sidebar, start a chat and talk to the stand-in model.
    let (tx, events) = mpsc::channel();
    let engine = Engine::start(client.clone(), tx, Arc::new(|| {}));
    engine.follow(None, true);
    let chat = client.create_chat(Some(&agent.id), None).unwrap().id;
    engine.follow(Some(&chat), true);
    client.send_message(&chat, "hello from the native client", &uuid::Uuid::new_v4().to_string(), false).unwrap();

    let deadline = Instant::now() + Duration::from_secs(60);
    let (mut live, mut reply, mut listed) = (false, None, false);
    while Instant::now() < deadline && !(live && reply.is_some() && listed) {
        let Ok(event) = events.recv_timeout(Duration::from_millis(200)) else { continue };
        match event {
            Event::Status(LiveStatus::Live) => live = true,
            Event::Sidebar(s) => listed |= s.session(&chat).is_some(),
            Event::Chat(c) if c.id == chat => {
                reply = c.messages.iter().find(|m| m.role == Role::Assistant && !m.text().is_empty()).map(|m| m.text()).or(reply);
            }
            Event::Unauthorized => panic!("the token was refused"),
            _ => {}
        }
    }
    assert!(live, "never went live");
    assert!(listed, "the new chat never reached the sidebar");
    assert!(reply.as_deref().is_some_and(|r| r.contains("hello from the native client")), "the stand-in model echoes: {reply:?}");

    // The page and the other actions.
    let page = client.chat_page(&chat, 100, None).unwrap();
    assert!(page.messages.len() >= 2 && page.live_cursor.is_some());
    client.set_chat_thinking(&chat, Some("high")).unwrap();
    client.mark_done(&chat).unwrap();
    client.reopen(&chat).unwrap();
    client.mark_read(&chat).unwrap();
    client.abort(&chat).unwrap();

    // Files: create, list, read with a hash, a conditional write, and a conflict.
    let path = format!("/workspace/native-test-{}.md", uuid::Uuid::new_v4().simple());
    client.write_file(&path, "# one\n", None, true).unwrap();
    assert!(client.list_files("/workspace").unwrap().entries.iter().any(|e| e.path == path));
    let read = client.read_file(&path).unwrap();
    assert_eq!(read.text(), "# one\n");
    let hash = read.sha256.expect("Pim sends the file's hash");
    client.write_file(&path, "# two\n", Some(&hash), false).unwrap();
    assert!(matches!(client.write_file(&path, "# stale\n", Some(&hash), false), Err(pim_client::Error::Conflict { .. })));
    assert_eq!(client.read_file(&path).unwrap().text(), "# two\n");

    // Outposts and coding.
    let paired = client.pair_outpost("native test").unwrap();
    assert!(client.outposts().unwrap().iter().any(|o| o.id == paired.id));
    client.rename_outpost(&paired.id, "native test 2").unwrap();
    client.revoke_outpost(&paired.id).unwrap();
    assert!(!client.outposts().unwrap().iter().any(|o| o.id == paired.id));
    client.coding_threads(false).unwrap();
    engine.stop();
}
