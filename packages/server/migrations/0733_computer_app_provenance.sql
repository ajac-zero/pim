-- Provenance backfill for static apps registered before computer_apps.computer_id existed (0280 in the application band).
-- Such a row's store is not recorded anywhere in its own record, and the hybrid it was opened under read the paired
-- computer first. No heuristic can repair that after the fact: files under the root in Pim's objects do not prove the
-- app was Pim's (the same root can exist in several stores, with different bytes), and the owner's current computer
-- rows do not prove which device ever served it (rows are not guaranteed to survive, and a registration can exist
-- that no device ever served). So this backfill binds a row ONLY where a durable record proves its device, under the
-- whole-evidence standard below, and leaves every other legacy row explicitly unbound (computer_id NULL): an unbound
-- app refuses with an actionable error until it is reopened from the store that holds it, which binds that same row
-- and link (see ComputerApps in @pim/app). No runtime fallback is involved, and nothing here probes any current or
-- default computer: only durable rows are read.
--
-- The one proof: the latest gated shell operation whose receipt IS the broker's own success result for this exact
-- app. The receipt's summary must end with a single JSON object that parses whole (the broker's stdout for
-- `pim app open` is exactly that object; incidental mentions, trailing text, or a JSON object with another app's
-- fields do not qualify), from an operation that completed for outpost_shell on capability outpost:<id> matching
-- its operation id, not marked an error, whose parsed result names this app's exact id, this row's exact root, and
-- this app's exact link, and whose device is still a computer row of the same owner. Receipts predate structured
-- output for shell operations, so the parsed object is the broker result itself, validated field-by-field from the
-- one object rather than by independent substring matches.
--
-- Everything else stays NULL: apps opened from an Outpost terminal rather than a gated shell, receipts predating
-- the operation ledger, and apps whose files now sit in Pim (presence there proves files, not origin). Count them
-- with: SELECT count(*) FROM pim_app.computer_apps WHERE computer_id IS NULL;

DO $$
DECLARE
	a record;
	operation record;
	j jsonb;
	pos integer;
	candidate text;
	device_id text;
BEGIN
	FOR a IN SELECT * FROM pim_app.computer_apps WHERE computer_id IS NULL LOOP
		FOR operation IN
			SELECT * FROM pim_runtime.external_operations x
			WHERE x.owner_id = a.owner_id
				AND x.state = 'completed'
				AND x.tool_name = 'outpost_shell'
				AND x.operation_id LIKE 'outpost:%:%:%'
				AND x.capability = 'outpost:' || split_part(x.operation_id, ':', 2)
				AND x.receipt ->> 'isError' = 'false'
				AND x.receipt ->> 'summary' IS NOT NULL
			ORDER BY x.created_at DESC
		LOOP
			device_id := split_part(operation.operation_id, ':', 2);
			IF NOT EXISTS (SELECT 1 FROM pim_app.computers c WHERE c.owner_id = a.owner_id AND c.id = device_id) THEN
				CONTINUE;
			END IF;
			pos := position('{"ok":true' IN operation.receipt ->> 'summary');
			IF pos = 0 THEN
				CONTINUE;
			END IF;
			candidate := substring(operation.receipt ->> 'summary' FROM pos);
			BEGIN
				j := candidate::jsonb;
			EXCEPTION WHEN OTHERS THEN
				CONTINUE;
			END;
			IF (j ->> 'ok') = 'true'
				AND (j ->> 'exitCode') = '0'
				AND (j #>> '{result,id}') = a.id::text
				AND (j #>> '{result,root}') = a.root
				AND (j #>> '{result,link}') = '/computer-apps/' || a.id::text THEN
				UPDATE pim_app.computer_apps SET computer_id = device_id WHERE id = a.id;
				EXIT;
			END IF;
		END LOOP;
	END LOOP;
END $$;
