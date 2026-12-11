-- One chat's prompt-cache retention choice (auto follows the workload: a person's main chats keep their cache for an hour, delegated and temporary
-- conversations for five minutes). Null is auto, for compatibility with chats already stored.
ALTER TABLE pim_app.conversations ADD COLUMN cache_retention text CHECK (cache_retention IS NULL OR cache_retention IN ('auto', 'short', 'long'));

-- What a model call was for, apart from a chat's own requests: the background job that asked for it (naming a chat, a progress line, memory work,
-- compaction…), and its cache writes split by retention, so a 1-hour write is never priced or reported as a 5-minute one. Rows from before keep the
-- defaults (no task, no split); the total they carry is unchanged, and reports read the split only where it was kept. These columns live in this band
-- with the ledger table itself, so the application's own ledger writes (`Usage.record`) never depend on a later band having run.
ALTER TABLE pim_app.model_calls ADD COLUMN task text, ADD COLUMN cache_write_5m_tokens bigint NOT NULL DEFAULT 0, ADD COLUMN cache_write_1h_tokens bigint NOT NULL DEFAULT 0;
