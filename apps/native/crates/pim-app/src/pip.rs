#![allow(dead_code)]
//! Draggable Picture-in-Picture (PiP) chat popup state shown in the bottom-right corner whenever a full-bleed
//! OpenUI / Markdown / Canvas app is open from a chat tab. Supports dragging by the top grabber pill, clamping to
//! window bounds, minimizing/expanding, and quick chat input.

use rune::TextEdit;

pub const PIP_WIDTH: f32 = 340.0;
pub const PIP_HEIGHT: f32 = 416.0;
pub const PIP_MIN_WIDTH: f32 = 248.0;
pub const PIP_MIN_HEIGHT: f32 = 46.0;
pub const PIP_MARGIN: f32 = 16.0;
/// Top inset below the tab bar + icon toolbar so the PiP never overlaps top chrome.
pub const PIP_TOP_INSET: f32 = 86.0;

pub struct PipState {
    pub x: f32,
    pub y: f32,
    /// False until the user drags or explicitly positions the PiP, so it anchors cleanly to bottom-right.
    pub positioned: bool,
    pub minimized: bool,
    /// Anchor `(x, y)` recorded on pointer down for smooth delta-based dragging.
    pub drag_origin: Option<(f32, f32)>,
    /// Quick compact input field inside the PiP popup.
    pub input: TextEdit,
}

impl Default for PipState {
    fn default() -> Self {
        Self::new()
    }
}

impl PipState {
    pub fn new() -> PipState {
        let mut input = TextEdit::new("");
        input.set_single_line(true);
        PipState { x: 0.0, y: 0.0, positioned: false, minimized: false, drag_origin: None, input }
    }

    pub fn size(&self) -> (f32, f32) {
        if self.minimized { (PIP_MIN_WIDTH, PIP_MIN_HEIGHT) } else { (PIP_WIDTH, PIP_HEIGHT) }
    }

    /// Clamps `(x, y)` for a PiP of `size` inside `viewport`, keeping it strictly within window margins and below chrome.
    pub fn clamp(x: f32, y: f32, size: (f32, f32), viewport: (f32, f32)) -> (f32, f32) {
        let (w, h) = size;
        let (vw, vh) = viewport;
        let max_x = (vw - w - PIP_MARGIN).max(PIP_MARGIN);
        let max_y = (vh - h - PIP_MARGIN).max(PIP_TOP_INSET);
        (x.clamp(PIP_MARGIN, max_x), y.clamp(PIP_TOP_INSET, max_y))
    }

    /// Default bottom-right position inside `viewport`.
    pub fn default_pos(size: (f32, f32), viewport: (f32, f32)) -> (f32, f32) {
        Self::clamp(viewport.0 - size.0 - PIP_MARGIN, viewport.1 - size.1 - PIP_MARGIN, size, viewport)
    }

    /// Position to render at for the current frame, always clamped to `viewport`.
    pub fn resolved_pos(&self, viewport: (f32, f32)) -> (f32, f32) {
        let size = self.size();
        if !self.positioned {
            return Self::default_pos(size, viewport);
        }
        Self::clamp(self.x, self.y, size, viewport)
    }

    pub fn begin_drag(&mut self, viewport: (f32, f32)) {
        let pos = self.resolved_pos(viewport);
        self.x = pos.0;
        self.y = pos.1;
        self.positioned = true;
        self.drag_origin = Some(pos);
    }

    pub fn drag_by(&mut self, dx: f32, dy: f32, viewport: (f32, f32)) {
        let origin = self.drag_origin.unwrap_or_else(|| {
            let pos = self.resolved_pos(viewport);
            self.drag_origin = Some(pos);
            pos
        });
        let clamped = Self::clamp(origin.0 + dx, origin.1 + dy, self.size(), viewport);
        self.x = clamped.0;
        self.y = clamped.1;
        self.positioned = true;
    }

