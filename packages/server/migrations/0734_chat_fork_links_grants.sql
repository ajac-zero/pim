-- Fork commits are projected as a link to the parent chat, not as copies of its entries. The projector names the parent by its public chat id, which the runtime
-- keeps with the conversation's partition, so Live's role reads those rows (Live writes none of them; the table keeps its row-level security).
GRANT SELECT ON pim_runtime.conversation_partitions TO pim_live;
GRANT SELECT ON pim_projection.chat_fork_links TO pim_gate;
