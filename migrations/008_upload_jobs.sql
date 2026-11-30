-- =============================================================================
-- ScholarAgent — 008 HTTP upload jobs
--
-- POST /api/upload stores the file here and returns 202. The document worker
-- claims the row, parses it, and scrubs file_bytes on the terminal status.
-- BullMQ carries only the job id.
--
-- Roles (same split as 001/004/006):
--   scholaragent_migrator  owns the table and the SECURITY DEFINER functions.
--   scholaragent_runtime   EXECUTE on claim / settle / reclaim / purge only.
--                          No table DML. Web and doc-worker share this login.
--   scholaragent_app       INSERT and column-level SELECT under RLS. No
--                          UPDATE, no DELETE, no SELECT on file_bytes, no
--                          EXECUTE on the definers. A row is visible to its
--                          uploader, or to L0.
--
-- The in-flight cap is 10 queued+processing rows per uploader. It lives in
-- the trigger, not a GUC, so a session cannot raise its own cap. The count
-- is SECURITY DEFINER and serialised with a per-user advisory lock.
-- =============================================================================

SET ROLE scholaragent_migrator;

CREATE TABLE IF NOT EXISTS upload_jobs (
  id                    UUID PRIMARY KEY,
  uploaded_by           UUID NOT NULL,
  status                TEXT NOT NULL DEFAULT 'queued'
                          CONSTRAINT upload_jobs_status_check
                          CHECK (status IN ('queued', 'processing', 'completed', 'failed')),
  file_bytes            BYTEA,
  mime_type             TEXT NOT NULL
                          CONSTRAINT upload_jobs_mime_type_check
                          CHECK (char_length(mime_type) BETWEEN 1 AND 200),
  filename              TEXT NOT NULL
                          CONSTRAINT upload_jobs_filename_check
                          CHECK (char_length(filename) BETWEEN 1 AND 512),
  classification_level  INTEGER NOT NULL
                          CONSTRAINT upload_jobs_classification_level_check
                          CHECK (classification_level BETWEEN 0 AND 3),
  size_bytes            INTEGER NOT NULL
                          CONSTRAINT upload_jobs_size_bytes_check
                          CHECK (size_bytes > 0 AND size_bytes <= 20971520),
  attempts              INTEGER NOT NULL DEFAULT 0
                          CONSTRAINT upload_jobs_attempts_check
                          CHECK (attempts >= 0),
  max_attempts          INTEGER NOT NULL DEFAULT 3
                          CONSTRAINT upload_jobs_max_attempts_check
                          CHECK (max_attempts > 0),
  error_code            TEXT
                          CONSTRAINT upload_jobs_error_code_check
                          CHECK (error_code IS NULL OR error_code ~ '^[a-z0-9_]{1,64}$'),
  document_id           UUID,
  chunk_count           INTEGER
                          CONSTRAINT upload_jobs_chunk_count_check
                          CHECK (chunk_count IS NULL OR chunk_count >= 0),
  claimed_at            TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT upload_jobs_bytes_check CHECK (
    (
      status IN ('completed', 'failed')
      AND file_bytes IS NULL
    )
    OR (
      status IN ('queued', 'processing')
      AND file_bytes IS NOT NULL
      AND octet_length(file_bytes) = size_bytes
      AND octet_length(file_bytes) <= 20971520
    )
  )
);

CREATE INDEX IF NOT EXISTS upload_jobs_inflight_idx
  ON upload_jobs (uploaded_by)
  WHERE status IN ('queued', 'processing');

CREATE INDEX IF NOT EXISTS upload_jobs_status_updated_idx
  ON upload_jobs (status, updated_at);

CREATE INDEX IF NOT EXISTS upload_jobs_status_claimed_idx
  ON upload_jobs (status, claimed_at);

ALTER TABLE upload_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE upload_jobs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS upload_jobs_insert ON upload_jobs;
CREATE POLICY upload_jobs_insert ON upload_jobs
  FOR INSERT
  WITH CHECK (
    nullif(current_setting('app.user_id', true), '') IS NOT NULL
    AND uploaded_by = nullif(current_setting('app.user_id', true), '')::uuid
  );

