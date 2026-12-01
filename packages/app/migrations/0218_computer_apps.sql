-- A registration points only to the computer. Grants belong to an exact code digest.
CREATE TABLE pim_app.computer_apps (
 id uuid PRIMARY KEY,
 owner_id text NOT NULL REFERENCES pim_app.accounts(owner_id),
 root text NOT NULL,
 manifest_id text,
 title text NOT NULL,
 entry text NOT NULL,
 document_root text,
 requested jsonb NOT NULL DEFAULT '[]',
 grants jsonb NOT NULL DEFAULT '[]',
 granted_identity text,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(owner_id, root),
 UNIQUE(owner_id, manifest_id)
);
SELECT pim_app.seal_tenant('pim_app.computer_apps');
GRANT SELECT, INSERT, UPDATE, DELETE ON pim_app.computer_apps TO pim_gate;
