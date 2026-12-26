//! A conversation as the app draws it: messages grouped into turns, assistant text split into Markdown and the
//! blocks Pim draws itself (```ui, ```cards, ```gallery, ```videos, ```mermaid, ```widget), and the agent's work as
//! collapsible steps. Ports the rules of `packages/shared/src/transcript.ts` and `packages/ui-lang/src/fences.ts`.

use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};

use serde_json::Value;

use crate::model::*;

// ---- fences ----

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FenceKind {
    /// OpenUI Lang, drawn natively.
    Ui,
    Cards,
    Gallery,
    Videos,
    Mermaid,
    Widget,
    /// Any other language: code.
    Code,
}

impl FenceKind {
    fn of(language: &str) -> FenceKind {
        match language {
            "ui" => FenceKind::Ui,
            "cards" => FenceKind::Cards,
            "gallery" => FenceKind::Gallery,
            "videos" => FenceKind::Videos,
            "mermaid" => FenceKind::Mermaid,
            "widget" => FenceKind::Widget,
            _ => FenceKind::Code,
        }
    }
}

/// A piece of an assistant message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Block {
    Markdown(String),
    Fence {
        kind: FenceKind,
        /// The first word of the opening line's info string, such as `rust` or `ui`.
        language: String,
        source: String,
        /// The text ended before the closing fence, as a message still arriving does.
        open: bool,
    },
    /// An image part attached inline within an assistant message, kept at its exact position.
    Image(ImageSource),
}

struct Opening {
    mark: char,
    length: usize,
    language: String,
}

/// An opening or closing fence line: up to three spaces, three or more backticks or tildes, then the first word.
fn fence_line(line: &str) -> Option<(char, usize, &str)> {
    let indent = line.len() - line.trim_start_matches(' ').len();
    if indent > 3 {
        return None;
    }
    let rest = &line[indent..];
    let mark = rest.chars().next().filter(|c| *c == '`' || *c == '~')?;
    let length = rest.chars().take_while(|c| *c == mark).count();
    if length < 3 {
        return None;
    }
    let after = rest[length..].trim_start_matches([' ', '\t']);
    let word = after.split(char::is_whitespace).next().unwrap_or("");
    Some((mark, length, if mark == '`' && word.contains('`') { "" } else { word }))
}

/// Splits an assistant message's text into Markdown and fenced blocks. A fence inside another fence (a ```md block that
/// shows one) is that block's text, not a fence of its own.
pub fn split_blocks(text: &str) -> Vec<Block> {
    let mut blocks = Vec::new();
    let mut markdown = String::new();
    let mut open: Option<(Opening, String)> = None;
    let flush = |markdown: &mut String, blocks: &mut Vec<Block>| {
        let trimmed = markdown.trim_matches('\n');
        if !trimmed.trim().is_empty() {
            blocks.push(Block::Markdown(trimmed.to_string()));
        }
        markdown.clear();
    };
    for line in text.split('\n') {
        let found = fence_line(line);
        match (&mut open, found) {
            (None, Some((mark, length, language))) => {
                flush(&mut markdown, &mut blocks);
                open = Some((Opening { mark, length, language: language.to_string() }, String::new()));
            }
            (Some((opening, source)), Some((mark, length, _)))
                if mark == opening.mark && length >= opening.length && line.trim() == mark.to_string().repeat(length) =>
            {
                let source = std::mem::take(source);
                let language = opening.language.clone();
                blocks.push(Block::Fence {
                    kind: FenceKind::of(&language),
                    language,
                    source: source.strip_suffix('\n').unwrap_or(&source).to_string(),
                    open: false,
                });
                open = None;
            }
            (Some((_, source)), _) => {
                source.push_str(line);
                source.push('\n');
            }
            (None, None) => {
                markdown.push_str(line);
                markdown.push('\n');
            }
        }
    }
    if let Some((opening, source)) = open {
        let language = opening.language;
        blocks.push(Block::Fence { kind: FenceKind::of(&language), language, source: source.strip_suffix('\n').unwrap_or(&source).to_string(), open: true });
    } else {
        flush(&mut markdown, &mut blocks);
    }
    blocks
}

/// Extracts all Markdown image destinations (`![alt](url)`, `![alt](url "title")`, `![alt](<url>)`)
/// from `markdown` in order of appearance, deduplicated, while skipping fenced code blocks and inline code spans.
pub fn markdown_image_urls(markdown: &str) -> Vec<String> {
    let mut urls = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut push = |raw: &str| {
        let trimmed = raw.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
            urls.push(trimmed.to_string());
        }
    };

    // Reuse `split_blocks` so fenced code blocks are never scanned for Markdown images.
    for block in split_blocks(markdown) {
        let Block::Markdown(text) = block else { continue };
        let bytes = text.as_bytes();
        let mut i = 0usize;
        while i < bytes.len() {
            // Skip inline code spans (one or more backticks).
            if bytes[i] == b'`' {
                let start = i;
                while i < bytes.len() && bytes[i] == b'`' {
                    i += 1;
                }
                let ticks = i - start;
                let mut found_end = false;
                while i < bytes.len() {
                    if bytes[i] == b'`' {
                        let c_start = i;
                        while i < bytes.len() && bytes[i] == b'`' {
                            i += 1;
                        }
                        if i - c_start == ticks {
                            found_end = true;
                            break;
                        }
                    } else {
                        i += 1;
                    }
                }
                if !found_end {
                    i = start + ticks;
                }
                continue;
            }
            // Skip backslash escapes.
            if bytes[i] == b'\\' && i + 1 < bytes.len() {
                i += 2;
                continue;
            }
            // Look for `![` opening a Markdown image.
            if bytes[i] == b'!' && i + 1 < bytes.len() && bytes[i + 1] == b'[' {
                let mut j = i + 2;
                let mut bracket_depth = 1usize;
                while j < bytes.len() && bracket_depth > 0 {
                    if bytes[j] == b'\\' && j + 1 < bytes.len() {
                        j += 2;
                        continue;
                    }
                    match bytes[j] {
                        b'[' => bracket_depth += 1,
                        b']' => bracket_depth -= 1,
                        _ => {}
                    }
                    j += 1;
                }
                if bracket_depth == 0 && j < bytes.len() && bytes[j] == b'(' {
                    j += 1;
                    while j < bytes.len() && matches!(bytes[j], b' ' | b'\t') {
                        j += 1;
                    }
                    if j < bytes.len() && bytes[j] == b'<' {
                        // Angle-bracketed destination: `![alt](</workspace/my photo.png>)`
                        let dst_start = j + 1;
                        j = dst_start;
                        while j < bytes.len() && bytes[j] != b'>' && bytes[j] != b'\n' {
                            if bytes[j] == b'\\' && j + 1 < bytes.len() {
                                j += 2;
                            } else {
                                j += 1;
                            }
                        }
                        if j < bytes.len() && bytes[j] == b'>' {
                            let dst = &text[dst_start..j];
                            j += 1;
                            // Skip optional title until closing `)`.
                            let mut close = j;
                            while close < bytes.len() && bytes[close] != b')' && bytes[close] != b'\n' {
                                close += 1;
                            }
                            if close < bytes.len() && bytes[close] == b')' {
                                push(dst);
                                i = close + 1;
                                continue;
                            }
                        }
                    } else {
                        // Unbracketed destination with balanced parentheses: `![alt](/workspace/img(1).png "title")`
                        let dst_start = j;
                        let mut paren_depth = 0usize;
                        let mut dst_end = None;
                        while j < bytes.len() {
                            if bytes[j] == b'\\' && j + 1 < bytes.len() {
                                j += 2;
                                continue;
                            }
                            match bytes[j] {
                                b'(' => paren_depth += 1,
                                b')' => {
                                    if paren_depth == 0 {
                                        if dst_end.is_none() {
                                            dst_end = Some(j);
                                        }
                                        break;
                                    }
                                    paren_depth -= 1;
                                }
                                b' ' | b'\t' | b'\r' | b'\n' => {
                                    if dst_end.is_none() {
                                        dst_end = Some(j);
                                    }
                                    if bytes[j] == b'\n' {
                                        // Still allow single-line title; stop scanning on newline.
                                        break;
                                    }
                                }
                                _ => {}
                            }
                            j += 1;
                        }
                        if j < bytes.len() && bytes[j] == b')' {
                            let end = dst_end.unwrap_or(j);
                            push(&text[dst_start..end]);
                            i = j + 1;
                            continue;
                        }
                    }
                }
            }
            i += 1;
        }
    }
    urls
}

