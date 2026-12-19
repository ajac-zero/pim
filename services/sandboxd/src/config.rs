//! Server configuration and per-request resource limits.
//!
//! Limits are resolved per execution (and per REPL turn): a request may ask for less than the
//! server ceilings, never more. `max_heap_bytes` defaults to 64 MiB and is hard-clamped to
//! 128 MiB, matching the heap caps the benchmarks were run under.

use psychoscript::{Clock, Limits, DEFAULT_MAX_SOURCE_BYTES};
use serde::{Deserialize, Serialize};

pub const DEFAULT_MAX_HEAP_BYTES: u64 = 64 * 1024 * 1024;
pub const MAX_HEAP_BYTES_CEILING: u64 = 128 * 1024 * 1024;
pub const DEFAULT_SLICE_MS: u64 = 500;
pub const DEFAULT_TIMEOUT_MS: u64 = 30_000;
pub const MAX_TIMEOUT_MS_CEILING: u64 = 600_000;
pub const DEFAULT_MAX_OUTPUT_BYTES: usize = 1_048_576;
pub const MAX_OUTPUT_BYTES_CEILING: usize = 16 * 1024 * 1024;
pub const MAX_SOURCE_BYTES_CEILING: usize = 4 * 1024 * 1024;

/// Limits a client may request for one execution or REPL turn. Every field is optional;
/// unset fields take the server defaults.
#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LimitsRequest {
    pub max_heap_bytes: Option<u64>,
    pub slice_ms: Option<u64>,
    pub timeout_ms: Option<u64>,
    pub max_output_bytes: Option<usize>,
    pub max_source_bytes: Option<usize>,
}

/// The effective limits for one execution, after clamping to the server ceilings.
#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedLimits {
    pub max_heap_bytes: u64,
    pub slice_ms: u64,
    pub timeout_ms: u64,
    pub max_output_bytes: usize,
    pub max_source_bytes: usize,
}

#[derive(Clone, Debug)]
pub struct ServerConfig {
    pub bind: String,
    pub secret: Option<String>,
    pub max_heap_bytes: u64,
    pub slice_ms: u64,
    pub timeout_ms: u64,
    pub max_output_bytes: usize,
    pub max_source_bytes: usize,
    pub max_concurrent_executions: usize,
    pub max_sessions: usize,
    pub session_idle_ttl_secs: u64,
}

fn env_u64(name: &str, default: u64) -> u64 {
    std::env::var(name)
        .ok()
        .and_then(|v| v.trim().parse().ok())
        .filter(|v| *v > 0)
        .unwrap_or(default)
}

fn env_usize(name: &str, default: usize) -> usize {
    std::env::var(name)
        .ok()
        .and_then(|v| v.trim().parse().ok())
        .filter(|v| *v > 0)
        .unwrap_or(default)
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            bind: "0.0.0.0:8080".into(),
            secret: None,
            max_heap_bytes: DEFAULT_MAX_HEAP_BYTES,
            slice_ms: DEFAULT_SLICE_MS,
            timeout_ms: DEFAULT_TIMEOUT_MS,
            max_output_bytes: DEFAULT_MAX_OUTPUT_BYTES,
            max_source_bytes: DEFAULT_MAX_SOURCE_BYTES,
            max_concurrent_executions: 32,
            max_sessions: 256,
            session_idle_ttl_secs: 600,
        }
    }
}

impl ServerConfig {
    pub fn from_env() -> Self {
        let mut cfg = Self::default();
        if let Ok(v) = std::env::var("PIM_SANDBOXD_BIND") {
            if !v.trim().is_empty() {
                cfg.bind = v;
            }
        }
        if let Ok(port) = std::env::var("PORT") {
            if !port.trim().is_empty() && std::env::var_os("PIM_SANDBOXD_BIND").is_none() {
                cfg.bind = format!("0.0.0.0:{port}");
            }
        }
        cfg.secret = std::env::var("PIM_SANDBOXD_SECRET")
            .ok()
            .filter(|v| !v.is_empty());
        cfg.max_heap_bytes =
            env_u64("PIM_SANDBOXD_MAX_HEAP_BYTES", cfg.max_heap_bytes).min(MAX_HEAP_BYTES_CEILING);
        cfg.slice_ms = env_u64("PIM_SANDBOXD_SLICE_MS", cfg.slice_ms);
        cfg.timeout_ms =
            env_u64("PIM_SANDBOXD_TIMEOUT_MS", cfg.timeout_ms).min(MAX_TIMEOUT_MS_CEILING);
        cfg.max_output_bytes = env_usize("PIM_SANDBOXD_MAX_OUTPUT_BYTES", cfg.max_output_bytes)
            .min(MAX_OUTPUT_BYTES_CEILING);
        cfg.max_source_bytes = env_usize("PIM_SANDBOXD_MAX_SOURCE_BYTES", cfg.max_source_bytes)
            .min(MAX_SOURCE_BYTES_CEILING);
        cfg.max_concurrent_executions = env_usize(
            "PIM_SANDBOXD_MAX_CONCURRENT_EXECUTIONS",
            cfg.max_concurrent_executions,
        );
        cfg.max_sessions = env_usize("PIM_SANDBOXD_MAX_SESSIONS", cfg.max_sessions);
        cfg.session_idle_ttl_secs = env_u64(
            "PIM_SANDBOXD_SESSION_IDLE_TTL_SECS",
            cfg.session_idle_ttl_secs,
        );
        cfg
    }

    /// Snapshots of a session are only valid under the build that wrote them; the clamp and
    /// defaults above are part of the host configuration, not of the snapshot format.
    pub fn resolve_limits(&self, req: Option<LimitsRequest>) -> ResolvedLimits {
        let r = req.unwrap_or_default();
        ResolvedLimits {
            max_heap_bytes: r
                .max_heap_bytes
                .unwrap_or(self.max_heap_bytes)
                .clamp(1, MAX_HEAP_BYTES_CEILING),
            slice_ms: r
                .slice_ms
                .unwrap_or(self.slice_ms)
                .clamp(1, MAX_TIMEOUT_MS_CEILING),
            timeout_ms: r
                .timeout_ms
                .unwrap_or(self.timeout_ms)
                .clamp(1, MAX_TIMEOUT_MS_CEILING),
            max_output_bytes: r
                .max_output_bytes
                .unwrap_or(self.max_output_bytes)
                .clamp(1, MAX_OUTPUT_BYTES_CEILING),
            max_source_bytes: r
                .max_source_bytes
                .unwrap_or(self.max_source_bytes)
                .clamp(1, MAX_SOURCE_BYTES_CEILING),
        }
    }

    pub fn to_psychoscript_limits(&self, resolved: ResolvedLimits) -> Limits {
        Limits {
            timeout_ms: Some(resolved.timeout_ms),
            slice_ms: Some(resolved.slice_ms),
            max_heap_bytes: Some(resolved.max_heap_bytes),
            max_output_bytes: Some(resolved.max_output_bytes),
            max_source_bytes: Some(resolved.max_source_bytes),
            // The timeout budgets active execution, not time spent waiting on the host: under
            // `Clock::ThreadCpu` a run is charged the CPU time of the threads running it, and
            // waiting on a host call (a tool reply, a human approval) uses none. Psychoscript
            // still bounds a never-ending wait and time spent inside synchronous host calls at
            // ten times the timeout (`WAIT_BACKSTOP` there), so runaway code and stalled waits
            // both still stop; `slice_ms` bounds each compute stretch in between.
            clock: Clock::ThreadCpu,
            ..Default::default()
        }
    }
}