DROP POLICY IF EXISTS upload_jobs_select ON upload_jobs;
CREATE POLICY upload_jobs_select ON upload_jobs
  FOR SELECT
  USING (
    (
      nullif(current_setting('app.user_id', true), '') IS NOT NULL
      AND uploaded_by = nullif(current_setting('app.user_id', true), '')::uuid
    )
    OR nullif(current_setting('app.user_permission_level', true), '') = '0'
  );

-- No UPDATE or DELETE policy. scholaragent_app has neither grant.

-- =============================================================================
-- Status machine + scrub. SECURITY INVOKER.
-- Terminal rows keep no file bytes, including when the migrator writes.
-- =============================================================================

CREATE OR REPLACE FUNCTION upload_jobs_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF current_user IS DISTINCT FROM 'scholaragent_migrator'
       AND NEW.status IS DISTINCT FROM 'queued' THEN
      RAISE EXCEPTION 'upload_job_status'
        USING ERRCODE = 'UPL02';
    END IF;
    IF NEW.file_bytes IS NULL THEN
      RAISE EXCEPTION 'upload_job_bytes'
        USING ERRCODE = 'UPL03';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.status IN ('completed', 'failed') THEN
    NEW.file_bytes := NULL;
  END IF;

  IF current_user = 'scholaragent_migrator' THEN
    RETURN NEW;
  END IF;

  NEW.updated_at := now();
  NEW.created_at := OLD.created_at;
  NEW.id := OLD.id;
  NEW.uploaded_by := OLD.uploaded_by;
  NEW.mime_type := OLD.mime_type;
  NEW.filename := OLD.filename;
  NEW.classification_level := OLD.classification_level;
  NEW.size_bytes := OLD.size_bytes;
  NEW.max_attempts := OLD.max_attempts;

  IF OLD.status = 'queued' AND NEW.status = 'processing' THEN
    RETURN NEW;
  END IF;

  IF OLD.status = 'processing' AND NEW.status IN ('queued', 'completed', 'failed') THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'upload_job_status'
    USING ERRCODE = 'UPL02';
END;
$$;

DROP TRIGGER IF EXISTS upload_jobs_guard ON upload_jobs;
CREATE TRIGGER upload_jobs_guard
  BEFORE INSERT OR UPDATE ON upload_jobs
  FOR EACH ROW
  EXECUTE FUNCTION upload_jobs_guard();

-- =============================================================================
-- Per-user in-flight cap. SECURITY DEFINER so two concurrent inserts cannot
-- both observe 9 and both commit, and so the count is not an RLS view.
-- =============================================================================

CREATE OR REPLACE FUNCTION upload_jobs_cap()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  inflight integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('upload_jobs:' || NEW.uploaded_by::text, 0));

  SELECT count(*) INTO inflight
    FROM upload_jobs
   WHERE uploaded_by = NEW.uploaded_by
     AND status IN ('queued', 'processing');

  IF inflight >= 10 THEN
    RAISE EXCEPTION 'upload_job_cap'
      USING ERRCODE = 'UPL01';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS upload_jobs_cap ON upload_jobs;
CREATE TRIGGER upload_jobs_cap
  BEFORE INSERT ON upload_jobs
  FOR EACH ROW
  EXECUTE FUNCTION upload_jobs_cap();

-- =============================================================================
-- Worker functions. They return bytes only from a successful claim.
-- Reclaim and purge return ids or a count, never file bytes.
-- =============================================================================