/// One entry of a ```cards, ```gallery or ```videos block.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ReplyItem {
    pub title: Option<String>,
    pub url: Option<String>,
    pub image: Option<String>,
    pub meta: Option<String>,
    pub text: Option<String>,
    pub caption: Option<String>,
}

/// The items of a cards, gallery or videos block: a JSON array. `None` while it is not yet a whole array.
pub fn reply_items(source: &str) -> Option<Vec<ReplyItem>> {
    let array: Vec<Value> = serde_json::from_str(source).ok()?;
    let text = |item: &Value, key: &str| item.get(key).and_then(Value::as_str).map(str::to_string);
    Some(
        array
            .iter()
            .filter(|i| i.is_object())
            .map(|i| ReplyItem {
                title: text(i, "title"),
                url: text(i, "url"),
                image: text(i, "image"),
                meta: text(i, "meta"),
                text: text(i, "text"),
                caption: text(i, "caption"),
            })
            .collect(),
    )
}

// ---- ui blocks ----

/// What a ```ui block is called when it is the only one of its source in its message: a short hash both Pim's server and
/// its web app work out alike (cyrb53 over the source's UTF-16 code units; `packages/ui-lang/src/state.ts`).
pub fn ui_block_id(given: &str) -> String {
    let source = given.replace("\r\n", "\n");
    let source = source.trim();
    let mut a: u32 = 0xdead_beef;
    let mut b: u32 = 0x41c6_ce57;
    for code in source.encode_utf16() {
        a = (a ^ code as u32).wrapping_mul(2_654_435_761);
        b = (b ^ code as u32).wrapping_mul(1_597_334_677);
    }
    a = (a ^ (a >> 16)).wrapping_mul(2_246_822_507) ^ (b ^ (b >> 13)).wrapping_mul(3_266_489_909);
    b = (b ^ (b >> 16)).wrapping_mul(2_246_822_507) ^ (a ^ (a >> 13)).wrapping_mul(3_266_489_909);
    let value = 4_294_967_296u64 * (2_097_151 & b as u64) + a as u64;
    format!("{value:014x}")
}

/// The ids of a message's blocks by their sources in order: two blocks of one source are two blocks.
pub fn ui_block_ids(sources: &[&str]) -> Vec<String> {
    let mut seen: HashMap<String, usize> = HashMap::new();
    sources
        .iter()
        .map(|source| {
            let hash = ui_block_id(source);
            let n = seen.entry(hash.clone()).or_insert(0);
            let id = if *n == 0 { hash } else { format!("{hash}-{n}") };
            *n += 1;
            id
        })
        .collect()
}

/// The message a form's `@ToAssistant` step sends: readable Markdown, then a ```ui-response trailer Pim reads to
/// lock the form again after a reload (`packages/ui-lang/src/response.ts`).
pub fn ui_turn(
    markdown: &str,
    block: &str,
    message_id: Option<&str>,
    values: &serde_json::Map<String, Value>,
    state: &serde_json::Map<String, Value>,
    context: Option<&Value>,
) -> String {
    let mut trailer = serde_json::Map::new();
    trailer.insert("block".into(), block.into());
    if let Some(id) = message_id {
        trailer.insert("messageId".into(), id.into());
    }
    trailer.insert("values".into(), Value::Object(values.iter().map(|(k, v)| (k.clone(), Value::String(crate::transcript::plain(v)))).collect()));
    trailer.insert("graded".into(), Value::Object(Default::default()));
    if !state.is_empty() {
        trailer.insert("state".into(), Value::Object(state.clone()));
    }
    if let Some(context) = context.filter(|c| !c.is_null()) {
        trailer.insert("context".into(), context.clone());
    }
    format!("{markdown}\n\n```ui-response\n{}\n```", Value::Object(trailer))
}

/// A value as text, as a form's field holds it.
pub fn plain(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

// ---- the turn list ----

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StepStatus {
    Running,
    Done,
    Failed,
}

/// One thing the agent did: a heading of its reasoning, or a tool call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Step {
    Thinking {
        text: String,
    },
    Tool {
        id: String,
        name: String,
        label: String,
        status: StepStatus,
        /// The pictures its result returned. They belong to the work, not to the answer that follows it.
        images: Vec<ToolImage>,
        /// For a Code Mode call, the script and what came back.
        code: Option<CodeRun>,
    },
}

/// What a Code Mode call ran and what it answered: only the text Pim sends with the call and its result, as it is. Pim
/// has already cut a long result to its limits and says so in the text.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CodeRun {
    /// The JavaScript submitted. It grows while the call is being written.
    pub script: String,
    /// The text parts of the result in order, once it has come.
    pub output: Option<Vec<String>>,
}

const CODEMODE: &str = "codemode";

impl Step {
    pub fn label(&self) -> &str {
        match self {
            Step::Thinking { text } => text,
            Step::Tool { label, .. } => label,
        }
    }
}

/// A picture in a message: kept by Pim at an address, or still inline.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ImageSource {
    Url(String),
    Inline { mime: String, data: String },
}

/// A picture a tool returned, and the key its pixels are kept under.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolImage {
    /// The address of one Pim keeps; for an inline one, a key made from its content, so it is the same live and
    /// replayed, and two calls that reuse an id do not share a picture.
    pub key: String,
    pub source: ImageSource,
}

impl ToolImage {
    fn new(source: ImageSource) -> ToolImage {
        let key = match &source {
            ImageSource::Url(url) => url.clone(),
            ImageSource::Inline { mime, data } => {
                let mut hasher = DefaultHasher::new();
                (mime, data).hash(&mut hasher);
                format!("inline:tool:{}-{:016x}", data.len(), hasher.finish())
            }
        };
        ToolImage { key, source }
    }
}

