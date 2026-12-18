-- Provenance backfill for static apps registered before computer_apps.computer_id existed (0280 in the application band).
-- Such a row's store is not recorded anywhere in its own record, and the hybrid it was opened under read the paired
-- computer first. Guessing in either direction is wrong: calling every legacy row a Pim app silently repoints
-- device-bound links at Pim's files (404, or worse, different bytes at the same path), and calling one a device app
-- on a heuristic (the owner's only current computer row) proves nothing — computer rows are not guaranteed to survive
-- (replaced devices, restores, manual cleanup), and a registration can exist that no device ever served. So this
-- backfill binds a row only where durable records prove its store, and leaves the rest explicitly unbound
-- (computer_id NULL): an unbound app refuses with an actionable error until it is reopened from the store that
-- holds it, which binds that same row and link (see ComputerApps in @pim/app). No runtime fallback is involved,
-- and no probing of any current or default computer: everything below reads durable rows only.
--
-- 1. Proven Outpost: the latest gated shell operation whose durable receipt is the broker's own success result for
--    this exact app. Validated as a whole, not by an incidental mention: the operation completed for outpost_shell
--    on capability outpost:<id> matching its operation id, its receipt is not an error, and its summary carries the
--    broker's success JSON (`{"ok":true,"exitCode":0,"result":{...}}`) whose result names this app's exact id, this
--    row's exact root, and this app's exact link. The device must still be a computer row of the same owner.
-- 2. Proven Pim: Pim's objects hold a file under the app's root (and rule 1 did not bind it to a device). The files
--    are durably Pim's; the row is bound to Pim ('').
--
-- Remaining NULL rows are unproven either way (opened from an Outpost terminal rather than a gated shell, receipts
-- predating the operation ledger, files in neither store). Count them with:
--   SELECT count(*) FROM pim_app.computer_apps WHERE computer_id IS NULL;

UPDATE pim_app.computer_apps a
SET computer_id = (
	SELECT split_part(op.operation_id, ':', 2)
	FROM pim_runtime.external_operations op
	WHERE op.owner_id = a.owner_id
		AND op.state = 'completed'
		AND op.tool_name = 'outpost_shell'
		AND op.operation_id LIKE 'outpost:%:%:%'
		AND op.capability = 'outpost:' || split_part(op.operation_id, ':', 2)
		AND op.receipt ->> 'isError' = 'false'
		AND op.receipt ->> 'summary' LIKE '%{"ok":true,"exitCode":0,"result":{%'
		AND op.receipt ->> 'summary' LIKE '%"id":"' || a.id::text || '"%'
		AND op.receipt ->> 'summary' LIKE '%"root":"' || a.root || '"%'
		AND op.receipt ->> 'summary' LIKE '%"link":"/computer-apps/' || a.id::text || '"%'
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
			AND op.state = 'completed'
			AND op.tool_name = 'outpost_shell'
			AND op.operation_id LIKE 'outpost:%:%:%'
			AND op.capability = 'outpost:' || split_part(op.operation_id, ':', 2)
			AND op.receipt ->> 'isError' = 'false'
			AND op.receipt ->> 'summary' LIKE '%{"ok":true,"exitCode":0,"result":{%'
			AND op.receipt ->> 'summary' LIKE '%"id":"' || a.id::text || '"%'
			AND op.receipt ->> 'summary' LIKE '%"root":"' || a.root || '"%'
			AND op.receipt ->> 'summary' LIKE '%"link":"/computer-apps/' || a.id::text || '"%'
			AND EXISTS (
				SELECT 1 FROM pim_app.computers c
				WHERE c.owner_id = a.owner_id AND c.id = split_part(op.operation_id, ':', 2)
			)
	);

UPDATE pim_app.computer_apps a
SET computer_id = ''
WHERE a.computer_id IS NULL
	AND EXISTS (
		SELECT 1 FROM pim_app.objects o
		WHERE o.purpose = 'file' AND o.deleted_at IS NULL
			AND o.key LIKE a.owner_id || '/files' || a.root || '/%'
	);
