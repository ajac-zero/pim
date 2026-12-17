# Vendored psychoscript

Sources copied unchanged from `anomalyco/psychoscript` at commit
`48cdcf4a0485442827001707c82d0e8d607039e5` (`rust/crates/psychoscript/src`, plus the
repository `LICENSE`, MIT). The crate manifest spells out the fields upstream inherits
from its workspace (`edition 2024`, `rust-version 1.99.1`, license, repository); every
dependency version and feature is exactly upstream's at that rev. Upstream tests and the
`readme` pointer are omitted.

To move to a newer pin: copy the new rev's `src/` over this directory, re-check the
manifest against upstream's, and update the rev in `services/sandboxd/Cargo.toml` and
`PSYCHOSCRIPT_REV` in `src/engine.rs`. Snapshot bytes are only valid within the build
that wrote them, so a rev bump invalidates saved REPL snapshots by design; the TypeScript
`PersistentReplManager` resets affected sessions with a notice.