/// A line of the transcript.
#[derive(Debug, Clone, PartialEq)]
pub enum Item {
    User {
        id: String,
        text: String,
        images: usize,
        /// The pictures sent with it, to draw.
        sources: Vec<ImageSource>,
        timestamp: i64,
    },
    /// What Pim or another agent told the agent, shown as a muted line (or compaction boundary).
    System {
        id: String,
        /// A notice's one-line title, or a compaction's summary.
        text: String,
        /// The whole notice, when it says more than the title does.
        detail: Option<String>,
        compaction: bool,
    },
    /// The agent's work before a message: shown as "Worked for 42s" once done, a growing list while it works. Its id
    /// names the message it follows, so it stays the same from the first step to the answer.
    Activity { id: String, steps: Vec<Step>, running: bool, seconds: Option<i64> },
    Assistant {
        id: String,
        /// The message's text as written, for Copy.
        text: String,
        blocks: Vec<Block>,
        error: Option<String>,
        streaming: bool,
        timestamp: i64,
        /// Optional dollar cost reported for this response.
        cost_usd: Option<f64>,
    },
    /// A message waiting behind the run.
    Queued { id: i64, text: String },
}

const REPLY_REMINDER: &str = "[Reply required]";
const INTRODUCTION: &str = "[Introduction]";
pub(crate) const FILE_CHANGES: &str = "[Files you changed since your last turn]";

/// What a user-role message is: the person's own words, something Pim told the agent, or the harness's own prompt.
enum UserText {
    Person(String),
    Notice { title: String, detail: Option<String> },
    Hidden,
}

fn classify_user_text(text: &str) -> UserText {
    let text = text.trim();
    if text.starts_with(REPLY_REMINDER) || text.starts_with("[Delivery required]") || text.starts_with(INTRODUCTION) {
        return UserText::Hidden;
    }
    // `[Approval x]`, `[Scheduled task …]`, `[Trigger "…" id]`, `[Connector event]`, `[Task update]`, `[Coding thread …]`, `[From name]`.
    if let Some(rest) = text.strip_prefix('[') {
        let label = rest.split(']').next().unwrap_or("");
        let notice = ["Approval ", "Scheduled task", "Trigger \"", "Connector event", "App event", "Task update", "Coding thread ", "From "]
            .iter()
            .any(|p| label.starts_with(p));
        if notice {
            let (title, detail) = notice_parts(text);
            return UserText::Notice { title, detail };
        }
        // A computer app sent it in the person's name: its label is shown in its place, and the rest as the message.
        if let Some(app) = label.strip_prefix("Via app: ") {
            let body = rest[label.len()..].trim_start_matches(']').trim();
            return UserText::Person(if body.is_empty() { format!("Via {app}") } else { body.to_string() });
        }
    }
    UserText::Person(text.to_string())
}

/// The most characters a notice's title has, as in the web app.
const NOTICE_TITLE: usize = 120;

/// A notice's title, and its whole text when that says more than the title does.
fn notice_parts(text: &str) -> (String, Option<String>) {
    let text = text.trim();
    let (title, whole) = match trigger_parts(text) {
        // What the trigger was told to do is left for the detail.
        Some((name, body)) => (format!("Trigger: {name}"), body.is_empty()),
        None => match text.strip_prefix('[').and_then(|rest| rest.split_once(']')) {
            Some((label, body)) => {
                let body = body.trim();
                let first = body.lines().next().unwrap_or("").trim();
                match first.strip_prefix("It ").filter(|_| label.starts_with("Coding thread ")) {
                    Some(outcome) => {
                        let outcome = outcome.trim_end_matches('.');
                        (format!("{label} {outcome}"), body.trim_end_matches('.').strip_prefix("It ") == Some(outcome))
                    }
                    None if first.is_empty() => (label.to_string(), true),
                    None => (format!("{label}: {first}"), body == first),
                }
            }
            None => {
                let first = text.lines().next().unwrap_or("").trim();
                (first.to_string(), text == first)
            }
        },
    };
    let capped = title.chars().count() > NOTICE_TITLE;
    let title = if capped { truncate(&title, NOTICE_TITLE - 1) } else { title };
    (title, (capped || !whole).then(|| text.to_string()))
}

/// The name and instruction of a `[Trigger "name" id] …` message. The name may itself hold brackets or quotes.
fn trigger_parts(text: &str) -> Option<(&str, &str)> {
    let rest = text.strip_prefix("[Trigger \"")?;
    let line = rest.lines().next()?;
    line.match_indices("\" ").find_map(|(at, quote)| {
        let id_at = at + quote.len();
        let end = id_at + line[id_at..].find(']')?;
        let id = &line[id_at..end];
        (!id.is_empty() && !id.contains(char::is_whitespace)).then(|| (&line[..at], rest[end + 1..].trim()))
    })
}

/// A heading line of the agent's summarized reasoning (`**Comparing flight prices**`).
pub fn reasoning_headings(thinking: &str) -> Vec<String> {
    thinking
        .lines()
        .filter_map(|line| {
            let line = line.trim();
            let inner = line.strip_prefix("**")?.strip_suffix("**")?;
            (!inner.is_empty() && !inner.contains('*')).then(|| inner.trim().to_string())
        })
        .collect()
}

/// A short line for a tool call: `$ command` for the shell, else its name and the first thing it was given.
pub fn tool_label(name: &str, arguments: &Value) -> String {
    let argument =
        |keys: &[&str]| keys.iter().find_map(|k| arguments.get(*k).and_then(Value::as_str)).map(|s| s.lines().next().unwrap_or("").trim().to_string());
    match name {
        "shell" | "bash" => argument(&["command", "cmd"]).map(|c| format!("$ {c}")).unwrap_or_else(|| name.to_string()),
        _ => {
            let first = arguments
                .as_object()
                .and_then(|o| o.values().find_map(|v| v.as_str().map(|s| s.lines().next().unwrap_or("").trim().to_string())))
                .filter(|s| !s.is_empty());
            match first {
                Some(first) => format!("{} {}", name.replace('_', " "), truncate(&first, 60)),
                None => name.replace('_', " "),
            }
        }
    }
}

pub fn truncate(text: &str, max: usize) -> String {
    if text.chars().count() <= max { text.to_string() } else { format!("{}…", text.chars().take(max).collect::<String>().trim_end()) }
}

fn steps_of(message: &Message, steps: &mut Vec<Step>) {
    for part in &message.parts {
        match part {
            MessagePart::Thinking { text } => {
                let headings = reasoning_headings(text);
                let line =
                    if headings.is_empty() { text.lines().find(|l| !l.trim().is_empty()).map(|l| truncate(l.trim(), 80)) } else { headings.last().cloned() };
                if let Some(line) = line {
                    steps.push(Step::Thinking { text: line });
                }
            }
            MessagePart::ToolCall { id, name, arguments } => {
                steps.push(Step::Tool {
                    id: id.clone(),
                    name: name.clone(),
                    label: tool_label(name, arguments),
                    status: StepStatus::Running,
                    images: Vec::new(),
                    code: (name == CODEMODE)
                        .then(|| CodeRun { script: arguments.get("code").and_then(Value::as_str).unwrap_or_default().to_string(), output: None }),
                });
            }
            _ => {}
        }
    }
}

