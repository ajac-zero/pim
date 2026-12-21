//! A conversation as the app draws it: messages grouped into turns, assistant text split into Markdown and the
//! blocks Pim draws itself (```ui, ```cards, ```gallery, ```videos, ```mermaid, ```widget), and the agent's work as
//! collapsible steps. Ports the rules of `packages/shared/src/transcript.ts` and `packages/ui-lang/src/fences.ts`.

use std::collections::HashMap;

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
    Thinking { text: String },
    Tool { id: String, name: String, label: String, status: StepStatus },
}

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
    System { id: String, text: String, compaction: bool },
    /// The agent's work before a message: shown as "Worked for 42s" once done, a growing list while it works.
    Activity { id: String, steps: Vec<Step>, running: bool, seconds: Option<i64> },
    Assistant {
        id: String,
        /// The message's text as written, for Copy.
        text: String,
        blocks: Vec<Block>,
        /// Pictures attached directly to the assistant turn or returned by preceding tool calls
        /// (excluding URLs already embedded in the message's Markdown or gallery/cards blocks).
        sources: Vec<ImageSource>,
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
const FILE_CHANGES: &str = "[Files you changed since your last turn]";

/// What a user-role message is: the person's own words, something Pim told the agent, or the harness's own prompt.
enum UserText {
    Person(String),
    Notice(String),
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
            let body = rest[label.len()..].trim_start_matches(']').trim();
            let first = body.lines().next().unwrap_or("");
            return UserText::Notice(if first.is_empty() { label.to_string() } else { format!("{label}: {first}") });
        }
        // A computer app sent it in the person's name: its label is shown in its place, and the rest as the message.
        if let Some(app) = label.strip_prefix("Via app: ") {
            let body = rest[label.len()..].trim_start_matches(']').trim();
            return UserText::Person(if body.is_empty() { format!("Via {app}") } else { body.to_string() });
        }
    }
    UserText::Person(text.to_string())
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
                steps.push(Step::Tool { id: id.clone(), name: name.clone(), label: tool_label(name, arguments), status: StepStatus::Running });
            }
            _ => {}
        }
    }
}

