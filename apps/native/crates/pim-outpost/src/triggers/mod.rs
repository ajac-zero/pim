//! Triggers on this computer: the `triggers.v1` runtime that runs a space's `poll`, `stream` and `process` sources here, under a lease and
//! exact grants, and spools what they see on disk until the space has durably taken it (`docs/triggers-runtime.md`).
//!
//! The runtime's frames travel over the Outpost's own connection, each wrapped in an envelope the space and this side both leave
//! alone when they do not speak triggers.

pub mod hash;
pub mod observers;
pub mod runtime;
pub mod spool;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

pub use hash::{Binding, binding_of_token, grant_scope_hash, source_config_hash};
pub use runtime::{EmitResult, Limits, RuntimeOptions, SourceStatus, Transport, TriggersRuntime, Verdict, exact_source_grant};
pub use spool::{Spool, SpoolError, SpoolLimits};

/// How every triggers message on the connection begins, both ways: the frame follows as it is, then one `}`. It is a JSON object whose
/// `type` nothing else acts on, so either end without triggers ignores it, and the frame inside is never escaped, so its bound holds.
pub const TRIGGERS_ENVELOPE: &str = r#"{"type":"triggers","frame":"#;
/// What the envelope adds to a frame's bytes.
pub const ENVELOPE_BYTES: usize = TRIGGERS_ENVELOPE.len() + 1;

/// The runtime on the Outpost's connection: made once from the device token, attached to each socket that opens.
pub struct TriggersHost {
    runtime: TriggersRuntime,
    connection: Mutex<Option<String>>,
}

struct Enveloped(Arc<dyn Fn(String) -> bool + Send + Sync>);

impl Transport for Enveloped {
    fn send(&self, frame: &str) -> bool {
        (self.0)(format!("{TRIGGERS_ENVELOPE}{frame}}}"))
    }
}

impl TriggersHost {
    /// Starts the runtime for a token, with its spool in `<state_dir>/triggers/<runtime id>` (private to this user). A token that names
    /// no space binds to nothing, and so runs no triggers.
    pub fn start(
        token: &str,
        state_dir: &Path,
        default_cwd: PathBuf,
        limits: Limits,
        log: Arc<dyn Fn(&str) + Send + Sync>,
    ) -> Result<Option<TriggersHost>, SpoolError> {
        let Some(binding) = binding_of_token(token) else {
            log("The token names no space, so this computer runs no triggers.");
            return Ok(None);
        };
        let folder = state_dir.join("triggers");
        spool::private_folder(&folder)?;
        let spool = Spool::open(folder.join(&binding.runtime_id), SpoolLimits::default())?;
        let runtime = TriggersRuntime::start(RuntimeOptions { authorize: exact_source_grant(binding.clone()), binding, spool, default_cwd, limits, log });
        Ok(Some(TriggersHost { runtime, connection: Mutex::new(None) }))
    }

    pub fn runtime(&self) -> &TriggersRuntime {
        &self.runtime
    }

    /// A socket opened: the runtime says its `hello` on it. `send` writes one whole message to that socket and says whether it took it.
    pub fn attach(&self, send: Arc<dyn Fn(String) -> bool + Send + Sync>) {
        let id = self.runtime.attach(Arc::new(Enveloped(send)));
        *self.connection.lock().unwrap_or_else(|e| e.into_inner()) = Some(id);
    }

    /// The socket closed.
    pub fn detach(&self) {
        if let Some(id) = self.connection.lock().unwrap_or_else(|e| e.into_inner()).take() {
            self.runtime.detach(&id);
        }
    }

    /// A message from the space. A triggers message is taken here whatever it holds, and true returned, so nothing else reads it.
    pub fn receive(&self, message: &str) -> bool {
        let Some(rest) = message.strip_prefix(TRIGGERS_ENVELOPE) else { return false };
        if let (Some(id), Some(frame)) = (self.connection.lock().unwrap_or_else(|e| e.into_inner()).clone(), rest.strip_suffix('}')) {
            self.runtime.receive(&id, frame);
        }
        true
    }

    pub fn close(&self) {
        self.runtime.close();
    }
}
