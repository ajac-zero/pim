//! Keeps secrets out of receipts, logs and task summaries: Pim computer tokens, credentials in URLs, secret flags and headers.
//! The same rules as `redactSecrets` in `services/computer/outpost-control.ts`, written without look-ahead.

use std::sync::OnceLock;

use regex::{Captures, Regex};

const MASK: &str = "[REDACTED]";

struct Rules {
    token: Regex,
    url_credentials: Regex,
    header_flag: Regex,
    authorization: Regex,
    user_flag_short: Regex,
    user_flag_long: Regex,
    secret_flag: Regex,
    bearer: Regex,
    assignment: Regex,
}

fn rules() -> &'static Rules {
    static RULES: OnceLock<Rules> = OnceLock::new();
    RULES.get_or_init(|| Rules {
        token: Regex::new(r"pimc_[A-Za-z0-9_.-]+").unwrap(),
        url_credentials: Regex::new(r#"(?i)([a-z][a-z0-9+.-]*://)([^\s/@'"]+:[^\s/@'"]+)@"#).unwrap(),
        header_flag: Regex::new(
            r#"(?i)((?:--header|-H)(?:=|\s+))(['"]?)((?:proxy-)?authorization|x-api-key|x-auth-token|api-key|private-token|cookie)\s*:\s*([^'"\n]*)(['"]?)"#,
        )
        .unwrap(),
        authorization: Regex::new(r#"(?i)\b(Authorization\s*:\s*(?:(?:Bearer|Basic|Token|Digest|ApiKey|OAuth)\s+)?)([^\s'"]+)"#).unwrap(),
        user_flag_short: Regex::new(r#"((?:^|\s)-u\s+)(?:'[^'\s]*:[^']*'|"[^"\s]*:[^"]*"|[^\s'"]+:[^\s'"]+)"#).unwrap(),
        user_flag_long: Regex::new(r#"(?i)((?:^|\s)--user(?:=|\s+))(?:'[^']*'|"[^"]*"|\S+)"#).unwrap(),
        secret_flag: Regex::new(
            r#"(?i)((?:^|\s)--(?:(?:access|auth|bearer|refresh|client|api|private|master|session|user|app|bot|device|personal)[-_])?(?:password|passwd|pass|token|api[-_]?key|apikey|secret)(?:=|\s+))('[^']*'|"[^"]*"|\S+)"#,
        )
        .unwrap(),
        bearer: Regex::new(r"(?i)\b(Bearer\s+)([A-Za-z0-9._~+/=-]{8,})").unwrap(),
        assignment: Regex::new(
            r#"(?i)\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|ACCESS_KEY|AUTH_KEY|PRIVATE_KEY)[A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S+)"#,
        )
        .unwrap(),
    })
}

fn already_masked(value: &str) -> bool {
    value.contains(MASK)
}

/// Masks Pim computer tokens and common inline credentials before anything is written to a receipt or a log.
pub fn redact_secrets(input: &str) -> String {
    let r = rules();
    let mut out = r.token.replace_all(input, "pimc_[REDACTED]").into_owned();
    out = r.url_credentials.replace_all(&out, format!("$1{MASK}@")).into_owned();
    out = r
        .header_flag
        .replace_all(&out, |c: &Captures| if already_masked(&c[4]) { c[0].to_string() } else { format!("{}{}{}: {MASK}{}", &c[1], &c[2], &c[3], &c[5]) })
        .into_owned();
    out = r.authorization.replace_all(&out, |c: &Captures| if already_masked(&c[2]) { c[0].to_string() } else { format!("{}{MASK}", &c[1]) }).into_owned();
    out = r.user_flag_short.replace_all(&out, format!("$1{MASK}")).into_owned();
    out = r.user_flag_long.replace_all(&out, format!("$1{MASK}")).into_owned();
    out = r.secret_flag.replace_all(&out, |c: &Captures| if already_masked(&c[2]) { c[0].to_string() } else { format!("{}{MASK}", &c[1]) }).into_owned();
    out = r.bearer.replace_all(&out, |c: &Captures| if already_masked(&c[2]) { c[0].to_string() } else { format!("{}{MASK}", &c[1]) }).into_owned();
    out = r.assignment.replace_all(&out, |c: &Captures| if already_masked(&c[2]) { c[0].to_string() } else { format!("{}={MASK}", &c[1]) }).into_owned();
    out
}

/// A short, single-line, redacted summary for a status line and the receipt journal.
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
    fn tokens_and_url_credentials_are_masked() {
        assert_eq!(redact_secrets("curl with pimc_o_abc_secret123"), "curl with pimc_[REDACTED]");
        assert_eq!(redact_secrets("psql postgres://user:hunter2@db.example/app"), "psql postgres://[REDACTED]@db.example/app");
    }

    #[test]
    fn headers_flags_and_assignments_are_masked_once() {
        let out = redact_secrets("curl -H 'Authorization: Bearer abcdefghijkl' --password hunter2 API_TOKEN=xyz123 --user bob:pw");
        assert!(!out.contains("abcdefghijkl") && !out.contains("hunter2") && !out.contains("xyz123") && !out.contains("bob:pw"), "{out}");
        assert_eq!(redact_secrets(&out), out, "redacting twice changes nothing");
    }

    #[test]
    fn plain_commands_are_left_alone() {
        assert_eq!(redact_secrets("ls -la ~/Projects && git status"), "ls -la ~/Projects && git status");
    }

    #[test]
    fn summaries_are_one_short_line() {
        assert_eq!(sanitize_summary("\n  echo   hi\nsecond line", 100), "echo hi");
        let long = sanitize_summary(&"x".repeat(300), 20);
        assert_eq!(long.chars().count(), 20);
        assert!(long.ends_with('…'));
    }
}