/// Gives a tool's result to the step that called it: in the work still gathering, or already folded above a message
/// (one that said something and called a tool). A result whose call is not here, such as one whose call is on an older
/// page, becomes a step of the work at hand if it has pictures to keep.
fn settle(items: &mut [Item], steps: &mut Vec<Step>, call: &str, name: &str, content: &[Value], failed: bool) {
    let outcome = if failed { StepStatus::Failed } else { StepStatus::Done };
    let returned = tool_result_images(content).into_iter().map(ToolImage::new);
    let text = || content.iter().filter(|part| part.get("type").and_then(Value::as_str) == Some("text"));
    let output = || Some(text().filter_map(|part| part.get("text").and_then(Value::as_str)).map(str::to_string).collect());
    let folded = items
        .iter_mut()
        .rev()
        .filter_map(|item| match item {
            Item::Activity { steps, .. } => Some(steps),
            _ => None,
        })
        .flat_map(|steps| steps.iter_mut().rev());
    for step in steps.iter_mut().rev().chain(folded) {
        if let Step::Tool { id, status, images, code, .. } = step
            && id == call
        {
            *status = outcome;
            images.extend(returned);
            if let Some(code) = code {
                code.output = output();
            }
            return;
        }
    }
    let images: Vec<ToolImage> = returned.collect();
    if !images.is_empty() {
        let name = if name.is_empty() { "tool" } else { name };
        let code = (name == CODEMODE).then(|| CodeRun { script: String::new(), output: output() });
        steps.push(Step::Tool { id: call.to_string(), name: name.to_string(), label: tool_label(name, &Value::Null), status: outcome, images, code });
    }
}

/// Extracts any image content blocks from a tool result's `content` JSON array.
fn tool_result_images(content: &[Value]) -> Vec<ImageSource> {
    content
        .iter()
        .filter_map(|item| {
            let obj = item.as_object()?;
            if obj.get("type").and_then(Value::as_str) != Some("image") {
                return None;
            }
            if let Some(url) = obj.get("url").and_then(Value::as_str).filter(|u| !u.trim().is_empty()) {
                return Some(ImageSource::Url(url.trim().to_string()));
            }
            let data = obj.get("data").and_then(Value::as_str).filter(|d| !d.is_empty())?;
            let mime = obj.get("mimeType").or_else(|| obj.get("mime_type")).and_then(Value::as_str).unwrap_or_default().to_string();
            Some(ImageSource::Inline { mime, data: data.to_string() })
        })
        .collect()
}

/// Returns `(message_id, path)` for the latest `canvas_open_file` tool call in the most recent assistant
/// turn (after the last user message), when that tool call did not fail and named a canonical `/workspace/...` file.
pub fn latest_canvas_open_in_messages(messages: &[Message]) -> Option<(String, String)> {
    let start = messages.iter().rposition(|m| m.role == Role::User).map(|i| i + 1).unwrap_or(0);
    let tail = &messages[start..];
    let mut failed_calls = std::collections::HashSet::new();
    for msg in tail {
        if msg.role == Role::Tool {
            for part in &msg.parts {
                if let MessagePart::ToolResult { id, error: true, .. } = part {
                    failed_calls.insert(id.as_str());
                }
            }
        }
    }
    let mut found: Option<(String, String)> = None;
    for msg in tail {
        if msg.role != Role::Assistant {
            continue;
        }
        for part in &msg.parts {
            if let MessagePart::ToolCall { id, name, arguments } = part
                && name == "canvas_open_file"
                && !failed_calls.contains(id.as_str())
                && let Some(path) = arguments.get("path").and_then(Value::as_str).map(str::trim)
                && path.starts_with("/workspace/")
                && path.split('/').count() >= 3
                && !path.split('/').skip(1).any(|seg| seg.is_empty() || seg == "." || seg == "..")
                && !path.contains(['?', '#', '\\'])
            {
                found = Some((msg.id.clone(), path.to_string()));
            }
        }
    }
    found
}

/// Extracts the readable Markdown body of a compaction notice, stripping any <summary>...</summary> wrapper.
fn extract_compaction_summary(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(start) = trimmed.find("<summary>") {
        let after = &trimmed[start + "<summary>".len()..];
        let body = after.find("</summary>").map(|end| &after[..end]).unwrap_or(after);
        return body.trim().to_string();
    }
    trimmed.to_string()
}