CREATE OR REPLACE FUNCTION claim_upload_job(job_id uuid)
RETURNS TABLE (
  id uuid,
  uploaded_by uuid,
  mime_type text,
  filename text,
  classification_level integer,
  size_bytes integer,
  attempts integer,
  file_bytes bytea
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
BEGIN
  RETURN QUERY
  UPDATE upload_jobs AS job
     SET status = 'processing',
         claimed_at = now(),
         attempts = job.attempts + 1,
         updated_at = now()
   WHERE job.id = job_id
     AND job.status = 'queued'
     AND job.attempts < job.max_attempts
  RETURNING job.id, job.uploaded_by, job.mime_type, job.filename,
            job.classification_level, job.size_bytes, job.attempts, job.file_bytes;
END;
$$;

CREATE OR REPLACE FUNCTION upload_job_state(job_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  found text;
BEGIN
  SELECT status INTO found FROM upload_jobs WHERE id = job_id;
  RETURN found;
END;
$$;

CREATE OR REPLACE FUNCTION complete_upload_job(job_id uuid, doc_id uuid, chunks integer)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  updated integer;
BEGIN
  UPDATE upload_jobs
     SET status = 'completed',
         document_id = doc_id,
         chunk_count = chunks,
         error_code = NULL,
         file_bytes = NULL,
         updated_at = now()
   WHERE id = job_id
     AND status = 'processing';
  GET DIAGNOSTICS updated = ROW_COUNT;
  RETURN updated > 0;
END;
$$;

CREATE OR REPLACE FUNCTION fail_upload_job(job_id uuid, code text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  updated integer;
BEGIN
  IF code IS NULL OR code !~ '^[a-z0-9_]{1,64}$' THEN
    RAISE EXCEPTION 'upload_job_error_code'
      USING ERRCODE = 'UPL05';
  END IF;

  UPDATE upload_jobs
     SET status = 'failed',
         error_code = code,
         file_bytes = NULL,
         updated_at = now()
   WHERE id = job_id
     AND status = 'processing';
  GET DIAGNOSTICS updated = ROW_COUNT;
  RETURN updated > 0;
END;
$$;

CREATE OR REPLACE FUNCTION release_upload_job(job_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  updated integer;
BEGIN
  UPDATE upload_jobs
     SET status = 'queued',
         claimed_at = NULL,
         updated_at = now()
   WHERE id = job_id
     AND status = 'processing';
  GET DIAGNOSTICS updated = ROW_COUNT;
  RETURN updated > 0;
END;
$$;

CREATE OR REPLACE FUNCTION reclaim_stale_upload_jobs(lease_seconds integer)
RETURNS TABLE (id uuid, promoted integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  promoted_count integer := 0;
  released_count integer := 0;
  rec record;
BEGIN
  IF lease_seconds IS NULL OR lease_seconds < 1 THEN
    RAISE EXCEPTION 'upload_job_lease'
      USING ERRCODE = 'UPL04';
  END IF;

  UPDATE upload_jobs
     SET status = 'failed',
         error_code = 'ingest_failed',
         file_bytes = NULL,
         updated_at = now()
   WHERE status = 'processing'
     AND claimed_at IS NOT NULL
     AND claimed_at < now() - make_interval(secs => lease_seconds)
     AND attempts >= max_attempts;
  GET DIAGNOSTICS promoted_count = ROW_COUNT;

  FOR rec IN
    UPDATE upload_jobs
       SET status = 'queued',
           claimed_at = NULL,
           updated_at = now()
     WHERE status = 'processing'
       AND claimed_at IS NOT NULL
       AND claimed_at < now() - make_interval(secs => lease_seconds)
       AND attempts < max_attempts
    RETURNING upload_jobs.id
  LOOP
    released_count := released_count + 1;
    id := rec.id;
    promoted := promoted_count;
    RETURN NEXT;
  END LOOP;

  IF released_count = 0 AND promoted_count > 0 THEN
    id := NULL;
    promoted := promoted_count;
    RETURN NEXT;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION list_upload_jobs_to_enqueue(min_age_seconds integer)
RETURNS TABLE (id uuid)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT upload_jobs.id
    FROM upload_jobs
   WHERE status = 'queued'
     AND updated_at < now() - make_interval(secs => GREATEST(min_age_seconds, 0));
$$;

CREATE OR REPLACE FUNCTION purge_upload_jobs()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  removed integer;
BEGIN
  DELETE FROM upload_jobs
   WHERE (status = 'completed' AND updated_at < now() - interval '7 days')
      OR (status = 'failed' AND updated_at < now() - interval '30 days');
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END;
$$;

REVOKE ALL ON FUNCTION upload_jobs_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION upload_jobs_cap() FROM PUBLIC;
REVOKE ALL ON FUNCTION claim_upload_job(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION upload_job_state(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION complete_upload_job(uuid, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION fail_upload_job(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION release_upload_job(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION reclaim_stale_upload_jobs(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION list_upload_jobs_to_enqueue(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION purge_upload_jobs() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION upload_jobs_guard() TO scholaragent_app;
GRANT EXECUTE ON FUNCTION upload_jobs_cap() TO scholaragent_app;

GRANT EXECUTE ON FUNCTION claim_upload_job(uuid) TO scholaragent_runtime;
GRANT EXECUTE ON FUNCTION upload_job_state(uuid) TO scholaragent_runtime;
GRANT EXECUTE ON FUNCTION complete_upload_job(uuid, uuid, integer) TO scholaragent_runtime;
GRANT EXECUTE ON FUNCTION fail_upload_job(uuid, text) TO scholaragent_runtime;
GRANT EXECUTE ON FUNCTION release_upload_job(uuid) TO scholaragent_runtime;
GRANT EXECUTE ON FUNCTION reclaim_stale_upload_jobs(integer) TO scholaragent_runtime;
GRANT EXECUTE ON FUNCTION list_upload_jobs_to_enqueue(integer) TO scholaragent_runtime;
GRANT EXECUTE ON FUNCTION purge_upload_jobs() TO scholaragent_runtime;

-- =============================================================================
-- Grants. 001's default privileges would otherwise leave full DML with the app.
-- file_bytes is insertable and not selectable.
-- =============================================================================

REVOKE ALL ON TABLE upload_jobs FROM scholaragent_app, scholaragent_runtime;

GRANT INSERT (
  id, uploaded_by, file_bytes, mime_type, filename, classification_level, size_bytes
) ON TABLE upload_jobs TO scholaragent_app;

GRANT SELECT (
  id, uploaded_by, status, mime_type, filename, classification_level, size_bytes,
  attempts, error_code, document_id, chunk_count, created_at, updated_at
) ON TABLE upload_jobs TO scholaragent_app;

REVOKE ALL ON FUNCTION claim_upload_job(uuid) FROM scholaragent_app;
REVOKE ALL ON FUNCTION upload_job_state(uuid) FROM scholaragent_app;
REVOKE ALL ON FUNCTION complete_upload_job(uuid, uuid, integer) FROM scholaragent_app;
REVOKE ALL ON FUNCTION fail_upload_job(uuid, text) FROM scholaragent_app;
REVOKE ALL ON FUNCTION release_upload_job(uuid) FROM scholaragent_app;
REVOKE ALL ON FUNCTION reclaim_stale_upload_jobs(integer) FROM scholaragent_app;
REVOKE ALL ON FUNCTION list_upload_jobs_to_enqueue(integer) FROM scholaragent_app;
REVOKE ALL ON FUNCTION purge_upload_jobs() FROM scholaragent_app;

-- =============================================================================
-- Self-check
-- =============================================================================

DO $$
DECLARE
  forced boolean;
BEGIN
  SELECT c.relrowsecurity AND c.relforcerowsecurity INTO forced
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relname = 'upload_jobs';

  IF NOT COALESCE(forced, false) THEN
    RAISE EXCEPTION 'FORCE ROW LEVEL SECURITY is not active on upload_jobs.';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_roles r ON r.oid = c.relowner
     WHERE n.nspname = 'public'
       AND c.relname = 'upload_jobs'
       AND r.rolname = 'scholaragent_migrator'
  ) THEN
    RAISE EXCEPTION 'upload_jobs must be owned by scholaragent_migrator.';
  END IF;

  -- Column grants do not show up as table-level privileges.
  IF NOT has_column_privilege('scholaragent_app', 'upload_jobs', 'id', 'INSERT')
     OR NOT has_column_privilege('scholaragent_app', 'upload_jobs', 'status', 'SELECT')
     OR NOT has_column_privilege('scholaragent_app', 'upload_jobs', 'uploaded_by', 'SELECT') THEN
    RAISE EXCEPTION 'scholaragent_app must INSERT and SELECT upload job status columns.';
  END IF;

  IF has_table_privilege('scholaragent_app', 'upload_jobs', 'UPDATE')
     OR has_table_privilege('scholaragent_app', 'upload_jobs', 'DELETE') THEN
    RAISE EXCEPTION 'scholaragent_app must not UPDATE or DELETE upload_jobs.';
  END IF;

  IF has_column_privilege('scholaragent_app', 'upload_jobs', 'file_bytes', 'SELECT') THEN
    RAISE EXCEPTION 'scholaragent_app must not SELECT upload_jobs.file_bytes.';
  END IF;

  IF NOT has_column_privilege('scholaragent_app', 'upload_jobs', 'file_bytes', 'INSERT') THEN
    RAISE EXCEPTION 'scholaragent_app must INSERT upload_jobs.file_bytes.';
  END IF;

  IF has_table_privilege('scholaragent_runtime', 'upload_jobs', 'SELECT')
     OR has_table_privilege('scholaragent_runtime', 'upload_jobs', 'INSERT')
     OR has_table_privilege('scholaragent_runtime', 'upload_jobs', 'UPDATE')
     OR has_table_privilege('scholaragent_runtime', 'upload_jobs', 'DELETE') THEN
    RAISE EXCEPTION 'scholaragent_runtime must not have table DML on upload_jobs.';
  END IF;

  IF has_function_privilege('scholaragent_app', 'claim_upload_job(uuid)', 'EXECUTE')
     OR has_function_privilege('scholaragent_app', 'complete_upload_job(uuid, uuid, integer)', 'EXECUTE')
     OR has_function_privilege('scholaragent_app', 'fail_upload_job(uuid, text)', 'EXECUTE')
     OR has_function_privilege('scholaragent_app', 'release_upload_job(uuid)', 'EXECUTE')
     OR has_function_privilege('scholaragent_app', 'reclaim_stale_upload_jobs(integer)', 'EXECUTE')
     OR has_function_privilege('scholaragent_app', 'list_upload_jobs_to_enqueue(integer)', 'EXECUTE')
     OR has_function_privilege('scholaragent_app', 'purge_upload_jobs()', 'EXECUTE')
     OR has_function_privilege('scholaragent_app', 'upload_job_state(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'scholaragent_app must not EXECUTE upload job recovery functions.';
  END IF;

  IF NOT has_function_privilege('scholaragent_runtime', 'claim_upload_job(uuid)', 'EXECUTE')
     OR NOT has_function_privilege('scholaragent_runtime', 'purge_upload_jobs()', 'EXECUTE')
     OR NOT has_function_privilege('scholaragent_runtime', 'reclaim_stale_upload_jobs(integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'scholaragent_runtime must EXECUTE upload job claim, reclaim, and purge.';
  END IF;

  IF NOT has_function_privilege('scholaragent_app', 'upload_jobs_guard()', 'EXECUTE')
     OR NOT has_function_privilege('scholaragent_app', 'upload_jobs_cap()', 'EXECUTE') THEN
    RAISE EXCEPTION 'scholaragent_app must EXECUTE the upload job triggers.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgname = 'upload_jobs_guard' AND tgenabled = 'O'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgname = 'upload_jobs_cap' AND tgenabled = 'O'
  ) THEN
    RAISE EXCEPTION 'upload_jobs triggers are missing or disabled.';
  END IF;
END
$$;

INSERT INTO schema_migrations (version) VALUES ('008_upload_jobs')
  ON CONFLICT (version) DO NOTHING;

RESET ROLE;
