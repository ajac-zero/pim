-- Provenance backfill for static apps registered before computer_apps.computer_id existed (0280 in the application band).
-- Rows those app opens created carry no record of which store served them, and the hybrid they were opened under read
-- the paired computer first. Treating every such row as a Pim app would silently repoint device-bound apps at Pim (and
-- 404 them there); binding them to a guessed device would be no better. So this backfill binds a row only where durable
-- records prove the device, in this order:
--
-- 1. The shell broker's own receipt. `pim app open` from an Outpost's shell runs as a gated Outpost operation whose
--    durable record (pim_runtime.external_operations) is named `outpost:<computer_id>:...` and whose receipt summary is
--    the broker's JSON result, carrying the opened app's `/computer-apps/<id>` link. The latest such receipt for the app
--    names the device it was last opened from, matching the binding an explicit open records today.
-- 2. The only device there ever was. Where Pim's objects hold no file under the app's root, the app was never servable
--    from Pim; if the owner has exactly one computer row, that computer is the only device its link could ever have
--    been served from while it worked.
--
-- Rows still NULL after both are left alone and keep today's meaning (Pim's files): each either has its files in Pim's
-- objects, or has no device evidence durable records can prove (opened from an Outpost terminal with several devices
-- paired, or receipts that predate the operation ledger). Reopening such an app from its Outpost's shell binds it then.
-- Count the unproven remainder with:
--   SELECT count(*) FROM pim_app.computer_apps a WHERE a.computer_id IS NULL
--     AND NOT EXISTS (SELECT 1 FROM pim_app.objects o WHERE o.purpose = 'file' AND o.deleted_at IS NULL
--       AND o.key LIKE a.owner_id || '/files' || a.root || '/%');

UPDATE pim_app.computer_apps a
SET computer_id = (
	SELECT split_part(op.operation_id, ':', 2)
	FROM pim_runtime.external_operations op
	WHERE op.owner_id = a.owner_id
		AND op.operation_id LIKE 'outpost:%'
		AND op.receipt ->> 'summary' LIKE '%/computer-apps/' || a.id::text || '%'
		AND EXISTS (
			SELECT 1 FROM pim_app.computers c
			WHERE c.owner_id = a.owner_id AND c.id = split_part(op.operation_id, ':', 2)
		)
	ORDER BY op.created_at DESC
	LIMIT 1
)
WHERE a.computer_id IS NULL
	AND EXISTS (
		SELECT 1 FROM pim_runtime.external_operations op
		WHERE op.owner_id = a.owner_id
			AND op.operation_id LIKE 'outpost:%'
			AND op.receipt ->> 'summary' LIKE '%/computer-apps/' || a.id::text || '%'
			AND EXISTS (
				SELECT 1 FROM pim_app.computers c
				WHERE c.owner_id = a.owner_id AND c.id = split_part(op.operation_id, ':', 2)
			)
	);

UPDATE pim_app.computer_apps a
SET computer_id = c.id
FROM pim_app.computers c
WHERE a.computer_id IS NULL
	AND c.owner_id = a.owner_id
	AND (SELECT count(*) FROM pim_app.computers c2 WHERE c2.owner_id = a.owner_id) = 1
	AND NOT EXISTS (
		SELECT 1 FROM pim_app.objects o
		WHERE o.purpose = 'file' AND o.deleted_at IS NULL
			AND o.key LIKE a.owner_id || '/files' || a.root || '/%'
	);
