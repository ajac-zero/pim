//! The ```ui blocks of replies and `.openui` files of the workspace, drawn natively by openui-rune.
//!
//! openui-rune keeps one document's state in the app's state (its handlers reach it through `HostState`), so one
//! document is live at a time: the one in focus. Others show as a compact card that brings them into focus. Each
//! document keeps its own drafts and answers while it is out of focus.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock};

use openui_lang::Library;
use openui_lang::ordered::OJ;
use openui_lang::runtime::Effect;
use openui_rune::{Controller, FetchOutcome, HostEvent, OpenUiState, Policy};
use pim_client::model::FileKind;
use serde_json::{Map, Value, json};

/// Tools exposed to `.openui` `Query(...)` and `Mutation(...)` statements (matching `web/src/lib/openui.ts`).
pub const AVAILABLE_TOOLS: [&str; 3] = ["workspace_read", "workspace_write", "workspace_list"];

/// A `Query` or `Mutation` fetch emitted by `openui-rune` that the host needs to run off the UI thread.
#[derive(Debug, Clone, PartialEq)]
pub struct PendingFetch {
    pub doc_key: String,
    pub generation: u64,
    pub id: u64,
    pub tool: String,
    pub args: Value,
    pub mutation: bool,
}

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
    /// Last source string fed to this document, kept so watched-file reloads can re-run queries.
    last_source: String,
    /// `(generation, fetch_id)` pairs already dispatched to a background worker.
    in_flight: HashSet<(u64, u64)>,
    /// Workspace paths read via `workspace_read`, so `file_changed` notices reload this canvas.
    queried_paths: HashSet<String>,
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
            Doc { state, fed: (usize::MAX, 0, false), last_source: String::new(), in_flight: HashSet::new(), queried_paths: HashSet::new() }
        });
        let stamp = (source.len(), fingerprint(source), complete);
        if doc.fed == stamp {
            return;
        }
        doc.fed = stamp;
        doc.last_source = source.to_string();
        doc.state.controller.set_source(&through_open_link(source), complete);
        doc.state.sync_edits();
    }

    /// Re-runs a document's runtime queries (for example after a watched workspace file changed)
    /// while preserving retained user drafts in `OpenUiState`.
    pub fn reload_doc(&mut self, key: &str) {
        let Some(doc) = self.docs.get_mut(key) else { return };
        if doc.last_source.is_empty() {
            return;
        }
        doc.state.controller.restart();
        doc.in_flight.clear();
        doc.state.controller.set_source(&through_open_link(&doc.last_source), true);
        doc.state.sync_edits();
    }

    /// Returns any newly issued `Query`/`Mutation` fetches from the live document and marks them in flight.
    pub fn take_pending_fetches(&mut self) -> Vec<PendingFetch> {
        let Some(doc_key) = self.focus.clone() else { return Vec::new() };
        let Some(doc) = self.docs.get_mut(&doc_key) else { return Vec::new() };
        let generation = doc.state.controller.generation();
        let mut out = Vec::new();
        for effect in doc.state.controller.pending_fetches() {
            if let Effect::Fetch { id, tool, args, mutation, .. } = effect
                && doc.in_flight.insert((generation, *id))
            {
                out.push(PendingFetch {
                    doc_key: doc_key.clone(),
                    generation,
                    id: *id,
                    tool: tool.clone(),
                    args: args.to_json(),
                    mutation: *mutation,
                });
            }
        }
        out
    }

    /// Delivers the result of an asynchronous `Query`/`Mutation` fetch back to its document's controller.
    pub fn complete_fetch(&mut self, doc_key: &str, generation: u64, id: u64, outcome: FetchOutcome, now_ms: u64) -> bool {
        let Some(doc) = self.docs.get_mut(doc_key) else { return false };
        doc.in_flight.remove(&(generation, id));
        let tools: Vec<String> = AVAILABLE_TOOLS.iter().map(|t| (*t).to_string()).collect();
        let ok = doc.state.controller.complete_fetch(generation, id, outcome, &tools, now_ms);
        if ok {
            doc.state.sync_edits();
        }
        ok
    }

    /// Records a workspace path read by `workspace_read` so `file_changed` notices refresh this document.
    pub fn record_queried_path(&mut self, doc_key: &str, path: &str) -> bool {
        self.docs.get_mut(doc_key).is_some_and(|doc| doc.queried_paths.insert(path.to_string()))
    }

    /// Returns whether `doc_key` either IS `path` or queried `path` via `workspace_read`.
    pub fn doc_uses_path(&self, doc_key: &str, path: &str) -> bool {
        doc_key.strip_prefix("canvas:") == Some(path) || self.docs.get(doc_key).is_some_and(|doc| doc.queried_paths.contains(path))
    }

    /// Pumps any in-flight embedded/allowed image assets owned by the live OpenUI controller.
    pub fn pump_live_assets(&mut self) -> bool {
        self.live().controller.pump_assets()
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

/// Validates a workspace path argument from an OpenUI `Query`/`Mutation` (matching `web/src/lib/openui.ts`).
pub fn normalize_workspace_path(value: &Value, allow_root: bool) -> Result<String, String> {
    let raw = value.as_str().map(str::trim).unwrap_or("");
    if allow_root && (raw.is_empty() || raw == "/workspace") {
        return Ok("/workspace".to_string());
    }
    crate::images::canonical_workspace_path(raw)
        .ok_or_else(|| format!("{raw} is not a file under /workspace: use an absolute workspace path"))
}

/// Converts a read workspace file into its OpenUI runtime value: parsed JSON for `.json` files,
/// or `{ path, text }` for all other files (matching `web/src/lib/openui.ts::fileValueOf`).
pub fn file_value_of(path: &str, text: &str) -> openui_lang::Value {
    if path.ends_with(".json")
        && let Ok(parsed) = serde_json::from_str::<Value>(text)
    {
        return openui_lang::Value::from_json(&parsed);
    }
    openui_lang::Value::from_json(&json!({ "path": path, "text": text }))
}

/// Runs an OpenUI `Query`/`Mutation` workspace tool against `pim_client::Client` off the UI thread.
///
/// Returns `Ok((outcome, watched_path))` for every normal completion or tool error (including 404/400),
/// and `Err(error)` only when Pim refuses authentication (`401`/`403`/`410`).
pub fn execute_workspace_tool(client: &pim_client::Client, tool: &str, args: &Value) -> Result<(FetchOutcome, Option<String>), pim_client::Error> {
    match tool {
        "workspace_read" => {
            let path_val = args.get("path").unwrap_or(args);
            let path = match normalize_workspace_path(path_val, false) {
                Ok(p) => p,
                Err(msg) => return Ok((FetchOutcome::Failed(msg), None)),
            };
            match client.read_file(&path) {
                Ok(read) => {
                    let val = file_value_of(&path, &read.text());
                    Ok((FetchOutcome::Value(val), Some(path)))
                }
                Err(e) if e.is_unauthorized() => Err(e),
                Err(e) => Ok((FetchOutcome::Failed(e.message()), None)),
            }
        }
        "workspace_write" => {
            let path_val = args.get("path").unwrap_or(&Value::Null);
            let path = match normalize_workspace_path(path_val, false) {
                Ok(p) => p,
                Err(msg) => return Ok((FetchOutcome::Failed(msg), None)),
            };
            let content = match args.get("content") {
                Some(Value::String(s)) => s.clone(),
                Some(Value::Null) | None => String::new(),
                Some(other) => serde_json::to_string(other).unwrap_or_default(),
            };
            match client.write_file(&path, &content, None, false) {
                Ok(_) => Ok((FetchOutcome::Value(openui_lang::Value::from_json(&json!({ "path": path, "written": true }))), None)),
                Err(e) if e.is_unauthorized() => Err(e),
                Err(e) => Ok((FetchOutcome::Failed(e.message()), None)),
            }
        }
        "workspace_list" => {
            let path_val = args.get("path").unwrap_or(&Value::Null);
            let path = match normalize_workspace_path(path_val, true) {
                Ok(p) => p,
                Err(msg) => return Ok((FetchOutcome::Failed(msg), None)),
            };
            match client.list_files(&path) {
                Ok(listing) => {
                    let entries: Vec<Value> = listing
                        .entries
                        .into_iter()
                        .map(|e| {
                            json!({
                                "name": e.name,
                                "path": e.path,
                                "type": if e.kind == FileKind::Directory { "directory" } else { "file" },
                                "size": e.size,
                            })
                        })
                        .collect();
                    Ok((FetchOutcome::Value(openui_lang::Value::from_json(&Value::Array(entries))), None))
                }
                Err(e) if e.is_unauthorized() => Err(e),
                Err(e) => Ok((FetchOutcome::Failed(e.message()), None)),
            }
        }
        _ => Ok((FetchOutcome::NotFound, None)),
    }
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

    #[test]
    fn workspace_path_validation_and_file_value_conversion_match_web() {
        assert_eq!(normalize_workspace_path(&json!("/workspace/demos/data.json"), false).unwrap(), "/workspace/demos/data.json");
        assert_eq!(normalize_workspace_path(&json!("/workspace"), true).unwrap(), "/workspace");
        assert!(normalize_workspace_path(&json!("/workspace"), false).is_err());
        assert!(normalize_workspace_path(&json!("/workspace/../etc/passwd"), false).is_err());
        assert!(normalize_workspace_path(&json!("/etc/passwd"), false).is_err());

        // `.json` files parse into structured OpenUI values; other files become `{ path, text }`.
        let parsed = file_value_of("/workspace/demos/data.json", r#"{"count":3,"items":["a","b"]}"#);
        assert_eq!(parsed.to_json(), json!({ "count": 3, "items": ["a", "b"] }));
        let plain = file_value_of("/workspace/notes.md", "# Hello");
        assert_eq!(plain.to_json(), json!({ "path": "/workspace/notes.md", "text": "# Hello" }));
    }
}
