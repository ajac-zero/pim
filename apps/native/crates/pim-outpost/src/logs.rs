//! A bounded, redacted log the app shows live. Nothing here is written to disk and nothing grows without limit.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use crate::control::now_ms;
use crate::redact::redact_secrets;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LogLine {
    pub seq: u64,
    pub at_ms: u64,
    pub text: String,
}

struct Inner {
    lines: VecDeque<LogLine>,
    next: u64,
    capacity: usize,
    hook: Option<Arc<dyn Fn() + Send + Sync>>,
}

#[derive(Clone)]
pub struct Log(Arc<Mutex<Inner>>);

const MAX_LINE: usize = 400;

impl Log {
    pub fn new(capacity: usize) -> Log {
        Log(Arc::new(Mutex::new(Inner { lines: VecDeque::new(), next: 1, capacity: capacity.max(1), hook: None })))
    }

    /// `hook` runs after each line is added, so a screen can redraw.
    pub fn on_line(&self, hook: impl Fn() + Send + Sync + 'static) {
        self.0.lock().unwrap().hook = Some(Arc::new(hook));
    }

    pub fn push(&self, text: impl AsRef<str>) {
        let text: String = redact_secrets(text.as_ref()).lines().next().unwrap_or("").chars().take(MAX_LINE).collect();
        let hook = {
            let mut inner = self.0.lock().unwrap();
            let line = LogLine { seq: inner.next, at_ms: now_ms(), text };
            inner.next += 1;
            if inner.lines.len() == inner.capacity {
                inner.lines.pop_front();
            }
            inner.lines.push_back(line);
            inner.hook.clone()
        };
        if let Some(hook) = hook {
            hook();
        }
    }

    /// The newest `n` lines, oldest first.
    pub fn tail(&self, n: usize) -> Vec<LogLine> {
        let inner = self.0.lock().unwrap();
        let skip = inner.lines.len().saturating_sub(n);
        inner.lines.iter().skip(skip).cloned().collect()
    }

    pub fn len(&self) -> usize {
        self.0.lock().unwrap().lines.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_buffer_keeps_only_the_newest_lines_in_order() {
        let log = Log::new(3);
        for n in 1..=5 {
            log.push(format!("line {n}"));
        }
        let lines = log.tail(10);
        assert_eq!(lines.iter().map(|l| l.text.as_str()).collect::<Vec<_>>(), ["line 3", "line 4", "line 5"]);
        assert_eq!(lines[0].seq, 3);
        assert_eq!(log.tail(1)[0].text, "line 5");
    }

    #[test]
    fn lines_are_redacted_single_and_short() {
        let log = Log::new(10);
        log.push("connected with pimc_abc123\nsecond line");
        log.push("x".repeat(1000));
        let lines = log.tail(2);
        assert_eq!(lines[0].text, "connected with pimc_[REDACTED]");
        assert_eq!(lines[1].text.chars().count(), MAX_LINE);
    }

    #[test]
    fn a_hook_hears_each_line() {
        let log = Log::new(2);
        let count = Arc::new(Mutex::new(0));
        let seen = count.clone();
        log.on_line(move || *seen.lock().unwrap() += 1);
        log.push("a");
        log.push("b");
        assert_eq!(*count.lock().unwrap(), 2);
    }
}
