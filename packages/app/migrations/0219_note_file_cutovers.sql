-- Keep the original Yjs state as a recoverable backup after a verified file cutover.
CREATE TABLE pim_app.note_file_cutovers (
 owner_id text NOT NULL,
 note_id text NOT NULL,
 state text NOT NULL CHECK (state IN ('frozen', 'active')),
 generation text NOT NULL DEFAULT gen_random_uuid()::text,
 document_path text NOT NULL,
 app_id text,
 archive_sha256 text,
 frozen_at timestamptz NOT NULL DEFAULT now(),
 activated_at timestamptz,
 PRIMARY KEY (owner_id, note_id),
 FOREIGN KEY (owner_id, note_id) REFERENCES pim_app.notes (owner_id, note_id)
);
SELECT pim_app.seal_tenant('pim_app.note_file_cutovers');

-- Direct compatibility-route writes and already-connected live writers obey the same fence.
CREATE FUNCTION pim_app.guard_note_file_cutover() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 PERFORM 1 FROM pim_app.notes WHERE owner_id = OLD.owner_id AND note_id = OLD.note_id FOR UPDATE;
 IF EXISTS (SELECT 1 FROM pim_app.note_file_cutovers WHERE owner_id = OLD.owner_id AND note_id = OLD.note_id) THEN
  RAISE EXCEPTION 'This note is frozen for migration to a file' USING ERRCODE = '55000';
 END IF;
 IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER note_file_cutover_guard BEFORE UPDATE OR DELETE ON pim_app.notes FOR EACH ROW EXECUTE FUNCTION pim_app.guard_note_file_cutover();
