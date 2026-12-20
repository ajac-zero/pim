//! The digests `triggers.v1` consents under, computed exactly as `services/computer/triggers-runtime.ts` and
//! `packages/server/src/computer-triggers.ts` compute them, so a grant the space makes is one this runtime accepts.

use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::files::hex;

pub const PROTOCOL: &str = "triggers.v1";

pub fn sha256_text(text: &str) -> String {
    hex(&Sha256::digest(text.as_bytes()))
}

/// JSON with every object's keys in sorted order and no spaces: what both sides digest.
pub fn canonical(value: &Value) -> String {
    match value {
        Value::Array(items) => format!("[{}]", items.iter().map(canonical).collect::<Vec<_>>().join(",")),
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            format!(
                "{{{}}}",
                keys.iter().map(|k| format!("{}:{}", serde_json::to_string(k).unwrap_or_default(), canonical(&map[*k]))).collect::<Vec<_>>().join(",")
            )
        }
        other => serde_json::to_string(other).unwrap_or_default(),
    }
}

/// The digest of a source's whole configuration: command, folder, interval, deadline and the rest.
pub fn source_config_hash(source: &Value) -> String {
    sha256_text(&format!("{PROTOCOL}/source\n{}", canonical(source)))
}

pub struct GrantScope<'a> {
    pub space: &'a str,
    pub runtime_id: &'a str,
    pub trigger_id: &'a str,
    pub source_id: &'a str,
    pub config_hash: &'a str,
    pub grant_ref: &'a str,
}

/// What a grant consents to: one source of one trigger, on one computer, under one approval.
pub fn grant_scope_hash(scope: &GrantScope<'_>) -> String {
    // The six strings with their keys in sorted order, as JSON.stringify gives them.
    let json = format!(
        "{{\"configHash\":{},\"grantRef\":{},\"runtimeId\":{},\"sourceId\":{},\"space\":{},\"triggerId\":{}}}",
        serde_json::to_string(scope.config_hash).unwrap_or_default(),
        serde_json::to_string(scope.grant_ref).unwrap_or_default(),
        serde_json::to_string(scope.runtime_id).unwrap_or_default(),
        serde_json::to_string(scope.source_id).unwrap_or_default(),
        serde_json::to_string(scope.space).unwrap_or_default(),
        serde_json::to_string(scope.trigger_id).unwrap_or_default(),
    );
    sha256_text(&format!("{PROTOCOL}/grant\n{json}"))
}

/// The runtime id a token makes (the space computes the same from the token's digest): a new token is a new runtime, with a spool of its own.
pub fn runtime_id_of_token(token: &str) -> String {
    format!("rt_{}", &sha256_text(&format!("{PROTOCOL}/runtime\n{}", sha256_text(token)))[..32])
}

/// The one space a computer's runtime serves, and its runtime id, from the token alone. The token is `pimc_<owner>_<secret>` where
/// the owner is `o_` and 24 to 26 lower-case letters and digits; any other form binds to nothing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Binding {
    pub space: String,
    pub runtime_id: String,
}

pub fn binding_of_token(token: &str) -> Option<Binding> {
    // `pimc_o_<24 to 26 lower-case letters and digits>_<one or more of letters, digits, _ and ->`, as the space reads it.
    let rest = token.strip_prefix("pimc_o_")?;
    let id_len = rest.bytes().take_while(|b| b.is_ascii_digit() || b.is_ascii_lowercase()).count();
    let secret = rest[id_len..].strip_prefix('_')?;
    if !(24..=26).contains(&id_len) || secret.is_empty() || !secret.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') {
        return None;
    }
    Some(Binding { space: format!("o_{}", &rest[..id_len]), runtime_id: runtime_id_of_token(token) })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // These values were produced by running `sourceConfigHash`, `grantScopeHash` and `runtimeIdOfToken` from this repository's TypeScript.
    #[test]
    fn digests_match_the_typescript_ones() {
        let source = json!({ "kind": "poll", "command": "echo '{\"n\":1}'", "cwd": null, "intervalMs": 60000, "deadlineMs": 5000 });
        assert_eq!(canonical(&source), r#"{"command":"echo '{\"n\":1}'","cwd":null,"deadlineMs":5000,"intervalMs":60000,"kind":"poll"}"#);
        assert_eq!(source_config_hash(&source), "7825476a0546592f81afd265dee600e60f2967e354125f77671ea9c85154255d");
        let scope = GrantScope {
            space: "o_abcdefghijklmnopqrstuvwx",
            runtime_id: "rt_x",
            trigger_id: "trg_1",
            source_id: "trg_1#7",
            config_hash: "h",
            grant_ref: "tgr_1",
        };
        assert_eq!(grant_scope_hash(&scope), "66f82b202b3aa113b5d13e4333b33b12bb88a014377b4be5047a5b7f0b15b114");
        assert_eq!(runtime_id_of_token("pimc_o_abcdefghijklmnopqrstuvwx_secret"), "rt_82668db0dd3d7e9fcc189dd0592c31b7");
        let unicode = json!({ "kind": "stream", "command": "tail -f é\u{2028} \"x\"", "cwd": "/tmp" });
        assert_eq!(source_config_hash(&unicode), "dd065683ba6ac7a15ad39eb6e024375858f1410b81115bd973189c2a045c82ef");
    }

    #[test]
    fn a_token_binds_to_its_space_and_nothing_else_does() {
        let token = "pimc_o_abcdefghijklmnopqrstuvwx_s3cr3t-token";
        let binding = binding_of_token(token).unwrap();
        assert_eq!(binding.space, "o_abcdefghijklmnopqrstuvwx");
        assert!(binding.runtime_id.starts_with("rt_") && binding.runtime_id.len() == 35);
        // A secret may hold underscores: the owner is the fixed-shape part before the first one.
        assert_eq!(binding_of_token("pimc_o_abcdefghijklmnopqrstuvwx_a_b-c").unwrap().space, "o_abcdefghijklmnopqrstuvwx");
        for bad in ["pim_xyz", "pimc_nospace", "pimc_o_short_secret", "pimc_o_ABCDEFGHIJKLMNOPQRSTUVWX_secret", "pimc_o_abcdefghijklmnopqrstuvwx_"] {
            assert_eq!(binding_of_token(bad), None, "{bad}");
        }
    }
}
