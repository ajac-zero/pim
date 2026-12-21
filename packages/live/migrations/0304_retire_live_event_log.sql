-- Live's replayable event log no longer lives in PostgreSQL (see 0735 in the server band, which drops the table). It had no pruning caller and duplicated every projected
-- payload; the events now sit in a bounded log (NATS JetStream, or memory) and PostgreSQL keeps only what must be
-- authoritative: each topic's dense head and the cursor of its newest event. A client whose cursor falls out of the
-- bounded log is told to take a snapshot, which starts from that newest cursor.
ALTER TABLE pim_projection.live_stream_heads
	ADD COLUMN partition_id uuid,
	ADD COLUMN projection_version integer,
	ADD COLUMN commit_seq bigint;

-- Keep every existing topic's newest cursor, so a snapshot taken after this migration still names where to resume.
UPDATE pim_projection.live_stream_heads h
SET partition_id = e.partition_id, projection_version = e.projection_version, commit_seq = e.commit_seq
FROM pim_projection.live_event_log e
WHERE e.owner_id = h.owner_id AND e.topic = h.topic AND e.stream_seq = h.head_seq;

-- The table itself is dropped by the server band's 0735, after 0602 (which still grants it to pim_gate) has run on a fresh database:
-- a migration cannot drop what a later-numbered one names, and an applied migration cannot be edited. Nothing writes or reads it from here on.
