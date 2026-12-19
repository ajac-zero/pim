//! Keeps Pim device tokens (`pimc_…`) and common inline credentials out of logs, receipts and the app's screens. The
//! rules are those of `redactSecrets` in `services/computer/outpost-control.ts`; Rust's `regex` has no look-ahead, so a
//! value that is already redacted is recognised by looking at what the rule captured instead.

use std::sync::OnceLock;

use regex::{Captures, Regex};

struct Rule {
    regex: Regex,
    /// Which group holds the value; a match whose value is already redacted is left as it is. `None`: always replace.
    value: Option<usize>,
    replace: fn(&Captures) -> String,
}

fn already(value: &str) -> bool {
    let v = value.trim_start_matches(['\'', '"']);
    v.starts_with("[REDACTED]") || v.starts_with("pimc_[REDACTED]") || v.to_ascii_lowercase().starts_with("bearer pimc_[redacted]")
}

fn rules() -> &'static [Rule] {
    static RULES: OnceLock<Vec<Rule>> = OnceLock::new();
    RULES.get_or_init(|| {
        let r = |pattern: &str| Regex::new(pattern).expect("redaction pattern");
        let header = "(?:proxy-)?authorization|x-api-key|x-auth-token|api-key|private-token|cookie";
        vec![
            Rule { regex: r(r"pimc_[A-Za-z0-9_.-]+"), value: None, replace: |_| "pimc_[REDACTED]".into() },
            Rule { regex: r(r#"(?i)([a-z][a-z0-9+.-]*://)([^\s/@'"]+:[^\s/@'"]+)@"#), value: Some(2), replace: |c| format!("{}[REDACTED]@", &c[1]) },
            Rule {
                regex: r(&format!(r"(?i)((?:--header|-H)(?:=|\s+)')({header})\s*:\s*([^']*)(')")),
                value: Some(3),
                replace: |c| format!("{}{}: [REDACTED]{}", &c[1], &c[2], &c[4]),
            },
            Rule {
                regex: r(&format!(r#"(?i)((?:--header|-H)(?:=|\s+)")({header})\s*:\s*([^"]*)(")"#)),
                value: Some(3),
                replace: |c| format!("{}{}: [REDACTED]{}", &c[1], &c[2], &c[4]),
            },
            Rule {
                regex: r(&format!(r"(?i)((?:--header|-H)(?:=|\s+))({header})\s*:\s*(\S+)")),
                value: Some(3),
                replace: |c| format!("{}{}: [REDACTED]", &c[1], &c[2]),
            },
            Rule {
                regex: r(r#"(?i)\b(Authorization\s*:\s*(?:(?:Bearer|Basic|Token|Digest|ApiKey|OAuth)\s+)?)([^\s'"]+)"#),
                value: Some(2),
                replace: |c| format!("{}[REDACTED]", &c[1]),
            },
            Rule {
                regex: r(r#"((?:^|\s)-u\s+)('[^'\s]*:[^']*'|"[^"\s]*:[^"]*"|[^\s'"]+:[^\s'"]+)"#),
                value: Some(2),
                replace: |c| format!("{}[REDACTED]", &c[1]),
            },
            Rule { regex: r(r#"(?i)((?:^|\s)--user(?:=|\s+))('[^']*'|"[^"]*"|\S+)"#), value: Some(2), replace: |c| format!("{}[REDACTED]", &c[1]) },
            Rule {
                regex: r(
                    r#"(?i)((?:^|\s)--(?:(?:access|auth|bearer|refresh|client|api|private|master|session|user|app|bot|device|personal)[-_])?(?:password|passwd|pass|token|api[-_]?key|apikey|secret)(?:=|\s+))('[^']*'|"[^"]*"|\S+)"#,
                ),
                value: Some(2),
                replace: |c| format!("{}[REDACTED]", &c[1]),
            },
            Rule { regex: r(r"(?i)\b(Bearer\s+)([A-Za-z0-9._~+/=-]{8,})"), value: Some(2), replace: |c| format!("{}[REDACTED]", &c[1]) },
            Rule {
                regex: r(r#"(?i)\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|ACCESS_KEY|AUTH_KEY|PRIVATE_KEY)[A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S+)"#),
                value: Some(2),
                replace: |c| format!("{}=[REDACTED]", &c[1]),
            },
        ]
    })
}

/// Masks Pim computer tokens and common inline credentials.
pub fn redact_secrets(input: &str) -> String {
    let mut out = input.to_string();
    for rule in rules() {
        out = rule
            .regex
            .replace_all(&out, |caps: &Captures| match rule.value {
                Some(group) if caps.get(group).is_some_and(|m| already(m.as_str())) => caps[0].to_string(),
                _ => (rule.replace)(caps),
            })
            .into_owned();
    }
    out
}

/// A short, single-line, redacted summary for the status line and the receipt journal.
pub fn sanitize_summary(input: &str, max: usize) -> String {
    let first = input.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("");
    let collapsed = redact_secrets(first).split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() <= max {
        return collapsed;
    }
    let cut: String = collapsed.chars().take(max.saturating_sub(1).max(1)).collect();
    format!("{cut}…")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn device_tokens_are_masked_wherever_they_appear() {
        assert_eq!(redact_secrets("curl -H 'x: pimc_o_abc.def-1' https://a"), "curl -H 'x: pimc_[REDACTED]' https://a");
        assert_eq!(redact_secrets("PIM_TOKEN=pimc_abc123 run"), "PIM_TOKEN=pimc_[REDACTED] run");
    }

    #[test]
    fn headers_flags_and_urls_are_masked() {
        assert_eq!(redact_secrets("curl -H 'Authorization: Bearer abc123456' x"), "curl -H 'Authorization: [REDACTED]' x");
        assert_eq!(redact_secrets("git clone https://user:hunter2@host/r.git"), "git clone https://[REDACTED]@host/r.git");
        assert_eq!(redact_secrets("tool --password hunter2 --name ok"), "tool --password [REDACTED] --name ok");
        assert_eq!(redact_secrets("curl -u me:secret https://x"), "curl -u [REDACTED] https://x");
        assert_eq!(redact_secrets("API_KEY=sk-123 npm test"), "API_KEY=[REDACTED] npm test");
    }

    #[test]
    fn redacting_twice_changes_nothing_more() {
        for text in ["Authorization: Bearer abcdefgh1234", "export SECRET_X=hunter2", "curl -H \"Cookie: a=b\" u", "tool --token pimc_zzz"] {
            let once = redact_secrets(text);
            assert_eq!(redact_secrets(&once), once, "{text}");
            assert!(!once.contains("hunter2") && !once.contains("abcdefgh1234") && !once.contains("a=b"), "{once}");
        }
    }

    #[test]
    fn summaries_are_one_short_redacted_line() {
        assert_eq!(sanitize_summary("\n  echo hi   there \nsecond", 100), "echo hi there");
        let long = sanitize_summary(&"x".repeat(300), 20);
        assert_eq!(long.chars().count(), 20);
        assert!(long.ends_with('…'));
        assert_eq!(sanitize_summary("deploy --token abc123", 100), "deploy --token [REDACTED]");
    }
}
