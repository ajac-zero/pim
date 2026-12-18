-- The tags column this package's conversations code reads and writes, here so the package's own migrations carry
-- everything its tests run against. The server's 0730_chat_tags remains the fuller change (the folder backfill, the
-- feed trigger and the live feed's shape); both statements are idempotent, so a database that already ran 0730 is
-- untouched and one that has not gains the column and its index from either migration.
ALTER TABLE pim_app.conversations ADD COLUMN IF NOT EXISTS tags text[] NOT NULL DEFAULT '{}';
CREATE INDEX IF NOT EXISTS conversations_tags_idx ON pim_app.conversations USING gin (tags);