fn settle(steps: &mut [Step], result_id: &str, failed: bool) {
    for step in steps.iter_mut() {
        if let Step::Tool { id, status, .. } = step
            && id == result_id
        {
            *status = if failed { StepStatus::Failed } else { StepStatus::Done };
        }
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

/// Collects image URLs already referenced in an assistant message's blocks (Markdown images, cards, gallery).
fn embedded_image_urls(blocks: &[Block]) -> std::collections::HashSet<String> {
    let mut urls = std::collections::HashSet::new();
    for block in blocks {
        match block {
            Block::Markdown(src) => {
                for url in markdown_image_urls(src) {
                    urls.insert(url);
                }
            }
            Block::Image(ImageSource::Url(url)) => {
                let trimmed = url.trim();
                if !trimmed.is_empty() {
                    urls.insert(trimmed.to_string());
                }
            }
            Block::Fence { kind: FenceKind::Gallery | FenceKind::Cards, source, .. } => {
                if let Some(items) = reply_items(source) {
                    for item in items {
                        if let Some(img) = item.image {
                            urls.insert(img.trim().to_string());
                        }
                    }
                }
            }
            _ => {}
        }
    }
    urls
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
    let mut pending_tool_images: Vec<ImageSource> = Vec::new();
    let mut first_at: Option<i64> = None;
    let mut last_at: i64 = 0;

    fn flush(items: &mut Vec<Item>, steps: &mut Vec<Step>, first_at: &mut Option<i64>, last_at: i64, running: bool, id: &str) {
        if !steps.is_empty() {
            let seconds = first_at.map(|f| ((last_at - f) / 1000).max(0));
            items.push(Item::Activity { id: format!("activity:{id}"), steps: std::mem::take(steps), running, seconds });
        }
        *first_at = None;
    }

    for message in messages.iter().chain(writing) {
        let streaming = message.partial;
        match message.role {
            Role::User => {
                flush(&mut items, &mut steps, &mut first_at, last_at, false, &message.id);
                pending_tool_images.clear();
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
                if message.steer_queued {
                    continue;
                }
                match classify_user_text(&text) {
                    UserText::Person(text) => items.push(Item::User { id: message.id.clone(), text, images, sources, timestamp: message.timestamp }),
                    UserText::Notice(text) => items.push(Item::System { id: message.id.clone(), text, compaction: false }),
                    UserText::Hidden => {}
                }
            }
            Role::Notice => {
                flush(&mut items, &mut steps, &mut first_at, last_at, false, &message.id);
                pending_tool_images.clear();
                let raw = message.text();
                let text = if message.compaction {
                    let cleaned = extract_compaction_summary(&raw);
                    if cleaned.is_empty() { "Earlier messages were summarized.".to_string() } else { cleaned }
                } else {
                    raw
                };
                if !text.trim().is_empty() {
                    items.push(Item::System { id: message.id.clone(), text, compaction: message.compaction });
                }
            }
            Role::Tool => {
                for part in &message.parts {
                    if let MessagePart::ToolResult { id, content, error, .. } = part {
                        settle(&mut steps, id, *error);
                        if !*error {
                            pending_tool_images.extend(tool_result_images(content));
                        }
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
                    flush(&mut items, &mut steps, &mut first_at, last_at, false, &message.id);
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
                    let embedded = embedded_image_urls(&blocks);
                    let has_embedded_images = !embedded.is_empty() || has_direct_images;
                    let mut seen_urls = embedded;
                    let mut sources = Vec::new();
                    for source in std::mem::take(&mut pending_tool_images) {
                        match &source {
                            ImageSource::Url(url) => {
                                if seen_urls.insert(url.trim().to_string()) {
                                    sources.push(source);
                                }
                            }
                            // Only append raw inline base64 tool captures when the assistant did not
                            // already embed images in its reply (otherwise tool inspections pile up at the end).
                            ImageSource::Inline { .. } if !has_embedded_images => sources.push(source),
                            ImageSource::Inline { .. } => {}
                        }
                    }
                    items.push(Item::Assistant {
                        id: message.id.clone(),
                        text: text.clone(),
                        blocks,
                        sources,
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
    let tail = messages.last().map(|m| m.id.clone()).unwrap_or_default();
    flush(&mut items, &mut steps, &mut first_at, last_at, running, &format!("tail:{tail}"));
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
                Step::Tool { id: "c1".into(), name: "shell".into(), label: "$ ls -la".into(), status: StepStatus::Done },
                Step::Tool { id: "c2".into(), name: "web_search".into(), label: "web search rune ui".into(), status: StepStatus::Failed },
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
        let Item::Assistant { blocks, sources, .. } = &items[1] else { panic!("{items:?}") };
        assert_eq!(
            blocks,
            &vec![
                Block::Markdown("Before:".into()),
                Block::Image(ImageSource::Url("/workspace/a.png".into())),
                Block::Markdown("After:".into()),
                Block::Image(ImageSource::Url("/workspace/b.png".into())),
            ]
        );
        assert!(sources.is_empty());
    }

    #[test]
    fn inline_tool_images_not_appended_when_assistant_embeds_markdown_images() {
        let messages = vec![
            msg("1", Role::User, vec![text("inspect")], 10),
            msg("2", Role::Assistant, vec![call("c1", "codemode", serde_json::json!({}))], 20),
            msg(
                "3",
                Role::Tool,
                vec![MessagePart::ToolResult {
                    id: "c1".into(),
                    name: "codemode".into(),
                    content: vec![serde_json::json!({ "type": "image", "mimeType": "image/png", "data": "AAAA" })],
                    error: false,
                    details: None,
                }],
                30,
            ),
            msg("4", Role::Assistant, vec![text("Here it is:\n\n![Shot](/workspace/shot.png)\n\nAll done.")], 40),
        ];
        let items = build_transcript(&messages, None, &[], false);
        let Item::Assistant { sources, .. } = &items[2] else { panic!("{items:?}") };
        assert!(sources.is_empty());
    }

    #[test]
    fn tool_result_images_attach_to_assistant_turn_without_duplicating_markdown_images() {
        let messages = vec![
            msg("1", Role::User, vec![text("capture")], 10),
            msg("2", Role::Assistant, vec![call("c1", "screenshot", serde_json::json!({}))], 20),
            msg(
                "3",
                Role::Tool,
                vec![MessagePart::ToolResult {
                    id: "c1".into(),
                    name: "screenshot".into(),
                    content: vec![
                        serde_json::json!({ "type": "image", "url": "/workspace/.pim/captures/one.png" }),
                        serde_json::json!({ "type": "image", "url": "/workspace/.pim/captures/two.png" }),
                    ],
                    error: false,
                    details: None,
                }],
                30,
            ),
            msg("4", Role::Assistant, vec![text("Done!\n\n![One](/workspace/.pim/captures/one.png)")], 40),
        ];
        let items = build_transcript(&messages, None, &[], false);
        let Item::Assistant { sources, .. } = &items[2] else { panic!("{items:?}") };
        assert_eq!(sources, &vec![ImageSource::Url("/workspace/.pim/captures/two.png".into())]);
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
