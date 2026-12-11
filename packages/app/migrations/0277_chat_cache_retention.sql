-- One chat's prompt-cache retention choice (auto follows the workload: a person's main chats keep their cache for an hour, delegated and temporary
-- conversations for five minutes). Null is auto, for compatibility with chats already stored.
ALTER TABLE pim_app.conversations ADD COLUMN cache_retention text CHECK (cache_retention IS NULL OR cache_retention IN ('auto', 'short', 'long'));
