-- Conversation families handed back from their Durable Objects to PostgreSQL. Each object keeps its sealed copy, which the
-- Worker's account erasure still has to reach.
CREATE TABLE pim_runtime.family_evacuations (
	owner_id text NOT NULL,
	partition_id uuid NOT NULL,
	evacuated_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (owner_id, partition_id)
);
SELECT pim_app.seal_tenant('pim_runtime.family_evacuations');
