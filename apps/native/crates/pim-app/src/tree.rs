#![allow(dead_code)]
//! Conversations modeled as a tree of turns (`ConversationTree`) supporting linear server histories, single-focus
//! inline forking (repivot/reply/retry branches with sibling navigation), first-class Compaction nodes, and the
//! interactive Session Minimap tree projection.

use std::collections::{BTreeMap, HashMap, HashSet};

use pim_client::transcript::{Block, ImageSource, Item, Step, build_transcript, split_blocks, truncate};
use pim_client::view::ChatView;

#[derive(Debug, Clone, PartialEq)]
pub struct ActivitySummary {
    pub id: String,
    pub steps: Vec<Step>,
    pub running: bool,
    pub seconds: Option<i64>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum NodeKind {
    User {
        text: String,
        images: usize,
        sources: Vec<ImageSource>,
    },
    Assistant {
        text: String,
        blocks: Vec<Block>,
        error: Option<String>,
        streaming: bool,
        cost_usd: Option<f64>,
        activity: Option<ActivitySummary>,
    },
    /// First-class compaction node anchored to a turn; users can branch off compacted or uncompacted paths.
    Compaction {
        summary: String,
        compacted_turns: usize,
        server_synced: bool,
    },
    System {
        /// The notice's one-line title.
        text: String,
        /// The whole notice, when it says more than the title does.
        detail: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub struct TreeNode {
    pub id: String,
    pub parent_id: Option<String>,
    pub children: Vec<String>,
    pub kind: NodeKind,
    pub timestamp: i64,
    pub turn_index: usize,
}

/// One row of the interactive Session Minimap popover.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MinimapRow {
    pub id: String,
    pub depth: usize,
    pub label: String,
    pub role: MinimapRole,
    pub active: bool,
    pub focused: bool,
    pub sibling_index: usize,
    pub sibling_count: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MinimapRole {
    User,
    Assistant,
    Compaction,
    System,
}

/// Tree of turns for one conversation. Linear server histories load as a single branch; replying to an earlier turn,
/// retrying a turn, or compacting a turn creates branches while keeping only one active path centered in focus.
#[derive(Debug, Clone, Default)]
pub struct ConversationTree {
    pub chat_id: String,
    pub nodes: BTreeMap<String, TreeNode>,
    pub roots: Vec<String>,
    /// For each parent (`None` = root level), which child ID is currently centered in active focus.
    pub active_child: HashMap<Option<String>, String>,
    /// The node most recently jumped to from the Session Minimap.
    pub focused_node: Option<String>,
    /// Active trailing work not yet followed by an assistant reply.
    pub trailing_activity: Option<ActivitySummary>,
    /// The node of the answer being written, whose id the committed one does not keep.
    writing: Option<String>,
    /// Monotonic local ID counter for local fork and compaction nodes.
    local_seq: u64,
}

impl ConversationTree {
    pub fn new(chat_id: impl Into<String>) -> ConversationTree {
        ConversationTree { chat_id: chat_id.into(), ..ConversationTree::default() }
    }

    fn next_local_id(&mut self, prefix: &str) -> String {
        self.local_seq += 1;
        format!("{prefix}:{}", self.local_seq)
    }

    /// Synchronizes a linear server `ChatView` into this tree while preserving any local fork branches or compaction
    /// nodes already created in this session.
    pub fn sync_from_chat(&mut self, chat: &ChatView) {
        if self.chat_id != chat.id {
            *self = ConversationTree::new(&chat.id);
        }
        // The answer being written is drawn afresh each time: once committed it has another id, and the next one written
        // has its id again.
        if let Some(id) = self.writing.take()
            && !chat.messages.iter().any(|m| m.id == id)
        {
            self.remove_leaf(&id);
        }
        self.writing = chat.writing.as_ref().map(|m| m.id.clone());
        let items = build_transcript(&chat.messages, chat.writing.as_ref(), &chat.queue, chat.running());
        let listed: HashSet<String> = items
            .iter()
            .filter_map(|item| match item {
                Item::User { id, .. } | Item::Assistant { id, .. } | Item::System { id, .. } => Some(id.clone()),
                Item::Activity { .. } | Item::Queued { .. } => None,
            })
            .collect();
        let mut parent: Option<String> = None;
        let mut pending_activity: Option<ActivitySummary> = None;
        let mut turn: usize = 0;

        for item in items {
            match item {
                Item::Activity { id, steps, running, seconds } => {
                    pending_activity = Some(ActivitySummary { id, steps, running, seconds });
                }
                Item::Queued { .. } => {}
                Item::User { id, text, images, sources, timestamp } => {
                    pending_activity = None;
                    turn += 1;
                    self.upsert_server_node(id.clone(), parent.clone(), NodeKind::User { text, images, sources }, timestamp, turn);
                    self.replace_gone(parent.as_deref(), &id, &listed);
                    parent = Some(id);
                }
                Item::Assistant { id, text, blocks, error, streaming, timestamp, cost_usd } => {
                    let activity = pending_activity.take();
                    self.upsert_server_node(
                        id.clone(),
                        parent.clone(),
                        NodeKind::Assistant { text, blocks, error, streaming, cost_usd, activity },
                        timestamp,
                        turn.max(1),
                    );
                    self.replace_gone(parent.as_deref(), &id, &listed);
                    parent = Some(id);
                }
                Item::System { id, text, detail, compaction } => {
                    pending_activity = None;
                    let kind = if compaction {
                        NodeKind::Compaction { summary: text, compacted_turns: turn, server_synced: true }
                    } else {
                        NodeKind::System { text, detail }
                    };
                    self.upsert_server_node(id.clone(), parent.clone(), kind, 0, turn);
                    self.replace_gone(parent.as_deref(), &id, &listed);
                    parent = Some(id);
                }
            }
        }
        self.trailing_activity = pending_activity;
    }

    /// Shows `id` under `parent` when what is shown there is no longer in the chat. An answer taken back to be tried
    /// again is still in the tree; what comes in its place must not stay hidden behind it.
    fn replace_gone(&mut self, parent: Option<&str>, id: &str, listed: &HashSet<String>) {
        // At the root, only for a node that starts the tree: a view's first message may have others before it.
        if parent.is_none() && self.nodes.get(id).is_none_or(|n| n.parent_id.is_some()) {
            return;
        }
        let parent = parent.map(str::to_string);
        // Forks and compaction marks made here are not the server's to list.
        let local = |id: &str| id.starts_with("fork-") || id.starts_with("compact:");
        if self.active_child.get(&parent).is_some_and(|shown| !listed.contains(shown) && !local(shown)) {
            self.active_child.insert(parent, id.to_string());
        }
    }

    fn upsert_server_node(&mut self, id: String, parent_id: Option<String>, kind: NodeKind, timestamp: i64, turn_index: usize) {
        if let Some(parent) = &parent_id {
            self.adopt(parent, &id);
        }
        if let Some(existing) = self.nodes.get_mut(&id) {
            existing.kind = kind;
            existing.timestamp = timestamp;
            existing.turn_index = turn_index;
            return;
        }
        self.insert_node(id, parent_id, kind, timestamp, turn_index, false);
    }

    /// Puts `id`, until now the first message loaded, after `parent`, which an older page brought.
    fn adopt(&mut self, parent: &str, id: &str) {
        match self.nodes.get_mut(id) {
            Some(node) if node.parent_id.is_none() => node.parent_id = Some(parent.to_string()),
            _ => return,
        }
        self.roots.retain(|r| r != id);
        if let Some(p) = self.nodes.get_mut(parent) {
            p.children.push(id.to_string());
        }
        self.active_child.entry(Some(parent.to_string())).or_insert_with(|| id.to_string());
        // The path on screen started here: it now starts at the oldest message before it.
        if self.active_child.get(&None).is_some_and(|shown| shown == id) {
            let mut top = parent;
            while let Some(above) = self.nodes.get(top).and_then(|n| n.parent_id.as_deref()) {
                top = above;
            }
            let top = top.to_string();
            self.active_child.insert(None, top);
        }
    }

    /// Takes a node with nothing under it out of the tree, leaving its parent to show another child.
    fn remove_leaf(&mut self, id: &str) {
        if self.nodes.get(id).is_none_or(|n| !n.children.is_empty()) {
            return;
        }
        let Some(node) = self.nodes.remove(id) else { return };
        match node.parent_id.as_ref().and_then(|p| self.nodes.get_mut(p)) {
            Some(parent) => parent.children.retain(|c| c != id),
            None => self.roots.retain(|r| r != id),
        }
        if self.active_child.get(&node.parent_id).is_some_and(|c| c == id) {
            self.active_child.remove(&node.parent_id);
        }
    }

    fn insert_node(&mut self, id: String, parent_id: Option<String>, kind: NodeKind, timestamp: i64, turn_index: usize, activate: bool) {
        let node = TreeNode { id: id.clone(), parent_id: parent_id.clone(), children: Vec::new(), kind, timestamp, turn_index };
        self.nodes.insert(id.clone(), node);
        match &parent_id {
            None => {
                if !self.roots.contains(&id) {
                    self.roots.push(id.clone());
                }
            }
            Some(pid) => {
                if let Some(p) = self.nodes.get_mut(pid)
                    && !p.children.contains(&id)
                {
                    p.children.push(id.clone());
                }
            }
        }
        if activate || !self.active_child.contains_key(&parent_id) {
            self.active_child.insert(parent_id, id);
        }
    }

    /// Walks the single active focused path from root to leaf.
    pub fn active_path(&self) -> Vec<&TreeNode> {
        let mut path = Vec::new();
        let mut current = self.active_child.get(&None).cloned().or_else(|| self.roots.first().cloned());
        let mut guard = 0;
        while let Some(id) = current {
            guard += 1;
            if guard > self.nodes.len() + 1 {
                break;
            }
            let Some(node) = self.nodes.get(&id) else { break };
            path.push(node);
            current = self.active_child.get(&Some(id)).cloned().or_else(|| node.children.first().cloned());
        }
        path
    }

    /// Returns `(all_sibling_ids, index_of_node)` for any node in the tree.
    pub fn siblings_of(&self, id: &str) -> (Vec<String>, usize) {
        let Some(node) = self.nodes.get(id) else {
            return (Vec::new(), 0);
        };
        let list: &[String] = match &node.parent_id {
            None => &self.roots,
            Some(pid) => self.nodes.get(pid).map(|p| p.children.as_slice()).unwrap_or(&[]),
        };
        let idx = list.iter().position(|s| s == id).unwrap_or(0);
        (list.to_vec(), idx)
    }

    /// Returns the immediate left and right adjacent sibling IDs for `id`, when they exist.
    pub fn adjacent_siblings(&self, id: &str) -> (Option<String>, Option<String>) {
        let (siblings, idx) = self.siblings_of(id);
        if siblings.len() <= 1 {
            return (None, None);
        }
        let left = idx.checked_sub(1).and_then(|i| siblings.get(i)).cloned();
        let right = siblings.get(idx + 1).cloned();
        (left, right)
    }

    /// Returns one adjacent dimmed sibling to peek at the side margin (`(sibling_id, on_right)`).
    /// Prefers the next sibling on the right; if at the last sibling, peeks the previous sibling on the left.
    #[cfg(test)]
    pub fn peeking_sibling(&self, id: &str) -> Option<(String, bool)> {
        let (left, right) = self.adjacent_siblings(id);
        if let Some(r) = right { Some((r, true)) } else { left.map(|l| (l, false)) }
    }

    /// Switches the active branch so `id` (and all of its ancestors) is centered in focus.
    pub fn select_node(&mut self, id: &str) -> bool {
        if !self.nodes.contains_key(id) {
            return false;
        }
        let mut cursor = Some(id.to_string());
        let mut guard = 0;
        while let Some(child_id) = cursor {
            guard += 1;
            if guard > self.nodes.len() + 1 {
                break;
            }
            let parent_id = self.nodes.get(&child_id).and_then(|n| n.parent_id.clone());
            self.active_child.insert(parent_id.clone(), child_id);
            cursor = parent_id;
        }
        self.focused_node = Some(id.to_string());
        true
    }

    /// Switches to the previous (`-1`) or next (`+1`) sibling of `id` and brings it into center focus.
    pub fn switch_sibling(&mut self, id: &str, delta: isize) -> Option<String> {
        let (siblings, idx) = self.siblings_of(id);
        if siblings.len() <= 1 {
            return None;
        }
        let next = (idx as isize + delta).rem_euclid(siblings.len() as isize) as usize;
        let target = siblings[next].clone();
        self.select_node(&target);
        Some(target)
    }

    /// Switches the deepest active branch point (used for Left/Right keyboard fork switching).
    pub fn switch_active_fork(&mut self, delta: isize) -> Option<String> {
        let branch_node_id = self.active_path().into_iter().rev().find(|node| self.siblings_of(&node.id).0.len() > 1).map(|node| node.id.clone())?;
        self.switch_sibling(&branch_node_id, delta)
    }

    /// Creates a new user reply branch anchored to `parent_id` (creating a fork if `parent_id` already has children)
    /// and brings the new branch into center focus.
    pub fn add_reply_fork(&mut self, parent_id: Option<&str>, text: String, timestamp: i64) -> String {
        let id = self.next_local_id("fork-user");
        let turn_index = parent_id.and_then(|p| self.nodes.get(p)).map(|n| n.turn_index + 1).unwrap_or(1);
        self.insert_node(id.clone(), parent_id.map(str::to_string), NodeKind::User { text, images: 0, sources: Vec::new() }, timestamp, turn_index, true);
        self.focused_node = Some(id.clone());
        id
    }

    /// Creates an assistant sibling fork (e.g., from Retry or simulated/branched reply) and brings it into center focus.
    pub fn add_assistant_fork(&mut self, parent_id: Option<&str>, text: String, cost_usd: Option<f64>, streaming: bool, timestamp: i64) -> String {
        let id = self.next_local_id("fork-asst");
        let turn_index = parent_id.and_then(|p| self.nodes.get(p)).map(|n| n.turn_index).unwrap_or(1);
        let blocks = split_blocks(&text);
        self.insert_node(
            id.clone(),
            parent_id.map(str::to_string),
            NodeKind::Assistant { text, blocks, error: None, streaming, cost_usd, activity: None },
            timestamp,
            turn_index,
            true,
        );
        self.focused_node = Some(id.clone());
        id
    }

    /// Anchors a first-class Compaction node beneath `anchor_id` so the Session Minimap displays both the compacted
    /// branch and any uncompacted sibling branch, letting the user branch off either one.
    pub fn add_compaction(&mut self, anchor_id: &str, summary: String, server_synced: bool, timestamp: i64) -> Option<String> {
        let anchor = self.nodes.get(anchor_id)?;
        let compacted_turns = anchor.turn_index.max(1);
        let id = self.next_local_id("compact");
        self.insert_node(
            id.clone(),
            Some(anchor_id.to_string()),
            NodeKind::Compaction { summary, compacted_turns, server_synced },
            timestamp,
            compacted_turns,
            true,
        );
        self.focused_node = Some(id.clone());
        Some(id)
    }

    /// Active leaf node ID and turn index (used by `R` / `Cmd+Return` to continue the conversation without forking).
    pub fn active_leaf_target(&self) -> Option<(String, usize)> {
        self.active_path().last().map(|n| (n.id.clone(), n.turn_index.max(1)))
    }

    /// Latest assistant node ID on the active path (for Context popover compaction).
    pub fn latest_assistant_id(&self) -> Option<(String, usize)> {
        self.active_path().into_iter().rev().find_map(|n| match n.kind {
            NodeKind::Assistant { .. } | NodeKind::Compaction { .. } => Some((n.id.clone(), n.turn_index)),
            _ => None,
        })
    }

    /// Whether replying to `target_id` creates a fork rather than appending to the active leaf.
    pub fn is_fork_target(&self, target_id: &str) -> bool {
        self.nodes.get(target_id).is_some_and(|n| !n.children.is_empty())
    }

    /// Sum of reported per-message costs along the active path.
    pub fn active_cost_usd(&self) -> f64 {
        self.active_path()
            .into_iter()
            .filter_map(|n| match &n.kind {
                NodeKind::Assistant { cost_usd, .. } => *cost_usd,
                _ => None,
            })
            .sum()
    }

    /// Returns whether the tree contains any fork points or compaction nodes.
    pub fn branch_count(&self) -> usize {
        let root_forks = usize::from(self.roots.len() > 1);
        let node_forks = self.nodes.values().filter(|n| n.children.len() > 1).count();
        root_forks + node_forks
    }

    /// Full tree traversal for the interactive Session Minimap popover.
    pub fn minimap_rows(&self) -> Vec<MinimapRow> {
        let active_ids: std::collections::HashSet<String> = self.active_path().into_iter().map(|n| n.id.clone()).collect();
        let mut out = Vec::new();
        for (i, root_id) in self.roots.iter().enumerate() {
            self.visit_minimap(root_id, 0, i, self.roots.len(), &active_ids, &mut out);
        }
        out
    }

    fn visit_minimap(
        &self,
        id: &str,
        depth: usize,
        sibling_index: usize,
        sibling_count: usize,
        active_ids: &std::collections::HashSet<String>,
        out: &mut Vec<MinimapRow>,
    ) {
        let Some(node) = self.nodes.get(id) else { return };
        let (role, label) = match &node.kind {
            NodeKind::User { text, .. } => (MinimapRole::User, format!("You: {}", truncate(first_line(text), 42))),
            NodeKind::Assistant { text, error, .. } => {
                let snippet = if text.trim().is_empty() { error.as_deref().unwrap_or("Response") } else { first_line(text) };
                (MinimapRole::Assistant, truncate(snippet, 44))
            }
            NodeKind::Compaction { summary, compacted_turns, .. } => {
                let s = first_line(summary);
                let label = if s.is_empty() { format!("Compacted ({compacted_turns} turns)") } else { format!("Compacted · {}", truncate(s, 34)) };
                (MinimapRole::Compaction, label)
            }
            NodeKind::System { text, .. } => (MinimapRole::System, truncate(first_line(text), 42)),
        };
        out.push(MinimapRow {
            id: node.id.clone(),
            depth,
            label,
            role,
            active: active_ids.contains(&node.id),
            focused: self.focused_node.as_deref() == Some(node.id.as_str()),
            sibling_index,
            sibling_count,
        });
        let child_depth = if node.children.len() > 1 { depth + 1 } else { depth };
        for (i, child_id) in node.children.iter().enumerate() {
            self.visit_minimap(child_id, child_depth, i, node.children.len(), active_ids, out);
        }
    }
}

fn first_line(text: &str) -> &str {
    text.lines().find(|l| !l.trim().is_empty()).unwrap_or("").trim()
}

/// Formats a per-message or session dollar cost cleanly (`$0.03`, `<$0.01`, `$1.25`).
pub fn format_cost(usd: f64) -> String {
    if usd <= 0.0 || !usd.is_finite() {
        return "$0.00".into();
    }
    if usd < 0.005 {
        return "<$0.01".into();
    }
    format!("${usd:.2}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use pim_client::model::ChatPage;
    use serde_json::json;

    fn linear_chat() -> ChatView {
        let page: ChatPage = serde_json::from_value(json!({
            "messages": [
                { "id": "m1", "role": "user", "parts": [{ "type": "text", "text": "Plan Lisbon" }], "timestamp": 100 },
                { "id": "m2", "role": "assistant", "parts": [{ "type": "text", "text": "Day 1: Alfama" }], "timestamp": 200, "cost": 0.03 },
                { "id": "m3", "role": "user", "parts": [{ "type": "text", "text": "Add Sintra" }], "timestamp": 300 },
                { "id": "m4", "role": "assistant", "parts": [{ "type": "text", "text": "Day 2: Sintra palace" }], "timestamp": 400, "usage": { "cost": 0.05 } }
            ],
            "queue": [],
            "liveCursor": "c:1:4"
        }))
        .unwrap();
        ChatView::from_page("c1", &page, false)
    }

    #[test]
    fn linear_history_loads_as_single_branch_and_tracks_cost() {
        let mut tree = ConversationTree::new("c1");
        tree.sync_from_chat(&linear_chat());
        let ids: Vec<&str> = tree.active_path().iter().map(|n| n.id.as_str()).collect();
        assert_eq!(ids, vec!["m1", "m2", "m3", "m4"]);
        assert_eq!(tree.branch_count(), 0);
        assert!((tree.active_cost_usd() - 0.08).abs() < 1e-6);
        assert_eq!(format_cost(0.03), "$0.03");
        assert_eq!(format_cost(0.001), "<$0.01");
    }

    /// Live: the server streams an answer under a placeholder id, then commits it under its own.
    #[test]
    fn a_committed_answer_takes_the_place_of_its_streaming_placeholder() {
        let user = json!({ "id": "1", "role": "user", "parts": [{ "type": "text", "text": "Go" }], "timestamp": 1 });
        let partial = json!({ "id": "-7", "role": "assistant", "parts": [{ "type": "text", "text": "Do" }], "timestamp": 2, "partial": true });
        let answer = json!({ "id": "3", "role": "assistant", "parts": [{ "type": "text", "text": "Done." }], "timestamp": 3 });
        let view = |messages: serde_json::Value, running: bool| {
            let page: ChatPage = serde_json::from_value(json!({ "messages": messages, "liveCursor": "c:1:1" })).unwrap();
            ChatView::from_page("c1", &page, running)
        };
        let ids = |tree: &ConversationTree| tree.active_path().iter().map(|n| n.id.clone()).collect::<Vec<_>>();
        let mut tree = ConversationTree::new("c1");
        tree.sync_from_chat(&view(json!([user, partial]), true));
        assert_eq!(ids(&tree), ["1", "-7"]);
        tree.sync_from_chat(&view(json!([user, answer]), false));
        assert_eq!(ids(&tree), ["1", "3"]);
        assert_eq!(tree.nodes.len(), 2);
    }

    #[test]
    fn replying_to_earlier_turn_creates_single_focus_fork_and_switches_siblings() {
        let mut tree = ConversationTree::new("c1");
        tree.sync_from_chat(&linear_chat());
        assert!(tree.is_fork_target("m2"));
        assert!(!tree.is_fork_target("m4"));

        // Reply to m2 creates a sibling fork alongside m3 and brings the new branch into center focus.
        let fork_user = tree.add_reply_fork(Some("m2"), "What about Porto instead?".into(), 500);
        let fork_asst = tree.add_assistant_fork(Some(&fork_user), "Day 2: Ribeira in Porto".into(), Some(0.02), false, 600);
        assert_eq!(tree.branch_count(), 1);
        let ids: Vec<&str> = tree.active_path().iter().map(|n| n.id.as_str()).collect();
        assert_eq!(ids, vec!["m1", "m2", fork_user.as_str(), fork_asst.as_str()]);

        // The dimmed peeking sibling for fork_user is m3 on the left.
        let peek = tree.peeking_sibling(&fork_user).unwrap();
        assert_eq!(peek, ("m3".into(), false));

        // Switching sibling via switch_sibling or select_node centers m3 -> m4 again.
        let switched = tree.switch_sibling(&fork_user, -1).unwrap();
        assert_eq!(switched, "m3");
        let ids: Vec<&str> = tree.active_path().iter().map(|n| n.id.as_str()).collect();
        assert_eq!(ids, vec!["m1", "m2", "m3", "m4"]);
        assert_eq!(tree.peeking_sibling("m3"), Some((fork_user.clone(), true)));

        // Minimap contains both branches so the user can jump directly to fork_asst.
        let rows = tree.minimap_rows();
        assert!(rows.iter().any(|r| r.id == "m4" && r.active));
        assert!(rows.iter().any(|r| r.id == fork_asst && !r.active));
        assert!(tree.select_node(&fork_asst));
        let ids: Vec<&str> = tree.active_path().iter().map(|n| n.id.as_str()).collect();
        assert_eq!(ids, vec!["m1", "m2", fork_user.as_str(), fork_asst.as_str()]);
    }

    #[test]
    fn older_messages_join_the_path_on_screen_and_the_chosen_fork_stays() {
        let view = |ids: std::ops::Range<u32>| {
            let messages: Vec<_> = ids.map(|i| json!({ "id": i.to_string(), "role": if i % 2 == 0 { "assistant" } else { "user" }, "parts": [{ "type": "text", "text": "x" }], "timestamp": i })).collect();
            ChatView::from_page("c1", &serde_json::from_value(json!({ "messages": messages })).unwrap(), false)
        };
        let path = |tree: &ConversationTree| tree.active_path().iter().map(|n| n.id.clone()).collect::<Vec<_>>();
        let mut tree = ConversationTree::new("c1");
        tree.sync_from_chat(&view(5..9));
        let fork = tree.add_reply_fork(Some("6"), "Another way".into(), 10);

        tree.sync_from_chat(&view(3..9));
        assert_eq!(path(&tree), ["3", "4", "5", "6", &fork]);
        assert_eq!(tree.roots, ["3"]);

        // A newer snapshot alone says nothing of what came before its first message.
        tree.sync_from_chat(&view(7..9));
        assert_eq!(path(&tree), ["3", "4", "5", "6", &fork]);

        // One that does not reach back to what is held is shown by itself, until the pages between close the gap.
        let mut tree = ConversationTree::new("c1");
        tree.sync_from_chat(&view(1..5));
        tree.sync_from_chat(&view(9..11));
        assert_eq!(path(&tree), ["9", "10"]);
        tree.sync_from_chat(&view(3..11));
        assert_eq!(path(&tree), (1..11).map(|i| i.to_string()).collect::<Vec<_>>());
        assert_eq!(tree.roots, ["1"]);
    }

    #[test]
    fn compaction_node_is_first_class_branch_in_tree_and_minimap() {
        let mut tree = ConversationTree::new("c1");
        tree.sync_from_chat(&linear_chat());

        // Compacting m2 creates a Compaction child alongside uncompacted m3.
        let cid = tree.add_compaction("m2", "Summary of Lisbon planning".into(), false, 450).unwrap();
        let ids: Vec<&str> = tree.active_path().iter().map(|n| n.id.as_str()).collect();
        assert_eq!(ids, vec!["m1", "m2", cid.as_str()]);

        // User can branch off the compacted node OR switch back to the uncompacted node m3.
        let after_compact = tree.add_reply_fork(Some(&cid), "Continue from compact".into(), 460);
        let rows = tree.minimap_rows();
        assert!(rows.iter().any(|r| r.id == cid && r.role == MinimapRole::Compaction && r.active));
        assert!(rows.iter().any(|r| r.id == "m3" && !r.active));
        assert!(rows.iter().any(|r| r.id == after_compact && r.active));

        // Re-syncing linear server history preserves local compaction & fork branches.
        tree.sync_from_chat(&linear_chat());
        assert!(tree.nodes.contains_key(&cid));
        assert!(tree.nodes.contains_key(&after_compact));
    }
}
