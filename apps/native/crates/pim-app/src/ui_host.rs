//! The ```ui blocks of replies and `.openui` files of the workspace, drawn natively by openui-rune.
//!
//! openui-rune keeps one document's state in the app's state (its handlers reach it through `HostState`), so one
//! document is live at a time: the one in focus. Others show as a compact card that brings them into focus. Each
//! document keeps its own drafts and answers while it is out of focus.

use std::collections::HashMap;
use std::sync::{Arc, LazyLock};

use openui_lang::Library;
use openui_lang::ordered::OJ;
use openui_rune::{Controller, HostEvent, OpenUiState, Policy};
use serde_json::{Map, Value, json};

/// The stock OpenUI library plus Pim's `@Copy(text)` action (`packages/ui-lang/src/catalog.ts`) and `@OpenLink(url)`,
/// which stands in for `@OpenUrl` (see [`through_open_link`]).
pub fn library() -> Arc<Library> {
    static LIBRARY: LazyLock<Arc<Library>> = LazyLock::new(|| {
        let mut spec = OJ::parse(openui_rune::LIBRARY_JSON).expect("the stock library parses");
        let text_action = |name: &str| {
            OJ::parse(&format!(r#"{{ "params": {{ "type": "object", "properties": {{ "{name}": {{ "type": "string" }} }}, "required": ["{name}"] }} }}"#))
                .expect("an action parses")
        };
        if let OJ::Obj(root) = &mut spec
            && let Some(OJ::Obj(schema)) = root.get_mut("schema")
            && let Some(OJ::Obj(actions)) = schema.get_mut("actions")
        {
            actions.insert("Copy".into(), text_action("text"));
            actions.insert("OpenLink".into(), text_action("url"));
        }
        Arc::new(Library::from_ordered(&spec))
    });
    LIBRARY.clone()
}

/// The source with each `@OpenUrl(` outside a string written `@OpenLink(`.
///
/// At the pinned openui-rune revision an `@OpenUrl` button reports an empty address (its event reads the message, where the
/// runtime put the address in the params), while a custom action's params arrive whole. `OpenLink` is that custom action, so the
/// app is told what the document asked to open and decides itself. The file on disk is never rewritten, only the copy the
/// controller reads.
pub fn through_open_link(source: &str) -> std::borrow::Cow<'_, str> {
    const FROM: &str = "@OpenUrl(";
    if !source.contains(FROM) {
        return std::borrow::Cow::Borrowed(source);
    }
    let mut out = String::with_capacity(source.len() + 8);
    let (mut in_string, mut escaped) = (false, false);
    let mut rest = source;
    while let Some(c) = rest.chars().next() {
        if !in_string && rest.starts_with(FROM) {
            out.push_str("@OpenLink(");
            rest = &rest[FROM.len()..];
            continue;
        }
        match (in_string, escaped, c) {
            (true, true, _) => escaped = false,
            (true, false, '\\') => escaped = true,
            (true, false, '"') => in_string = false,
            (false, _, '"') => in_string = true,
            _ => {}
        }
        out.push(c);
        rest = &rest[c.len_utf8()..];
    }
    std::borrow::Cow::Owned(out)
}

/// What a person's click in a document asks the app to do. Documents never act by themselves: the app decides what each means.
#[derive(Debug, Clone, PartialEq)]
pub enum UiAction {
    /// `@ToAssistant`: a turn to send back to the chat.
    Send { message: String, context: Option<Value>, form: Map<String, Value> },
    /// `@Copy(text)`.
    Copy(String),
    /// `@OpenUrl`, already checked: https, with a host and no credentials.
    Open(String),
    /// A link the app will not open.
    Refused(String),
}

/// The only addresses a document may send the person to: https, a host, no embedded credentials.
pub fn safe_https_url(url: &str) -> Option<String> {
    let parsed = url::Url::parse(url.trim()).ok()?;
    let ok = parsed.scheme() == "https" && parsed.host_str().is_some_and(|h| !h.is_empty()) && parsed.username().is_empty() && parsed.password().is_none();
    ok.then(|| parsed.to_string())
}

/// All the documents, and which one is live.
#[derive(Default)]
pub struct UiHost {
    docs: HashMap<String, Doc>,
    /// The live document's key.
    pub focus: Option<String>,
    /// A document that is not in `docs`, so `HostState` always has something to hand out.
    idle: OpenUiState,
}

struct Doc {
    state: OpenUiState,
    /// What was last given to the controller, so an unchanged source is not parsed again.
    fed: (usize, u64, bool),
}

fn fingerprint(text: &str) -> u64 {
    // FNV-1a: only to notice that a source changed.
    text.bytes().fold(0xcbf2_9ce4_8422_2325u64, |h, b| (h ^ b as u64).wrapping_mul(0x100_0000_01b3))
}

impl UiHost {
    pub fn new() -> UiHost {
        UiHost::default()
    }

    #[cfg(test)]
    pub fn is_empty(&self) -> bool {
        self.docs.is_empty()
    }

    pub fn is_live(&self, key: &str) -> bool {
        self.focus.as_deref() == Some(key)
    }

    /// Makes a document live, making it first when it is new.
    pub fn focus(&mut self, key: &str) {
        self.focus = Some(key.to_string());
    }

    /// Gives a document its source (as it streams in, `complete` false until the fence closes). A source that has not
    /// changed costs nothing; a changed one keeps the person's drafts, as openui-rune's `sync_edits` does.
    pub fn feed(&mut self, key: &str, source: &str, complete: bool) {
        let doc = self.docs.entry(key.to_string()).or_insert_with(|| {
            let mut policy = Policy::default();
            // Every https address passes the app's own check (`safe_https_url`); the controller's list only decides which event it reports.
            policy.allowed_url_hosts.clear();
            let mut state = OpenUiState { controller: Controller::with_library(library()), ..OpenUiState::new() };
            *state.controller.policy_mut() = policy;
            Doc { state, fed: (usize::MAX, 0, false) }
        });
        let stamp = (source.len(), fingerprint(source), complete);
        if doc.fed == stamp {
            return;
        }
        doc.fed = stamp;
        doc.state.controller.set_source(&through_open_link(source), complete);
        doc.state.sync_edits();
    }

    pub fn has(&self, key: &str) -> bool {
        self.docs.contains_key(key)
    }

    /// The live document's state, or an empty one.
    pub fn live(&mut self) -> &mut OpenUiState {
        let Self { docs, focus, idle } = self;
        match focus.as_deref().and_then(|k| docs.get_mut(k)) {
            Some(doc) => &mut doc.state,
            None => idle,
        }
    }

    pub fn live_ref(&self) -> &OpenUiState {
        match self.focus.as_deref().and_then(|k| self.docs.get(k)) {
            Some(doc) => &doc.state,
            None => &self.idle,
        }
    }

    /// Takes what the live document asked for since the last call.
    pub fn take_actions(&mut self) -> Vec<UiAction> {
        let state = self.live();
        let events = state.controller.drain_events();
        let form_values: Map<String, Value> = Map::new();
        events
            .into_iter()
            .filter_map(|event| match event {
                HostEvent::ToAssistant { message, context, form_state, .. } => {
                    Some(UiAction::Send { message, context, form: fields_of(&form_state).unwrap_or_else(|| form_values.clone()) })
                }
                HostEvent::OpenUrlAllowed { url } | HostEvent::OpenUrlBlocked { url } => Some(match safe_https_url(&url) {
                    Some(url) => UiAction::Open(url),
                    None => UiAction::Refused(url),
                }),
                HostEvent::Custom { name, params } if name == "Copy" => {
                    Some(UiAction::Copy(params.get("text").and_then(Value::as_str).unwrap_or_default().to_string()))
                }
                HostEvent::Custom { name, params } if name == "OpenLink" => {
                    let url = params.get("url").and_then(Value::as_str).unwrap_or_default();
                    Some(match safe_https_url(url) {
                        Some(url) => UiAction::Open(url),
                        None => UiAction::Refused(url.to_string()),
                    })
                }
                HostEvent::Custom { .. } => None,
            })
            .collect()
    }

    pub fn forget(&mut self, key: &str) {
        self.docs.remove(key);
        if self.focus.as_deref() == Some(key) {
            self.focus = None;
        }
    }

    /// The readable form of what a form held when it was sent, for the turn's text: one line per field.
    pub fn form_markdown(message: &str, form: &Map<String, Value>) -> String {
        let mut lines = vec![message.trim().to_string()];
        for (key, value) in form {
            let text = match value {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            };
            if !text.is_empty() {
                lines.push(format!("- **{key}:** {}", text.replace('\n', " ")));
            }
        }
        lines.join("\n")
    }
}

/// What the fields of a form held when it was sent. openui-lang reports each as `{ componentType, value }`, and a named form's
/// as an object of those.
fn fields_of(state: &Value) -> Option<Map<String, Value>> {
    let Value::Object(map) = state else { return None };
    let mut out = Map::new();
    for (name, field) in map {
        match field {
            Value::Object(o) if o.contains_key("value") => {
                out.insert(name.clone(), o["value"].clone());
            }
            Value::Object(_) => out.extend(fields_of(field).unwrap_or_default()),
            other => {
                out.insert(name.clone(), other.clone());
            }
        }
    }
    Some(out)
}

/// A JSON value for tests and for the turn's trailer.
pub fn values_of(form: &Map<String, Value>) -> Map<String, Value> {
    form.iter().map(|(k, v)| (k.clone(), json!(pim_client::transcript::plain(v)))).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_url_becomes_open_link_only_outside_strings() {
        let source = r#"a = Button("Docs", Action([@OpenUrl("https://example.com")]))
b = TextContent("type @OpenUrl(x) to open", "default")
c = Button("Say \"hi\" @OpenUrl(", Action([@OpenUrl("https://example.org")]))"#;
        let out = through_open_link(source);
        assert!(out.contains(r#"[@OpenLink("https://example.com")]"#));
        assert!(out.contains(r#"TextContent("type @OpenUrl(x) to open""#), "a string that mentions it stays as written");
        assert!(out.contains(r#"Button("Say \"hi\" @OpenUrl(", Action([@OpenLink("https://example.org")]))"#), "{out}");
        assert!(matches!(through_open_link("root = Stack([])"), std::borrow::Cow::Borrowed(_)), "a source without it is not copied");
    }

    #[test]
    fn only_https_without_credentials_passes_the_link_check() {
        assert_eq!(safe_https_url("https://example.com/a?b=1").as_deref(), Some("https://example.com/a?b=1"));
        for bad in
            ["http://example.com", "javascript:alert(1)", "file:///etc/passwd", "https://user:pw@example.com", "https://", "mailto:a@b.c", "/relative", ""]
        {
            assert_eq!(safe_https_url(bad), None, "{bad}");
        }
    }

    #[test]
    fn a_form_turn_reads_each_fields_value_and_a_named_forms_fields() {
        let flat = serde_json::json!({ "name": { "componentType": "Input", "value": "Ada" }, "agree": { "componentType": "Checkbox", "value": true } });
        let fields = fields_of(&flat).unwrap();
        assert_eq!((fields["name"].as_str(), fields["agree"].as_bool()), (Some("Ada"), Some(true)));
        let named = serde_json::json!({ "signup": { "email": { "componentType": "Input", "value": "a@b.c" } } });
        assert_eq!(fields_of(&named).unwrap()["email"], "a@b.c");
        assert_eq!(UiHost::form_markdown("Send it", &fields), "Send it\n- **name:** Ada\n- **agree:** true");
    }
}
