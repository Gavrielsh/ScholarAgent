-- =============================================================================
-- ScholarAgent — 006 WhatsApp inbox
--
-- Durable accept-record for inbound WhatsApp messages. The webhook inserts one
-- row and ACKs Meta. Redis and Postgres do not share a transaction, so the
-- unique message_id — not the Redis SET NX claim — is what makes a redelivery
-- a no-op.
--
-- Roles (same split as 001/004):
--   scholaragent_migrator  owns the table and the SECURITY DEFINER functions.
--                          BYPASSRLS, so those functions see every row with an
--                          empty GUC. FORCE ROW LEVEL SECURITY does not apply
--                          to BYPASSRLS; that is the mechanism, not a GUC.
--   scholaragent_runtime   EXECUTE on reclaim / release / purge only. No table
--                          DML (NOINHERIT, so membership in scholaragent_app
--                          does not leak it onto query()).
--   scholaragent_app       SELECT/INSERT/UPDATE under RLS. No DELETE. No
--                          EXECUTE on the definer functions. A sender matches
--                          app.sender_id. L0 may SELECT every row. Nobody else
--                          sees another sender. L1 staff reports stay on
--                          chat_history.
--
-- The status trigger is SECURITY INVOKER. current_user is scholaragent_app for
-- application writes, so a GUC or SET ROLE scholaragent_app cannot reset
-- processing → received. The definer functions run as the migrator, which is
-- the only identity the trigger exempts. Scrub runs before that exemption, so
-- a terminal status drops the message body even when the caller forgets and
-- even when the caller is the migrator.
--
-- Flood guard (BEFORE INSERT, SECURITY DEFINER so the count is global rather
-- than the caller's RLS view). Caps live in whatsapp_inbox_limits, which the
-- app role cannot update — a session GUC would let the caller raise its own
-- cap. Defaults:
--   20 rows / 10 minutes for senders absent from users.
--   120 rows / 10 minutes for senders present in users.
--   300 rows / 1 minute globally, but only for senders absent from users.
--   A registered sender is never rejected by the global cap.
-- The advisory lock is intentional. Two concurrent inserts must not both
-- observe 119 and both commit. Inserts therefore run one at a time for the
-- length of the insert transaction.
-- =============================================================================

SET ROLE scholaragent_migrator;

CREATE TABLE IF NOT EXISTS whatsapp_inbox (
  message_id   TEXT PRIMARY KEY,
  sender_id    TEXT NOT NULL,
  kind         TEXT NOT NULL
                 CONSTRAINT whatsapp_inbox_kind_check
                 CHECK (kind IN ('chat', 'document')),
  status       TEXT NOT NULL DEFAULT 'received'
                 CONSTRAINT whatsapp_inbox_status_check
                 CHECK (status IN ('received', 'processing', 'done', 'failed', 'dead')),
  attempts     INTEGER NOT NULL DEFAULT 0
                 CONSTRAINT whatsapp_inbox_attempts_check
                 CHECK (attempts >= 0),
  payload      JSONB NOT NULL,
  last_error   TEXT
                 CONSTRAINT whatsapp_inbox_last_error_check
                 CHECK (last_error IS NULL OR last_error ~ '^[a-z0-9_]{1,64}$'),
  claimed_at   TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS whatsapp_inbox_sender_created_idx
  ON whatsapp_inbox (sender_id, created_at);

CREATE INDEX IF NOT EXISTS whatsapp_inbox_created_at_idx
  ON whatsapp_inbox (created_at);

CREATE INDEX IF NOT EXISTS whatsapp_inbox_status_claimed_idx
  ON whatsapp_inbox (status, claimed_at);

CREATE INDEX IF NOT EXISTS whatsapp_inbox_status_created_idx
  ON whatsapp_inbox (status, created_at);

ALTER TABLE whatsapp_inbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_inbox FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS whatsapp_inbox_insert ON whatsapp_inbox;
CREATE POLICY whatsapp_inbox_insert ON whatsapp_inbox
  FOR INSERT
  WITH CHECK (
    nullif(current_setting('app.sender_id', true), '') IS NOT NULL
    AND sender_id = current_setting('app.sender_id', true)
  );

DROP POLICY IF EXISTS whatsapp_inbox_select ON whatsapp_inbox;
CREATE POLICY whatsapp_inbox_select ON whatsapp_inbox
  FOR SELECT
  USING (
    (
      nullif(current_setting('app.sender_id', true), '') IS NOT NULL
      AND sender_id = current_setting('app.sender_id', true)
    )
    OR nullif(current_setting('app.user_permission_level', true), '') = '0'
  );

DROP POLICY IF EXISTS whatsapp_inbox_update ON whatsapp_inbox;
CREATE POLICY whatsapp_inbox_update ON whatsapp_inbox
  FOR UPDATE
  USING (
    nullif(current_setting('app.sender_id', true), '') IS NOT NULL
    AND sender_id = current_setting('app.sender_id', true)
  )
  WITH CHECK (
    nullif(current_setting('app.sender_id', true), '') IS NOT NULL
    AND sender_id = current_setting('app.sender_id', true)
  );

-- No DELETE policy. scholaragent_app has no DELETE grant either.

-- =============================================================================
-- Status machine + scrub. SECURITY INVOKER (the default).
-- =============================================================================

CREATE OR REPLACE FUNCTION whatsapp_inbox_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF current_user IS DISTINCT FROM 'scholaragent_migrator'
       AND NEW.status IS DISTINCT FROM 'received' THEN
      RAISE EXCEPTION 'inbox_status_regression'
        USING ERRCODE = 'SAF03';
    END IF;
    RETURN NEW;
  END IF;

  -- Terminal rows keep no message text. This runs for every role, including
  -- the migrator, so a forgotten payload assignment cannot survive the write.
  IF NEW.status IN ('done', 'failed', 'dead') THEN
    NEW.payload := '{"stub":true}'::jsonb;
  END IF;

  -- Direct migrator updates and SECURITY DEFINER functions (which run as the
  -- migrator) may reset processing → received or promote a stuck row to dead.
  -- Application code cannot SET ROLE to this identity.
  IF current_user = 'scholaragent_migrator' THEN
    RETURN NEW;
  END IF;

  NEW.updated_at := now();
  NEW.created_at := OLD.created_at;
  NEW.message_id := OLD.message_id;
  NEW.sender_id := OLD.sender_id;
  NEW.kind := OLD.kind;

  IF OLD.status = 'received' AND NEW.status = 'processing' THEN
    RETURN NEW;
  END IF;

  IF OLD.status = 'processing' AND NEW.status IN ('done', 'failed') THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'inbox_status_regression'
    USING ERRCODE = 'SAF03';
END;
$$;

DROP TRIGGER IF EXISTS whatsapp_inbox_guard ON whatsapp_inbox;
CREATE TRIGGER whatsapp_inbox_guard
  BEFORE INSERT OR UPDATE ON whatsapp_inbox
  FOR EACH ROW
  EXECUTE FUNCTION whatsapp_inbox_guard();

-- =============================================================================
-- Flood guard. SECURITY DEFINER so the counts are not filtered by the
-- caller's RLS policies (an L3 session would otherwise see only its own rows
-- and never trip the global cap).
-- =============================================================================

-- Operator knob for the caps. Owned by the migrator. scholaragent_app and
-- scholaragent_runtime have no privileges: 001's default privileges would
-- otherwise grant the app role full DML, and a caller must not raise its cap.
CREATE TABLE IF NOT EXISTS whatsapp_inbox_limits (
  singleton            boolean PRIMARY KEY DEFAULT true
                         CONSTRAINT whatsapp_inbox_limits_singleton_check
                         CHECK (singleton),
  unknown_per_10m      integer NOT NULL DEFAULT 20
                         CONSTRAINT whatsapp_inbox_limits_unknown_check
                         CHECK (unknown_per_10m BETWEEN 1 AND 1000),
  registered_per_10m   integer NOT NULL DEFAULT 120
                         CONSTRAINT whatsapp_inbox_limits_registered_check
                         CHECK (registered_per_10m BETWEEN 1 AND 10000),
  CONSTRAINT whatsapp_inbox_limits_registered_above_unknown
    CHECK (registered_per_10m >= unknown_per_10m)
);

INSERT INTO whatsapp_inbox_limits (singleton)
VALUES (true)
ON CONFLICT (singleton) DO NOTHING;

CREATE OR REPLACE FUNCTION whatsapp_inbox_flood()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  sender_count integer;
  global_count integer;
  registered boolean;
  unknown_cap integer := 20;
  registered_cap integer := 120;
BEGIN
  -- Transaction-scoped. Serialises the count and the insert that follows.
  PERFORM pg_advisory_xact_lock(hashtext('whatsapp_inbox_flood')::bigint);

  SELECT unknown_per_10m, registered_per_10m
    INTO unknown_cap, registered_cap
    FROM whatsapp_inbox_limits
   WHERE singleton;
  unknown_cap := COALESCE(unknown_cap, 20);
  registered_cap := COALESCE(registered_cap, 120);

  SELECT EXISTS (
    SELECT 1 FROM users WHERE phone_number = NEW.sender_id
  ) INTO registered;

  SELECT count(*) INTO sender_count
    FROM whatsapp_inbox
   WHERE sender_id = NEW.sender_id
     AND created_at > now() - interval '10 minutes';

  -- Registered senders are not subject to the global cap, and their per-sender
  -- cap is higher: a distressed person sending many short messages must not be
  -- dropped at 20. SAF04 is the over-cap signal the webhook acknowledges.
  -- Unknown senders stay at the low cap (SAF01) and then the global cap.
  IF registered THEN
    IF sender_count >= registered_cap THEN
      RAISE EXCEPTION 'inbox_sender_flood'
        USING ERRCODE = 'SAF04';
    END IF;
    RETURN NEW;
  END IF;

  IF sender_count >= unknown_cap THEN
    RAISE EXCEPTION 'inbox_sender_flood'
      USING ERRCODE = 'SAF01';
  END IF;

  SELECT count(*) INTO global_count
    FROM whatsapp_inbox
   WHERE created_at > now() - interval '1 minute';

  IF global_count >= 300 THEN
    RAISE EXCEPTION 'inbox_global_flood'
      USING ERRCODE = 'SAF02';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS whatsapp_inbox_flood ON whatsapp_inbox;
CREATE TRIGGER whatsapp_inbox_flood
  BEFORE INSERT ON whatsapp_inbox
  FOR EACH ROW
  EXECUTE FUNCTION whatsapp_inbox_flood();

-- =============================================================================
-- Recovery and retention. SECURITY DEFINER, EXECUTE for runtime only.
-- =============================================================================

-- Return type changed to add dead_promoted. CREATE OR REPLACE cannot do that.
DROP FUNCTION IF EXISTS reclaim_stale_inbox();
CREATE FUNCTION reclaim_stale_inbox()
RETURNS TABLE (message_id text, sender_id text, kind text, dead_promoted integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  promoted integer := 0;
BEGIN
  -- Stuck rows die before a stale lease is retried, so a 24h-old processing
  -- row is not returned to the sweeper as work. dead_promoted is the count of
  -- that update, repeated on every returned row, so the caller can log it
  -- even when the only change was a promotion and there is no work left.
  UPDATE whatsapp_inbox
     SET status = 'dead',
         last_error = 'stuck_timeout',
         claimed_at = NULL
   WHERE status IN ('received', 'processing')
     AND created_at < now() - interval '24 hours';
  GET DIAGNOSTICS promoted = ROW_COUNT;

  -- Stale processing goes back to received. Received rows older than 10s are
  -- returned as well, unchanged, so a crash after the insert and before
  -- enqueue is picked up by the sweeper. UNION drops a row that both arms see.
  RETURN QUERY
  WITH reset AS (
    UPDATE whatsapp_inbox
       SET status = 'received',
           claimed_at = NULL
     WHERE status = 'processing'
       AND claimed_at < now() - CASE kind
             WHEN 'document' THEN interval '330 seconds'
             ELSE interval '120 seconds'
           END
    RETURNING message_id, sender_id, kind
  ),
  work AS (
    SELECT reset.message_id, reset.sender_id, reset.kind FROM reset
    UNION
    SELECT whatsapp_inbox.message_id, whatsapp_inbox.sender_id, whatsapp_inbox.kind
      FROM whatsapp_inbox
     WHERE status = 'received'
       AND created_at < now() - interval '10 seconds'
  )
  SELECT work.message_id, work.sender_id, work.kind, promoted FROM work
  UNION ALL
  SELECT NULL::text, NULL::text, NULL::text, promoted
   WHERE promoted > 0
     AND NOT EXISTS (SELECT 1 FROM work);
END;
$$;

CREATE OR REPLACE FUNCTION release_inbox_lease(p_message_id text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  updated integer;
BEGIN
  UPDATE whatsapp_inbox
     SET status = 'received',
         claimed_at = NULL
   WHERE message_id = p_message_id
     AND status = 'processing';
  GET DIAGNOSTICS updated = ROW_COUNT;
  RETURN updated > 0;
END;
$$;

CREATE OR REPLACE FUNCTION purge_whatsapp_inbox()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  removed integer;
BEGIN
  DELETE FROM whatsapp_inbox
   WHERE (status = 'done' AND updated_at < now() - interval '7 days')
      OR (status = 'failed' AND updated_at < now() - interval '30 days')
      OR (status = 'dead' AND updated_at < now() - interval '90 days')
      OR (
        status = 'done'
        AND updated_at < now() - interval '24 hours'
        AND NOT EXISTS (
          SELECT 1 FROM users u WHERE u.phone_number = whatsapp_inbox.sender_id
        )
      );
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END;
$$;

REVOKE ALL ON FUNCTION whatsapp_inbox_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION whatsapp_inbox_flood() FROM PUBLIC;
REVOKE ALL ON FUNCTION reclaim_stale_inbox() FROM PUBLIC;
REVOKE ALL ON FUNCTION release_inbox_lease(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION purge_whatsapp_inbox() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION whatsapp_inbox_guard() TO scholaragent_app;
GRANT EXECUTE ON FUNCTION whatsapp_inbox_flood() TO scholaragent_app;

GRANT EXECUTE ON FUNCTION reclaim_stale_inbox() TO scholaragent_runtime;
GRANT EXECUTE ON FUNCTION release_inbox_lease(text) TO scholaragent_runtime;
GRANT EXECUTE ON FUNCTION purge_whatsapp_inbox() TO scholaragent_runtime;

-- =============================================================================
-- Grants. 001's default privileges would otherwise leave DELETE with the app.
-- =============================================================================

REVOKE ALL ON TABLE whatsapp_inbox FROM scholaragent_app, scholaragent_runtime;
GRANT SELECT, INSERT, UPDATE ON TABLE whatsapp_inbox TO scholaragent_app;
REVOKE DELETE ON TABLE whatsapp_inbox FROM scholaragent_app;

REVOKE ALL ON TABLE whatsapp_inbox_limits FROM PUBLIC, scholaragent_app, scholaragent_runtime;

REVOKE ALL ON FUNCTION reclaim_stale_inbox() FROM scholaragent_app;
REVOKE ALL ON FUNCTION release_inbox_lease(text) FROM scholaragent_app;
REVOKE ALL ON FUNCTION purge_whatsapp_inbox() FROM scholaragent_app;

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
   WHERE n.nspname = 'public' AND c.relname = 'whatsapp_inbox';

  IF NOT COALESCE(forced, false) THEN
    RAISE EXCEPTION 'FORCE ROW LEVEL SECURITY is not active on whatsapp_inbox.';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_roles r ON r.oid = c.relowner
     WHERE n.nspname = 'public'
       AND c.relname = 'whatsapp_inbox'
       AND r.rolname = 'scholaragent_migrator'
  ) THEN
    RAISE EXCEPTION 'whatsapp_inbox must be owned by scholaragent_migrator.';
  END IF;

  IF NOT has_table_privilege('scholaragent_app', 'whatsapp_inbox', 'SELECT')
     OR NOT has_table_privilege('scholaragent_app', 'whatsapp_inbox', 'INSERT')
     OR NOT has_table_privilege('scholaragent_app', 'whatsapp_inbox', 'UPDATE') THEN
    RAISE EXCEPTION 'scholaragent_app must SELECT, INSERT, and UPDATE whatsapp_inbox.';
  END IF;

  IF has_table_privilege('scholaragent_app', 'whatsapp_inbox', 'DELETE') THEN
    RAISE EXCEPTION 'scholaragent_app must not DELETE whatsapp_inbox.';
  END IF;

  IF has_table_privilege('scholaragent_runtime', 'whatsapp_inbox', 'SELECT')
     OR has_table_privilege('scholaragent_runtime', 'whatsapp_inbox', 'INSERT')
     OR has_table_privilege('scholaragent_runtime', 'whatsapp_inbox', 'UPDATE')
     OR has_table_privilege('scholaragent_runtime', 'whatsapp_inbox', 'DELETE') THEN
    RAISE EXCEPTION 'scholaragent_runtime must not have table DML on whatsapp_inbox.';
  END IF;

  IF has_function_privilege('scholaragent_app', 'reclaim_stale_inbox()', 'EXECUTE')
     OR has_function_privilege('scholaragent_app', 'release_inbox_lease(text)', 'EXECUTE')
     OR has_function_privilege('scholaragent_app', 'purge_whatsapp_inbox()', 'EXECUTE') THEN
    RAISE EXCEPTION 'scholaragent_app must not EXECUTE inbox reclaim, release, or purge.';
  END IF;

  IF NOT has_function_privilege('scholaragent_runtime', 'reclaim_stale_inbox()', 'EXECUTE')
     OR NOT has_function_privilege('scholaragent_runtime', 'release_inbox_lease(text)', 'EXECUTE')
     OR NOT has_function_privilege('scholaragent_runtime', 'purge_whatsapp_inbox()', 'EXECUTE') THEN
    RAISE EXCEPTION 'scholaragent_runtime must EXECUTE inbox reclaim, release, and purge.';
  END IF;

  IF NOT has_function_privilege('scholaragent_app', 'whatsapp_inbox_guard()', 'EXECUTE')
     OR NOT has_function_privilege('scholaragent_app', 'whatsapp_inbox_flood()', 'EXECUTE') THEN
    RAISE EXCEPTION 'scholaragent_app must EXECUTE the inbox triggers.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
     WHERE tgname = 'whatsapp_inbox_guard' AND tgenabled = 'O'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_trigger
     WHERE tgname = 'whatsapp_inbox_flood' AND tgenabled = 'O'
  ) THEN
    RAISE EXCEPTION 'whatsapp_inbox triggers are missing or disabled.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'whatsapp_inbox_last_error_check'
  ) THEN
    RAISE EXCEPTION 'whatsapp_inbox last_error check is missing.';
  END IF;

  IF has_table_privilege('scholaragent_app', 'whatsapp_inbox_limits', 'SELECT')
     OR has_table_privilege('scholaragent_app', 'whatsapp_inbox_limits', 'INSERT')
     OR has_table_privilege('scholaragent_app', 'whatsapp_inbox_limits', 'UPDATE')
     OR has_table_privilege('scholaragent_app', 'whatsapp_inbox_limits', 'DELETE')
     OR has_table_privilege('scholaragent_runtime', 'whatsapp_inbox_limits', 'SELECT')
     OR has_table_privilege('scholaragent_runtime', 'whatsapp_inbox_limits', 'UPDATE') THEN
    RAISE EXCEPTION 'app and runtime must not read or write whatsapp_inbox_limits.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM whatsapp_inbox_limits WHERE singleton AND registered_per_10m >= unknown_per_10m
  ) THEN
    RAISE EXCEPTION 'whatsapp_inbox_limits is missing its default row.';
  END IF;
END
$$;

INSERT INTO schema_migrations (version) VALUES ('006_whatsapp_inbox')
  ON CONFLICT (version) DO NOTHING;

RESET ROLE;