/// The transcript's lines from a chat's messages, the answer being written and what waits behind the run.
pub fn build_transcript(messages: &[Message], writing: Option<&Message>, queue: &[Queued], running: bool) -> Vec<Item> {
    let mut items = Vec::new();
    let mut steps: Vec<Step> = Vec::new();
    // The last message drawn: the work gathering in `steps` follows it, and is named after it.
    let mut after: Option<String> = None;
    let mut first_at: Option<i64> = None;
    let mut last_at: i64 = 0;

    fn flush(items: &mut Vec<Item>, steps: &mut Vec<Step>, first_at: &mut Option<i64>, last_at: i64, running: bool, after: Option<&str>) {
        if !steps.is_empty() {
            let seconds = first_at.map(|f| ((last_at - f) / 1000).max(0));
            let id = match after {
                Some(message) => format!("activity:after:{message}"),
                None => "activity:start".to_string(),
            };
            items.push(Item::Activity { id, steps: std::mem::take(steps), running, seconds });
        }
        *first_at = None;
    }

    for message in messages.iter().chain(writing) {
        let streaming = message.partial;
        match message.role {
            Role::User => {
                let text: String = message
                    .parts
                    .iter()
                    .filter_map(|p| match p {
                        MessagePart::Text { text } if !text.starts_with(FILE_CHANGES) => Some(text.as_str()),
                        _ => None,
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                let sources: Vec<ImageSource> = message
                    .parts
                    .iter()
                    .filter_map(|p| match p {
                        MessagePart::Image { url: Some(url), .. } => Some(ImageSource::Url(url.clone())),
                        MessagePart::Image { data: Some(data), mime_type, .. } => {
                            Some(ImageSource::Inline { mime: mime_type.clone().unwrap_or_default(), data: data.clone() })
                        }
                        _ => None,
                    })
                    .collect();
                let images = message.parts.iter().filter(|p| matches!(p, MessagePart::Image { .. })).count();
                // What is not drawn does not part the work around it.
                if message.steer_queued {
                    continue;
                }
                let item = match classify_user_text(&text) {
                    UserText::Person(text) => Item::User { id: message.id.clone(), text, images, sources, timestamp: message.timestamp },
                    UserText::Notice { title, detail } => Item::System { id: message.id.clone(), text: title, detail, compaction: false },
                    UserText::Hidden => continue,
                };
                flush(&mut items, &mut steps, &mut first_at, last_at, false, after.as_deref());
                after = Some(message.id.clone());
                items.push(item);
            }
            Role::Notice => {
                let raw = message.text();
                let (text, detail) = if message.compaction {
                    let cleaned = extract_compaction_summary(&raw);
                    (if cleaned.is_empty() { "Earlier messages were summarized.".to_string() } else { cleaned }, None)
                } else {
                    notice_parts(&raw)
                };
                if !text.trim().is_empty() {
                    flush(&mut items, &mut steps, &mut first_at, last_at, false, after.as_deref());
                    after = Some(message.id.clone());
                    items.push(Item::System { id: message.id.clone(), text, detail, compaction: message.compaction });
                }
            }
            Role::Tool => {
                for part in &message.parts {
                    if let MessagePart::ToolResult { id, name, content, error, .. } = part {
                        settle(&mut items, &mut steps, id, name, content, *error);
                    }
                }
                last_at = last_at.max(message.timestamp);
            }
            Role::Assistant => {
                first_at.get_or_insert(message.timestamp);
                last_at = last_at.max(message.timestamp);
                steps_of(message, &mut steps);
                let text = message.text();
                let has_direct_images = message.parts.iter().any(|p| {
                    matches!(p, MessagePart::Image { url: Some(_), .. } | MessagePart::Image { data: Some(_), .. })
                });
                if !text.trim().is_empty() || has_direct_images || message.error.is_some() {
                    // The agent's work folds into a line above the message it led to.
                    flush(&mut items, &mut steps, &mut first_at, last_at, false, after.as_deref());
                    after = Some(message.id.clone());
                    // Build blocks preserving exact interleaved order of Text and Image parts.
                    let mut blocks = Vec::new();
                    if has_direct_images {
                        let mut text_buf = String::new();
                        let flush_text = |buf: &mut String, out: &mut Vec<Block>| {
                            if !buf.trim().is_empty() {
                                out.extend(split_blocks(buf));
                            }
                            buf.clear();
                        };
                        for part in &message.parts {
                            match part {
                                MessagePart::Text { text: t } => {
                                    if !text_buf.is_empty() {
                                        text_buf.push_str("\n\n");
                                    }
                                    text_buf.push_str(t);
                                }
                                MessagePart::Image { url: Some(url), .. } => {
                                    flush_text(&mut text_buf, &mut blocks);
                                    blocks.push(Block::Image(ImageSource::Url(url.clone())));
                                }
                                MessagePart::Image { data: Some(data), mime_type, .. } => {
                                    flush_text(&mut text_buf, &mut blocks);
                                    blocks.push(Block::Image(ImageSource::Inline {
                                        mime: mime_type.clone().unwrap_or_default(),
                                        data: data.clone(),
                                    }));
                                }
                                _ => {}
                            }
                        }
                        flush_text(&mut text_buf, &mut blocks);
                    } else {
                        blocks = split_blocks(&text);
                    }
                    items.push(Item::Assistant {
                        id: message.id.clone(),
                        text: text.clone(),
                        blocks,
                        error: message.error.clone(),
                        streaming,
                        timestamp: message.timestamp,
                        cost_usd: message.cost_usd(),
                    });
                }
            }
        }
    }
    // The work after the last message: still going, or what the agent did before it stopped.
    flush(&mut items, &mut steps, &mut first_at, last_at, running, after.as_deref());
    items.extend(queue.iter().map(|q| Item::Queued { id: q.id, text: q.text() }));
    items
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn markdown_around_a_ui_block_is_split_in_order() {
        let text = "Here is a form:\n\n```ui\nroot = Stack([])\n```\n\nFill it in.";
        let blocks = split_blocks(text);
        assert_eq!(
            blocks,
            vec![
                Block::Markdown("Here is a form:".into()),
                Block::Fence { kind: FenceKind::Ui, language: "ui".into(), source: "root = Stack([])".into(), open: false },
                Block::Markdown("Fill it in.".into()),
            ]
        );
    }

    #[test]
    fn a_fence_still_arriving_is_open_and_keeps_what_has_come() {
        let blocks = split_blocks("Intro\n```ui\nroot = Stack([\n  Text(\"hi\"),");
        assert_eq!(blocks.len(), 2);
        assert_eq!(blocks[1], Block::Fence { kind: FenceKind::Ui, language: "ui".into(), source: "root = Stack([\n  Text(\"hi\"),".into(), open: true });
    }

    #[test]
    fn other_fences_have_their_own_kinds_and_ui_response_is_not_ui() {
        let text = "```cards\n[]\n```\n```gallery\n[]\n```\n```videos\n[]\n```\n```mermaid\ngraph TD\n```\n```widget\nx\n```\n```rust\nfn main() {}\n```\n```ui-response\n{}\n```";
        let kinds: Vec<FenceKind> = split_blocks(text).iter().map(|b| if let Block::Fence { kind, .. } = b { *kind } else { panic!() }).collect();
        assert_eq!(
            kinds,
            vec![FenceKind::Cards, FenceKind::Gallery, FenceKind::Videos, FenceKind::Mermaid, FenceKind::Widget, FenceKind::Code, FenceKind::Code]
        );
    }

    #[test]
    fn a_fence_inside_a_longer_fence_is_its_text_not_a_block() {
        let text = "````md\nShown as code:\n```ui\nroot = Stack([])\n```\n````\nafter";
        let blocks = split_blocks(text);
        assert_eq!(blocks.len(), 2);
        let Block::Fence { kind, language, source, open } = &blocks[0] else { panic!() };
        assert_eq!((*kind, language.as_str(), *open), (FenceKind::Code, "md", false));
        assert!(source.contains("```ui\nroot = Stack([])\n```"));
        // A tilde fence does not close a backtick fence, nor a shorter run of backticks a longer one.
        let blocks = split_blocks("```ui\nA\n~~~\n``\nB\n```\ndone");
        assert_eq!(blocks[0], Block::Fence { kind: FenceKind::Ui, language: "ui".into(), source: "A\n~~~\n``\nB".into(), open: false });
    }

    #[test]
    fn indented_four_spaces_is_not_a_fence() {
        let blocks = split_blocks("    ```ui\n    nope\n    ```");
        assert_eq!(blocks.len(), 1);
        assert!(matches!(&blocks[0], Block::Markdown(_)));
    }

    #[test]
    fn plain_markdown_stays_one_block_and_empty_text_none() {
        assert_eq!(split_blocks("# Title\n\nA paragraph.\n\n- one\n- two"), vec![Block::Markdown("# Title\n\nA paragraph.\n\n- one\n- two".into())]);
        assert!(split_blocks("  \n\n").is_empty());
    }

    #[test]
    fn cards_parse_once_the_array_is_whole() {
        let items = reply_items(r#"[{"title":"A","url":"https://a.example","meta":"m"},{"image":"/workspace/x.png"}]"#).unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].title.as_deref(), Some("A"));
        assert_eq!(items[1].image.as_deref(), Some("/workspace/x.png"));
        assert!(reply_items(r#"[{"title":"A""#).is_none(), "half an array is not yet cards");
    }

    #[test]
    fn block_ids_match_the_web_apps_hash() {
        // Computed with `uiBlockId` of packages/ui-lang/src/state.ts.
        assert_eq!(ui_block_id("root = Stack([])"), "0c72d3f719ba2a");
        assert_eq!(ui_block_id("root = Card([TextContent(\"héllo 🎉\")])\n"), "1260a229f6a800");
        assert_eq!(ui_block_id(""), "0bdcb81aee8d83");
        // Line endings and the space around a block's source do not tell it apart.
        assert_eq!(ui_block_id("a\r\nb  "), "1de594bc8e1ca1");
        assert_eq!(ui_block_id("a\nb"), "1de594bc8e1ca1");
    }

    #[test]
    fn two_blocks_of_one_source_are_two_blocks() {
        let ids = ui_block_ids(&["x", "y", "x", "x"]);
        assert_eq!(ids[2], format!("{}-1", ids[0]));
        assert_eq!(ids[3], format!("{}-2", ids[0]));
        assert_ne!(ids[0], ids[1]);
    }

    #[test]
    fn a_form_turn_is_readable_markdown_then_one_trailer() {
        let mut values = serde_json::Map::new();
        values.insert("name".into(), "Ada".into());
        let turn = ui_turn("**Name:** Ada", "abc123", Some("42"), &values, &serde_json::Map::new(), Some(&serde_json::json!({ "step": 2 })));
        let (readable, trailer) = turn.split_once("\n\n```ui-response\n").unwrap();
        assert_eq!(readable, "**Name:** Ada");
        let json: Value = serde_json::from_str(trailer.strip_suffix("\n```").unwrap()).unwrap();
        assert_eq!(json["block"], "abc123");
        assert_eq!(json["messageId"], "42");
        assert_eq!(json["values"]["name"], "Ada");
        assert_eq!(json["context"]["step"], 2);
        assert!(json.get("state").is_none(), "no state key when there is none");
    }

    fn msg(id: &str, role: Role, parts: Vec<MessagePart>, timestamp: i64) -> Message {
        Message {
            id: id.into(),
            role,
            parts,
            timestamp,
            stop_reason: None,
            error: None,
            compaction: false,
            direct_reply: false,
            steer_queued: false,
            partial: false,
            ui_state: None,
            usage: None,
            cost: None,
        }
    }
    fn text(t: &str) -> MessagePart {
        MessagePart::Text { text: t.into() }
    }
    fn call(id: &str, name: &str, args: Value) -> MessagePart {
        MessagePart::ToolCall { id: id.into(), name: name.into(), arguments: args }
    }
    fn result(id: &str, error: bool) -> MessagePart {
        MessagePart::ToolResult { id: id.into(), name: "x".into(), content: vec![], error, details: None }
    }

    #[test]
    fn tool_calls_fold_into_one_activity_line_above_the_reply() {
        let messages = vec![
            msg("1", Role::User, vec![text("list the files")], 1_000),
            msg(
                "2",
                Role::Assistant,
                vec![
                    MessagePart::Thinking { text: "**Checking the folder**\nlooking".into() },
                    call("c1", "shell", serde_json::json!({ "command": "ls -la\nmore" })),
                ],
                2_000,
            ),
            msg("3", Role::Tool, vec![result("c1", false)], 4_000),
            msg("4", Role::Assistant, vec![call("c2", "web_search", serde_json::json!({ "query": "rune ui" }))], 5_000),
            msg("5", Role::Tool, vec![result("c2", true)], 9_000),
            msg("6", Role::Assistant, vec![text("Here they are.")], 10_000),
        ];
        let items = build_transcript(&messages, None, &[], false);
        assert_eq!(items.len(), 3);
        assert!(matches!(&items[0], Item::User { text, .. } if text == "list the files"));
        let Item::Activity { steps, running, seconds, .. } = &items[1] else { panic!("{items:?}") };
        assert!(!running);
        assert_eq!(*seconds, Some(8), "from the first work to the last, 2s to 10s");
        assert_eq!(
            steps,
            &vec![
                Step::Thinking { text: "Checking the folder".into() },
                Step::Tool { id: "c1".into(), name: "shell".into(), label: "$ ls -la".into(), status: StepStatus::Done, images: vec![], code: None },
                Step::Tool {
                    id: "c2".into(),
                    name: "web_search".into(),
                    label: "web search rune ui".into(),
                    status: StepStatus::Failed,
                    images: vec![],
                    code: None
                },
            ]
        );
        assert!(matches!(&items[2], Item::Assistant { blocks, streaming: false, .. } if blocks == &vec![Block::Markdown("Here they are.".into())]));
    }

    #[test]
    fn work_in_progress_shows_running_steps_and_the_answer_being_written() {
        let messages = vec![
            msg("1", Role::User, vec![text("hi")], 0),
            msg("2", Role::Assistant, vec![call("c1", "shell", serde_json::json!({ "command": "sleep 9" }))], 1),
        ];
        let mut writing = msg("3", Role::Assistant, vec![text("Partial ans")], 2);
        writing.partial = true;
        let queue = vec![Queued { id: 7, mode: "followUp".into(), content: Value::String("and also".into()) }];
        let items = build_transcript(&messages, Some(&writing), &queue, true);
        assert!(matches!(&items[1], Item::Activity { running: false, .. }), "folds above the answer being written");
        assert!(matches!(&items[2], Item::Assistant { streaming: true, .. }));
        assert!(matches!(&items[3], Item::Queued { id: 7, text } if text == "and also"));
        // With no answer yet the steps are the live list.
        let items = build_transcript(&messages, None, &[], true);
        assert!(matches!(&items[1], Item::Activity { running: true, steps, .. } if steps.len() == 1));
    }

    #[test]
    fn what_pim_told_the_agent_is_a_muted_line_and_the_harnesss_prompts_are_hidden() {
        let messages = vec![
            msg("1", Role::User, vec![text("[Approval a1] Approved: rename the agent")], 0),
            msg("2", Role::User, vec![text("[Reply required] Your last answer had no text")], 0),
            msg("3", Role::User, vec![text("[Introduction] hello")], 0),
            msg("4", Role::User, vec![text(FILE_CHANGES), text("my own words")], 0),
            msg("5", Role::User, vec![text("[Via app: Notes]\nsummarize this")], 0),
        ];
        let items = build_transcript(&messages, None, &[], false);
        assert_eq!(items.len(), 3, "{items:?}");
        assert!(matches!(&items[0], Item::System { text, .. } if text == "Approval a1: Approved: rename the agent"));
        assert!(matches!(&items[1], Item::User { text, .. } if text == "my own words"));
        assert!(matches!(&items[2], Item::User { text, .. } if text == "summarize this"));
    }

    fn notice(said: &str) -> (String, Option<String>) {
        match build_transcript(&[msg("1", Role::User, vec![text(said)], 0)], None, &[], false).remove(0) {
            Item::System { text, detail, .. } => (text, detail),
            other => panic!("not a notice: {other:?}"),
        }
    }

    #[test]
    fn a_trigger_notice_is_titled_by_its_name_and_keeps_its_instruction() {
        let said = "[Trigger \"Verify Pim.app PR #260 install\" tg_01abc] Check that the app installs.\n\n(Due at 2026-12-26T10:00:00.000Z.)";
        assert_eq!(notice(said), ("Trigger: Verify Pim.app PR #260 install".to_string(), Some(said.to_string())));
        let odd = "[Trigger \"A [b] \"c\" d\" tg_2] go";
        assert_eq!(notice(odd).0, "Trigger: A [b] \"c\" d");
    }

    #[test]
    fn a_scheduled_task_or_approval_notice_has_detail_only_when_there_is_more_to_say() {
        assert_eq!(notice("[Scheduled task] Check the mail"), ("Scheduled task: Check the mail".to_string(), None));
        let said = "[Scheduled task daily] Check the mail\nand the calendar";
        assert_eq!(notice(said), ("Scheduled task daily: Check the mail".to_string(), Some(said.to_string())));
        assert_eq!(notice("[Approval a1] Approved: rename the agent"), ("Approval a1: Approved: rename the agent".to_string(), None));
        let said = format!("[Approval a1] Approved: {}", "é".repeat(300));
        let (title, detail) = notice(&said);
        assert_eq!(title.chars().count(), 120);
        assert!(title.ends_with('…'), "{title}");
        assert_eq!(detail, Some(said));
    }

    #[test]
    fn a_coding_thread_notice_says_how_the_turn_ended() {
        let said = "[Coding thread abc123] It finished its turn.\nState: idle.\nIt last said:\nDone.";
        assert_eq!(notice(said), ("Coding thread abc123 finished its turn".to_string(), Some(said.to_string())));
        assert_eq!(notice("[Coding thread abc123] It failed."), ("Coding thread abc123 failed".to_string(), None));
        assert_eq!(notice("[Coding thread abc123] Stalled: no progress."), ("Coding thread abc123: Stalled: no progress.".to_string(), None));
    }

    #[test]
    fn a_failed_answer_with_no_text_still_shows_its_error() {
        let mut failed = msg("1", Role::Assistant, vec![], 0);
        failed.error = Some("The model ran out of output tokens".into());
        let items = build_transcript(&[failed], None, &[], false);
        assert!(matches!(&items[0], Item::Assistant { error: Some(e), .. } if e.contains("output tokens")));
    }

    #[test]
    fn a_steer_still_queued_is_not_drawn_twice() {
        let mut steering = msg("9", Role::User, vec![text("hurry")], 0);
        steering.steer_queued = true;
        assert!(build_transcript(&[steering], None, &[], true).is_empty());
    }

    #[test]
    fn markdown_image_urls_extracts_workspace_and_api_images_and_skips_code() {
        let md = concat!(
            "Here is the screenshot:\n\n",
            "![Pim final daylight chat](/workspace/images/pim-final-daylight-chat.png)\n",
            "Inline ![Upload](/workspace/uploads/photo(1).jpg \"Photo\") and ![Cap](</workspace/.pim/captures/shot 1.webp>)\n",
            "Duplicate ![Again](/workspace/images/pim-final-daylight-chat.png)\n",
            "Not in inline code: `![skip](/workspace/images/skip.png)`\n",
            "```md\n![skip fence](/workspace/images/skip2.png)\n```\n",
        );
        assert_eq!(
            markdown_image_urls(md),
            vec!["/workspace/images/pim-final-daylight-chat.png", "/workspace/uploads/photo(1).jpg", "/workspace/.pim/captures/shot 1.webp",]
        );
    }

    #[test]
    fn assistant_interleaved_text_and_image_parts_preserve_order() {
        let messages = vec![
            msg("1", Role::User, vec![text("show me")], 10),
            msg(
                "2",
                Role::Assistant,
                vec![
                    text("Before:"),
                    MessagePart::Image { mime_type: Some("image/png".into()), url: Some("/workspace/a.png".into()), data: None },
                    text("After:"),
                    MessagePart::Image { mime_type: Some("image/png".into()), url: Some("/workspace/b.png".into()), data: None },
                ],
                20,
            ),
        ];
        let items = build_transcript(&messages, None, &[], false);
        let Item::Assistant { blocks, .. } = &items[1] else { panic!("{items:?}") };
        assert_eq!(
            blocks,
            &vec![
                Block::Markdown("Before:".into()),
                Block::Image(ImageSource::Url("/workspace/a.png".into())),
                Block::Markdown("After:".into()),
                Block::Image(ImageSource::Url("/workspace/b.png".into())),
            ]
        );
    }

    fn returned(id: &str, content: Vec<Value>, error: bool) -> MessagePart {
        MessagePart::ToolResult { id: id.into(), name: "screenshot".into(), content, error, details: None }
    }
    fn picture(url: &str) -> Value {
        serde_json::json!({ "type": "image", "url": url })
    }
    fn inline(data: &str) -> Value {
        serde_json::json!({ "type": "image", "mimeType": "image/png", "data": data })
    }
    /// A tool call's id and the keys of the pictures it returned.
    type Returned<'a> = (&'a str, Vec<&'a str>);
    /// Each activity's id with what each of its tool steps returned.
    fn pictures(items: &[Item]) -> Vec<(&str, Vec<Returned<'_>>)> {
        items
            .iter()
            .filter_map(|item| match item {
                Item::Activity { id, steps, .. } => Some((
                    id.as_str(),
                    steps
                        .iter()
                        .filter_map(|step| match step {
                            Step::Tool { id, images, .. } => Some((id.as_str(), images.iter().map(|i| i.key.as_str()).collect())),
                            Step::Thinking { .. } => None,
                        })
                        .collect(),
                )),
                _ => None,
            })
            .collect()
    }
    /// The pictures an answer draws of its own, outside its Markdown.
    fn answer_pictures(items: &[Item]) -> Vec<&ImageSource> {
        items
            .iter()
            .filter_map(|item| match item {
                Item::Assistant { blocks, .. } => Some(blocks.iter().filter_map(|b| if let Block::Image(source) = b { Some(source) } else { None })),
                _ => None,
            })
            .flatten()
            .collect()
    }

    #[test]
    fn tool_pictures_stay_with_the_step_that_returned_them_and_never_join_the_answer() {
        let messages = vec![
            msg("1", Role::User, vec![text("capture")], 10),
            msg("2", Role::Assistant, vec![call("c1", "screenshot", Value::Null), call("c2", "codemode", Value::Null)], 20),
            // Results need not arrive in the order of the calls; a failed one keeps its picture too.
            msg("3", Role::Tool, vec![returned("c2", vec![inline("AAAA")], true)], 30),
            msg("4", Role::Tool, vec![returned("c1", vec![picture("/api/images/one"), picture("/workspace/two.png")], false)], 31),
            msg("5", Role::Assistant, vec![text("Done!\n\n![One](/api/images/one)")], 40),
        ];
        let items = build_transcript(&messages, None, &[], false);
        let inline_key = ToolImage::new(ImageSource::Inline { mime: "image/png".into(), data: "AAAA".into() }).key;
        assert!(inline_key.starts_with("inline:tool:"));
        assert_eq!(
            pictures(&items),
            vec![("activity:after:1", vec![("c1", vec!["/api/images/one", "/workspace/two.png"]), ("c2", vec![inline_key.as_str()])])]
        );
        assert!(answer_pictures(&items).is_empty(), "{items:?}");
        let Some(Item::Assistant { blocks, .. }) = items.last() else { panic!("{items:?}") };
        assert_eq!(blocks, &vec![Block::Markdown("Done!\n\n![One](/api/images/one)".into())], "what the answer shares stays where it is");
    }

    #[test]
    fn a_result_finds_its_call_after_the_work_was_folded_above_what_the_agent_said() {
        let messages = vec![
            msg("1", Role::User, vec![text("look")], 10),
            msg("2", Role::Assistant, vec![text("Let me look."), call("c1", "screenshot", Value::Null)], 20),
            msg("3", Role::Tool, vec![returned("c1", vec![picture("/api/images/a")], false)], 30),
            msg("4", Role::Assistant, vec![call("c2", "screenshot", Value::Null)], 40),
            msg("5", Role::Tool, vec![returned("c2", vec![picture("/api/images/b")], false)], 50),
            msg("6", Role::Assistant, vec![text("There.")], 60),
        ];
        let items = build_transcript(&messages, None, &[], false);
        assert_eq!(
            pictures(&items),
            vec![("activity:after:1", vec![("c1", vec!["/api/images/a"])]), ("activity:after:2", vec![("c2", vec!["/api/images/b"])])]
        );
        let Item::Activity { steps, .. } = &items[1] else { panic!("{items:?}") };
        assert!(matches!(&steps[0], Step::Tool { status: StepStatus::Done, .. }), "the call above the message is settled");
    }

    #[test]
    fn a_result_with_no_call_here_is_part_of_the_work_at_hand() {
        let messages = vec![
            // The call is on an older page.
            msg("3", Role::Tool, vec![returned("gone", vec![picture("/api/images/a")], false)], 30),
            msg("4", Role::Tool, vec![returned("silent", vec![], false)], 31),
            msg("5", Role::Assistant, vec![text("There.")], 40),
        ];
        let items = build_transcript(&messages, None, &[], false);
        assert_eq!(pictures(&items), vec![("activity:start", vec![("gone", vec!["/api/images/a"])])]);
        assert!(answer_pictures(&items).is_empty(), "{items:?}");
        // While the agent still works it is the live list.
        let items = build_transcript(&messages[..1], None, &[], true);
        assert!(matches!(&items[..], [Item::Activity { running: true, .. }]), "{items:?}");
    }

    #[test]
    fn an_activity_keeps_its_id_from_the_first_step_to_the_answer() {
        let user = msg("1", Role::User, vec![text("go")], 0);
        let mut thinking = msg("-7", Role::Assistant, vec![MessagePart::Thinking { text: "**Looking**".into() }], 1);
        thinking.partial = true;
        let ids = |messages: &[Message], writing: Option<&Message>| -> Vec<String> {
            build_transcript(messages, writing, &[], true)
                .into_iter()
                .filter_map(|item| if let Item::Activity { id, .. } = item { Some(id) } else { None })
                .collect()
        };
        let mut messages = vec![user];
        assert_eq!(ids(&messages, Some(&thinking)), ["activity:after:1"]);
        messages.push(msg("2", Role::Assistant, vec![call("c1", "shell", Value::Null)], 2));
        assert_eq!(ids(&messages, None), ["activity:after:1"]);
        messages.push(msg("3", Role::Tool, vec![result("c1", false)], 3));
        assert_eq!(ids(&messages, None), ["activity:after:1"]);
        // What Pim says to the agent unseen, and a steer not yet read, do not part the work.
        messages.push(msg("4", Role::User, vec![text("[Reply required] Say something")], 4));
        let mut steer = msg("5", Role::User, vec![text("hurry")], 5);
        steer.steer_queued = true;
        messages.push(steer);
        messages.push(msg("6", Role::Assistant, vec![call("c2", "shell", Value::Null)], 6));
        assert_eq!(ids(&messages, None), ["activity:after:1"]);
        let mut answer = msg("-7", Role::Assistant, vec![text("Do")], 7);
        answer.partial = true;
        assert_eq!(ids(&messages, Some(&answer)), ["activity:after:1"]);
        messages.push(msg("8", Role::Assistant, vec![text("Done.")], 8));
        assert_eq!(ids(&messages, None), ["activity:after:1"]);
        // The next question's work is a group of its own.
        messages.push(msg("9", Role::User, vec![text("again")], 9));
        messages.push(msg("10", Role::Assistant, vec![call("c3", "shell", Value::Null)], 10));
        assert_eq!(ids(&messages, None), ["activity:after:1", "activity:after:9"]);
    }

    /// Each Code Mode call's id, script, result and status.
    fn runs(items: &[Item]) -> Vec<(&str, &str, Option<Vec<&str>>, StepStatus)> {
        items
            .iter()
            .filter_map(|item| match item {
                Item::Activity { steps, .. } => Some(steps),
                _ => None,
            })
            .flatten()
            .filter_map(|step| match step {
                Step::Tool { id, status, code: Some(code), .. } => {
                    Some((id.as_str(), code.script.as_str(), code.output.as_ref().map(|o| o.iter().map(String::as_str).collect()), *status))
                }
                _ => None,
            })
            .collect()
    }

    #[test]
    fn each_code_mode_call_keeps_its_own_script_and_result() {
        let script = "const files = await tools.list();\n\n  return files.length;";
        let calls = vec![
            call("a", "codemode", serde_json::json!({ "code": script })),
            call("b", "codemode", serde_json::json!({ "code": "throw new Error('no')" })),
            call("c", "shell", serde_json::json!({ "command": "ls" })),
        ];
        let mut messages = vec![msg("1", Role::User, vec![text("go")], 0), msg("2", Role::Assistant, calls, 1)];
        let pending = build_transcript(&messages, None, &[], true);
        assert_eq!(runs(&pending), [("a", script, None, StepStatus::Running), ("b", "throw new Error('no')", None, StepStatus::Running)]);

        // Results come in another order than the calls; details Pim keeps beside them are not part of the text.
        let answer = |id: &str, content: Vec<Value>, error: bool| {
            let part = MessagePart::ToolResult {
                id: id.into(),
                name: "codemode".into(),
                content,
                error,
                details: Some(serde_json::json!({ "fullOutputPath": "/tmp/x" })),
            };
            msg(id, Role::Tool, vec![part], 2)
        };
        let part = |t: &str| serde_json::json!({ "type": "text", "text": t });
        messages.push(answer("b", vec![part("Script failed\n"), part("Error: no\n  at line 1")], true));
        messages.push(answer("a", vec![part("**3**\n<b>not markup</b>"), inline("AAAA")], false));
        let settled = build_transcript(&messages, None, &[], true);
        assert_eq!(
            runs(&settled),
            [
                ("a", script, Some(vec!["**3**\n<b>not markup</b>"]), StepStatus::Done),
                ("b", "throw new Error('no')", Some(vec!["Script failed\n", "Error: no\n  at line 1"]), StepStatus::Failed),
            ]
        );
    }

    #[test]
    fn latest_canvas_open_finds_non_failed_call_in_last_assistant_turn() {
        let messages = vec![
            msg("1", Role::User, vec![text("open demo")], 10),
            msg("2", Role::Assistant, vec![call("c1", "canvas_open_file", serde_json::json!({ "path": "/workspace/demos/openui-demo.openui" }))], 20),
            msg("3", Role::Tool, vec![result("c1", false)], 25),
            msg("4", Role::Assistant, vec![text("Opened it.")], 30),
        ];
        assert_eq!(latest_canvas_open_in_messages(&messages), Some(("2".into(), "/workspace/demos/openui-demo.openui".into())));

        // A failed canvas_open_file call is ignored.
        let failed = vec![
            msg("1", Role::User, vec![text("open bad")], 10),
            msg("2", Role::Assistant, vec![call("c1", "canvas_open_file", serde_json::json!({ "path": "/workspace/missing.openui" }))], 20),
            msg("3", Role::Tool, vec![result("c1", true)], 25),
        ];
        assert_eq!(latest_canvas_open_in_messages(&failed), None);
    }
}
