-- A conversation family kept in its own Durable Object reads nothing of the application's changes by itself. The Worker hands
-- each owner's chat feed (`pim_app.chat_feed`) to the families it names, and keeps here how far it has handed them.
CREATE TABLE pim_runtime.chat_feed_cursors (
	owner_id text PRIMARY KEY,
	delivered_seq bigint NOT NULL
);
SELECT pim_app.seal_tenant('pim_runtime.chat_feed_cursors');
-- Maintenance finds the owners with changes not yet handed over without being any owner, as it does with the feed's counters.
CREATE POLICY scope_read ON pim_runtime.chat_feed_cursors FOR SELECT USING (current_setting('pim.scope', true) = 'all');

-- A chat's newest sequence in the feed versions what a family is told of it.
CREATE INDEX chat_feed_by_chat ON pim_app.chat_feed (owner_id, chat_id, owner_seq);
