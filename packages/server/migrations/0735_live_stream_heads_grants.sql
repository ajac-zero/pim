-- Live's replayable event log left PostgreSQL (live 0304): its events sit in a bounded log (NATS JetStream, or memory) and PostgreSQL keeps each
-- topic's head and newest cursor in live_stream_heads. 0602 granted the Gate the event log, so the table is dropped here, after it, rather than in 0304.
-- Snapshots now read each topic's newest cursor from the heads, which the Gate and Live must be able to select.
GRANT SELECT ON pim_projection.live_stream_heads TO pim_gate, pim_live;

DROP TABLE IF EXISTS pim_projection.live_event_log;