    pub fn end_drag(&mut self, cancelled: bool, viewport: (f32, f32)) {
        if cancelled && let Some((ox, oy)) = self.drag_origin {
            let clamped = Self::clamp(ox, oy, self.size(), viewport);
            self.x = clamped.0;
            self.y = clamped.1;
        }
        self.drag_origin = None;
    }

    /// Toggles between compact minimized pill and expanded chat popup, keeping the bottom-right edge anchored and clamped.
    pub fn toggle_minimized(&mut self, viewport: (f32, f32)) {
        let old_size = self.size();
        let old_pos = self.resolved_pos(viewport);
        self.minimized = !self.minimized;
        let new_size = self.size();
        if self.positioned {
            // Keep bottom-right corner anchored when expanding or minimizing.
            let right = old_pos.0 + old_size.0;
            let bottom = old_pos.1 + old_size.1;
            let clamped = Self::clamp(right - new_size.0, bottom - new_size.1, new_size, viewport);
            self.x = clamped.0;
            self.y = clamped.1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pip_defaults_to_bottom_right_and_clamps_during_drag_and_resize() {
        let mut pip = PipState::new();
        let vp = (1180.0, 760.0);
        let (x, y) = pip.resolved_pos(vp);
        assert_eq!(x, 1180.0 - PIP_WIDTH - PIP_MARGIN);
        assert_eq!(y, 760.0 - PIP_HEIGHT - PIP_MARGIN);

        // Dragging past top-left clamps to PIP_MARGIN and PIP_TOP_INSET.
        pip.begin_drag(vp);
        pip.drag_by(-5000.0, -5000.0, vp);
        assert_eq!(pip.resolved_pos(vp), (PIP_MARGIN, PIP_TOP_INSET));

        // Dragging past bottom-right clamps inside the viewport.
        pip.drag_by(5000.0, 5000.0, vp);
        assert_eq!(pip.resolved_pos(vp), (1180.0 - PIP_WIDTH - PIP_MARGIN, 760.0 - PIP_HEIGHT - PIP_MARGIN));

        // Escaping/cancelling a drag restores the drag origin.
        pip.end_drag(true, vp);
        assert_eq!(pip.resolved_pos(vp), (1180.0 - PIP_WIDTH - PIP_MARGIN, 760.0 - PIP_HEIGHT - PIP_MARGIN));

        // Committing a drag moves the popup and persists across frames.
        pip.begin_drag(vp);
        pip.drag_by(-120.0, -80.0, vp);
        pip.end_drag(false, vp);
        let moved = pip.resolved_pos(vp);
        assert_eq!(moved, (1180.0 - PIP_WIDTH - PIP_MARGIN - 120.0, 760.0 - PIP_HEIGHT - PIP_MARGIN - 80.0));

        // Minimize keeps bottom-right anchored and within bounds; expand restores within bounds.
        pip.toggle_minimized(vp);
        assert!(pip.minimized);
        let min_pos = pip.resolved_pos(vp);
        assert_eq!((min_pos.0 + PIP_MIN_WIDTH).round(), (moved.0 + PIP_WIDTH).round());
        assert_eq!((min_pos.1 + PIP_MIN_HEIGHT).round(), (moved.1 + PIP_HEIGHT).round());

        pip.toggle_minimized(vp);
        assert!(!pip.minimized);
        let exp_pos = pip.resolved_pos(vp);
        assert_eq!(exp_pos.0.round(), moved.0.round());
        assert_eq!(exp_pos.1.round(), moved.1.round());

        // Shrinking the window re-clamps the popup safely inside bounds.
        let small = (640.0, 520.0);
        let clamped = pip.resolved_pos(small);
        assert!(clamped.0 >= PIP_MARGIN && clamped.0 + PIP_WIDTH <= small.0);
        assert!(clamped.1 >= PIP_TOP_INSET && clamped.1 + PIP_HEIGHT <= small.1);
    }
}
