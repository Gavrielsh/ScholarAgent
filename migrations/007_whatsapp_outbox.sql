-- WhatsApp outbox: one row per outbound chunk, FORCE RLS.
--
-- Send paths do not call this yet. PR 2b is what switches them onto
-- deliverOutbound. Applying 007 changes one existing function: reclaim_stale_inbox
-- now promotes a row that has used its attempt budget to dead immediately
-- (last_error attempts_exhausted) instead of re-enqueueing it until the 24h
-- backstop. The 24h stuck_timeout rule still runs first.
--
-- Chunks. A long answer is several WhatsApp messages. One row per chunk, keys
-- {base}:1, {base}:2, ... with base_key and sequence. A single-message answer
-- is :1 as well. An interactive menu is always one row. deliverOutbound inserts
-- every chunk in one transaction before sending, sends in order, and stops at
-- the first failure. A retry resumes at the first chunk that is not sent.
--
-- Ordering (whatsapp_outbox_guard, SECURITY INVOKER):
--   SAF07  idempotency_key must be base_key || ':' || sequence
--   SAF06  sequence N>1 is rejected unless sequence N-1 already exists
--   SAF05  pending→sending and sending→sent require every lower sequence
--          in the group to already be sent
--   SAF03  any other app status change. The app may also refresh a sending
--          lease in place (sending→sending, attempts unchanged) so a crash
--          after Graph 2xx can resend that in-flight chunk without burning
--          another attempt. pending→dead is allowed only when a lower chunk
--          in the group is already dead, so a failed chunk can retire the
--          rest of the answer. sent and dead force body NULL before the
--          migrator exemption, for every role.
--
-- Attempt budget lives in whatsapp_inbox_limits (chat 5, document 3). The
-- guard reads it through outbox_attempt_budget(), which is the one definer
-- scholaragent_app may execute. Crossing the budget on pending→sending
-- rewrites the row to dead / attempts_exhausted and does not send.
-- Document kinds are doc-receipt, doc-success, doc-failure, doc-denied.
-- Everything else, including stuck, uses the chat budget.
--
-- Sweeper identity. scholaragent_runtime has no table DML and the definers
-- do not return bodies. The sweeper creates the :stuck row and resends a
-- reclaimed chunk with withSenderTransaction(senderId), which enters
-- scholaragent_app under RLS. claim_stuck_notices and reclaim_stale_outbox
-- return ids only. 2a does not send the stuck notice.
--
-- When an assistant chunk goes dead, deliverOutbound (app role, same sender
-- transaction) sets the inbox row to failed / outbox_dead while it is still
-- processing. The inbox guard scrubs the payload.

SET ROLE scholaragent_migrator;

ALTER TABLE whatsapp_inbox_limits
  ADD COLUMN IF NOT EXISTS chat_attempt_budget integer NOT NULL DEFAULT 5,
  ADD COLUMN IF NOT EXISTS document_attempt_budget integer NOT NULL DEFAULT 3;

ALTER TABLE whatsapp_inbox_limits
  DROP CONSTRAINT IF EXISTS whatsapp_inbox_limits_chat_budget_check,
  DROP CONSTRAINT IF EXISTS whatsapp_inbox_limits_document_budget_check;

ALTER TABLE whatsapp_inbox_limits
  ADD CONSTRAINT whatsapp_inbox_limits_chat_budget_check
    CHECK (chat_attempt_budget BETWEEN 1 AND 50),
  ADD CONSTRAINT whatsapp_inbox_limits_document_budget_check
    CHECK (document_attempt_budget BETWEEN 1 AND 50);

CREATE TABLE IF NOT EXISTS whatsapp_outbox (
  idempotency_key text PRIMARY KEY,
  base_key text NOT NULL,
  sequence integer NOT NULL,
  sender_id text NOT NULL,
  inbox_message_id text,
  kind text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  body text,
  last_error text,
  claimed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT whatsapp_outbox_sequence_check CHECK (sequence >= 1),
  CONSTRAINT whatsapp_outbox_attempts_check CHECK (attempts >= 0),
  CONSTRAINT whatsapp_outbox_status_check CHECK (
    status IN ('pending', 'sending', 'sent', 'dead')
  ),
  CONSTRAINT whatsapp_outbox_kind_check CHECK (
    kind IN (
      'assistant',
      'apology',
      'unauthorized',
      'interactive',
      'doc-receipt',
      'doc-success',
      'doc-failure',
      'doc-denied',
      'stuck'
    )
  ),
  CONSTRAINT whatsapp_outbox_last_error_check CHECK (
    last_error IS NULL OR last_error ~ '^[a-z0-9_]{1,64}$'
  ),
  CONSTRAINT whatsapp_outbox_key_check CHECK (
    idempotency_key = base_key || ':' || sequence::text
  ),
  CONSTRAINT whatsapp_outbox_base_sequence_unique UNIQUE (base_key, sequence)
);

CREATE INDEX IF NOT EXISTS whatsapp_outbox_status_claimed_idx
  ON whatsapp_outbox (status, claimed_at);

CREATE INDEX IF NOT EXISTS whatsapp_outbox_sender_created_idx
  ON whatsapp_outbox (sender_id, created_at);

ALTER TABLE whatsapp_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE whatsapp_outbox FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS whatsapp_outbox_insert ON whatsapp_outbox;
CREATE POLICY whatsapp_outbox_insert ON whatsapp_outbox
  FOR INSERT
  WITH CHECK (
    nullif(current_setting('app.sender_id', true), '') IS NOT NULL
    AND sender_id = current_setting('app.sender_id', true)
  );

DROP POLICY IF EXISTS whatsapp_outbox_select ON whatsapp_outbox;
CREATE POLICY whatsapp_outbox_select ON whatsapp_outbox
  FOR SELECT
  USING (
    (
      nullif(current_setting('app.sender_id', true), '') IS NOT NULL
      AND sender_id = current_setting('app.sender_id', true)
    )
    OR nullif(current_setting('app.user_permission_level', true), '') = '0'
  );

DROP POLICY IF EXISTS whatsapp_outbox_update ON whatsapp_outbox;
CREATE POLICY whatsapp_outbox_update ON whatsapp_outbox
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

-- Budget lookup. SECURITY DEFINER because the limits table is revoked from
-- the app role. The guard stays invoker so current_user is still the app
-- role and the migrator exemption does not swallow every write.
CREATE OR REPLACE FUNCTION outbox_attempt_budget(p_kind text)
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(
    (
      SELECT CASE
        WHEN p_kind IN ('doc-receipt', 'doc-success', 'doc-failure', 'doc-denied')
          THEN document_attempt_budget
        ELSE chat_attempt_budget
      END
      FROM whatsapp_inbox_limits
      WHERE singleton
    ),
    CASE
      WHEN p_kind IN ('doc-receipt', 'doc-success', 'doc-failure', 'doc-denied')
        THEN 3
      ELSE 5
    END
  );
$$;

CREATE OR REPLACE FUNCTION whatsapp_outbox_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  budget integer;
BEGIN
  IF NEW.status IN ('sent', 'dead') THEN
    NEW.body := NULL;
  END IF;

  IF NEW.idempotency_key IS DISTINCT FROM NEW.base_key || ':' || NEW.sequence::text THEN
    RAISE EXCEPTION 'outbox_key_mismatch'
      USING ERRCODE = 'SAF07';
  END IF;

  IF NEW.sequence > 1 AND NOT EXISTS (
    SELECT 1
      FROM whatsapp_outbox
     WHERE base_key = NEW.base_key
       AND sequence = NEW.sequence - 1
  ) THEN
    RAISE EXCEPTION 'outbox_chunk_gap'
      USING ERRCODE = 'SAF06';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF current_user IS DISTINCT FROM 'scholaragent_migrator'
       AND NEW.status IS DISTINCT FROM 'pending' THEN
      RAISE EXCEPTION 'outbox_status_regression'
        USING ERRCODE = 'SAF03';
    END IF;
    RETURN NEW;
  END IF;

  -- Definers run as the migrator and may reset a stale sending row's lease
  -- fields. They still cannot keep a body on sent or dead: that assignment
  -- already happened above.
  IF current_user = 'scholaragent_migrator' THEN
    RETURN NEW;
  END IF;

  NEW.updated_at := now();
  NEW.created_at := OLD.created_at;
  NEW.idempotency_key := OLD.idempotency_key;
  NEW.base_key := OLD.base_key;
  NEW.sequence := OLD.sequence;
  NEW.sender_id := OLD.sender_id;
  NEW.kind := OLD.kind;
  NEW.inbox_message_id := OLD.inbox_message_id;

  -- Resume of the in-flight chunk. Attempts stay put so a crash after a
  -- Graph 2xx does not consume the budget a second time.
  IF OLD.status = 'sending' AND NEW.status = 'sending' THEN
    NEW.attempts := OLD.attempts;
    NEW.body := OLD.body;
    NEW.last_error := OLD.last_error;
    RETURN NEW;
  END IF;

  IF OLD.status = 'pending' AND NEW.status = 'sending' THEN
    IF EXISTS (
      SELECT 1
        FROM whatsapp_outbox
       WHERE base_key = NEW.base_key
         AND sequence < NEW.sequence
         AND status IS DISTINCT FROM 'sent'
    ) THEN
      RAISE EXCEPTION 'outbox_chunk_order'
        USING ERRCODE = 'SAF05';
    END IF;

    NEW.attempts := OLD.attempts + 1;
    budget := outbox_attempt_budget(NEW.kind);
    IF NEW.attempts > budget THEN
      NEW.status := 'dead';
      NEW.last_error := 'attempts_exhausted';
      NEW.body := NULL;
      NEW.claimed_at := NULL;
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.status = 'sending' AND NEW.status = 'sent' THEN
    IF EXISTS (
      SELECT 1
        FROM whatsapp_outbox
       WHERE base_key = NEW.base_key
         AND sequence < NEW.sequence
         AND status IS DISTINCT FROM 'sent'
    ) THEN
      RAISE EXCEPTION 'outbox_chunk_order'
        USING ERRCODE = 'SAF05';
    END IF;
    NEW.attempts := OLD.attempts;
    NEW.claimed_at := NULL;
    RETURN NEW;
  END IF;

  IF OLD.status = 'sending' AND NEW.status = 'dead' THEN
    NEW.attempts := OLD.attempts;
    NEW.claimed_at := NULL;
    RETURN NEW;
  END IF;

  IF OLD.status = 'pending' AND NEW.status = 'dead' THEN
    IF EXISTS (
      SELECT 1
        FROM whatsapp_outbox
       WHERE base_key = NEW.base_key
         AND sequence < NEW.sequence
         AND status = 'dead'
    ) THEN
      NEW.attempts := OLD.attempts;
      NEW.claimed_at := NULL;
      RETURN NEW;
    END IF;
  END IF;

  RAISE EXCEPTION 'outbox_status_regression'
    USING ERRCODE = 'SAF03';
END;
$$;

DROP TRIGGER IF EXISTS whatsapp_outbox_guard ON whatsapp_outbox;
CREATE TRIGGER whatsapp_outbox_guard
  BEFORE INSERT OR UPDATE ON whatsapp_outbox
  FOR EACH ROW
  EXECUTE FUNCTION whatsapp_outbox_guard();

-- Same signature as 006 so CREATE OR REPLACE keeps the existing grants.
-- A row that has reached its budget is dead immediately when it is received,
-- or when its processing lease is stale. A fresh lease at the budget is the
-- in-flight last attempt and is left alone. The 24h rule still wins when
-- both could apply, and remains the backstop for rows that never counted.
CREATE OR REPLACE FUNCTION reclaim_stale_inbox()
RETURNS TABLE (message_id text, sender_id text, kind text, dead_promoted integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  promoted integer := 0;
  exhausted integer := 0;
BEGIN
  UPDATE whatsapp_inbox
     SET status = 'dead',
         last_error = 'stuck_timeout',
         claimed_at = NULL
   WHERE status IN ('received', 'processing')
     AND created_at < now() - interval '24 hours';
  GET DIAGNOSTICS promoted = ROW_COUNT;

  UPDATE whatsapp_inbox AS inbox
     SET status = 'dead',
         last_error = 'attempts_exhausted',
         claimed_at = NULL
    FROM whatsapp_inbox_limits AS limits
   WHERE limits.singleton
     AND inbox.status IN ('received', 'processing')
     AND inbox.attempts >= CASE inbox.kind
           WHEN 'document' THEN limits.document_attempt_budget
           ELSE limits.chat_attempt_budget
         END
     AND (
       inbox.status = 'received'
       OR inbox.claimed_at IS NULL
       OR inbox.claimed_at < now() - CASE inbox.kind
            WHEN 'document' THEN interval '330 seconds'
            ELSE interval '120 seconds'
          END
     );
  GET DIAGNOSTICS exhausted = ROW_COUNT;
  promoted := promoted + exhausted;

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

CREATE OR REPLACE FUNCTION release_outbox_lease(p_key text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  updated integer;
BEGIN
  UPDATE whatsapp_outbox
     SET status = 'pending',
         claimed_at = NULL
   WHERE idempotency_key = p_key
     AND status = 'sending';
  GET DIAGNOSTICS updated = ROW_COUNT;
  RETURN updated > 0;
END;
$$;

-- Lists recoverable rows. Does not return body and does not change a sending
-- row: the sweeper resumes that chunk in place, under the sender's RLS
-- transaction, so the in-flight attempt is not counted twice.
CREATE OR REPLACE FUNCTION reclaim_stale_outbox()
RETURNS TABLE (
  idempotency_key text,
  base_key text,
  sender_id text,
  sequence integer,
  kind text
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT o.idempotency_key, o.base_key, o.sender_id, o.sequence, o.kind
    FROM whatsapp_outbox o
   WHERE (
       o.status = 'sending'
       AND o.claimed_at < now() - interval '120 seconds'
     )
      OR (
       o.status = 'pending'
       AND o.created_at < now() - interval '10 seconds'
     )
   ORDER BY o.base_key, o.sequence;
$$;

CREATE OR REPLACE FUNCTION purge_whatsapp_outbox()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  removed integer;
BEGIN
  DELETE FROM whatsapp_outbox
   WHERE (status = 'sent' AND updated_at < now() - interval '7 days')
      OR (status = 'dead' AND updated_at < now() - interval '90 days');
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END;
$$;

-- Inbox rows that qualify for the stuck notice and do not already have a
-- {message_id}:stuck group. Returns ids only. 2a logs the count; 2b inserts
-- the notice as the sender, under RLS, and sends it.
CREATE OR REPLACE FUNCTION claim_stuck_notices(p_limit integer)
RETURNS TABLE (message_id text, sender_id text)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT i.message_id, i.sender_id
    FROM whatsapp_inbox i
   WHERE i.status = 'dead'
     AND i.last_error IN ('stuck_timeout', 'attempts_exhausted')
     AND NOT EXISTS (
       SELECT 1
         FROM whatsapp_outbox o
        WHERE o.base_key = i.message_id || ':stuck'
     )
   ORDER BY i.updated_at
   LIMIT GREATEST(COALESCE(p_limit, 1), 1);
$$;

REVOKE ALL ON FUNCTION outbox_attempt_budget(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION whatsapp_outbox_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION release_outbox_lease(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION reclaim_stale_outbox() FROM PUBLIC;
REVOKE ALL ON FUNCTION purge_whatsapp_outbox() FROM PUBLIC;
REVOKE ALL ON FUNCTION claim_stuck_notices(integer) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION outbox_attempt_budget(text) TO scholaragent_app;
GRANT EXECUTE ON FUNCTION whatsapp_outbox_guard() TO scholaragent_app;

GRANT EXECUTE ON FUNCTION release_outbox_lease(text) TO scholaragent_runtime;
GRANT EXECUTE ON FUNCTION reclaim_stale_outbox() TO scholaragent_runtime;
GRANT EXECUTE ON FUNCTION purge_whatsapp_outbox() TO scholaragent_runtime;
GRANT EXECUTE ON FUNCTION claim_stuck_notices(integer) TO scholaragent_runtime;
GRANT EXECUTE ON FUNCTION reclaim_stale_inbox() TO scholaragent_runtime;

REVOKE ALL ON FUNCTION outbox_attempt_budget(text) FROM scholaragent_runtime;
REVOKE ALL ON FUNCTION release_outbox_lease(text) FROM scholaragent_app;
REVOKE ALL ON FUNCTION reclaim_stale_outbox() FROM scholaragent_app;
REVOKE ALL ON FUNCTION purge_whatsapp_outbox() FROM scholaragent_app;
REVOKE ALL ON FUNCTION claim_stuck_notices(integer) FROM scholaragent_app;
REVOKE ALL ON FUNCTION reclaim_stale_inbox() FROM scholaragent_app;

REVOKE ALL ON TABLE whatsapp_outbox FROM PUBLIC, scholaragent_app, scholaragent_runtime;
GRANT SELECT, INSERT, UPDATE ON TABLE whatsapp_outbox TO scholaragent_app;
REVOKE DELETE ON TABLE whatsapp_outbox FROM scholaragent_app;

REVOKE ALL ON TABLE whatsapp_inbox_limits FROM PUBLIC, scholaragent_app, scholaragent_runtime;

DO $$
DECLARE
  forced boolean;
BEGIN
  SELECT c.relrowsecurity AND c.relforcerowsecurity INTO forced
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relname = 'whatsapp_outbox';

  IF NOT COALESCE(forced, false) THEN
    RAISE EXCEPTION 'FORCE ROW LEVEL SECURITY is not active on whatsapp_outbox.';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_roles r ON r.oid = c.relowner
     WHERE n.nspname = 'public'
       AND c.relname = 'whatsapp_outbox'
       AND r.rolname = 'scholaragent_migrator'
  ) THEN
    RAISE EXCEPTION 'whatsapp_outbox must be owned by scholaragent_migrator.';
  END IF;

  IF NOT has_table_privilege('scholaragent_app', 'whatsapp_outbox', 'SELECT')
     OR NOT has_table_privilege('scholaragent_app', 'whatsapp_outbox', 'INSERT')
     OR NOT has_table_privilege('scholaragent_app', 'whatsapp_outbox', 'UPDATE') THEN
    RAISE EXCEPTION 'scholaragent_app must SELECT, INSERT, and UPDATE whatsapp_outbox.';
  END IF;

  IF has_table_privilege('scholaragent_app', 'whatsapp_outbox', 'DELETE') THEN
    RAISE EXCEPTION 'scholaragent_app must not DELETE whatsapp_outbox.';
  END IF;

  IF has_table_privilege('scholaragent_runtime', 'whatsapp_outbox', 'SELECT')
     OR has_table_privilege('scholaragent_runtime', 'whatsapp_outbox', 'INSERT')
     OR has_table_privilege('scholaragent_runtime', 'whatsapp_outbox', 'UPDATE')
     OR has_table_privilege('scholaragent_runtime', 'whatsapp_outbox', 'DELETE') THEN
    RAISE EXCEPTION 'scholaragent_runtime must not have table DML on whatsapp_outbox.';
  END IF;

  IF has_function_privilege('scholaragent_app', 'reclaim_stale_outbox()', 'EXECUTE')
     OR has_function_privilege('scholaragent_app', 'release_outbox_lease(text)', 'EXECUTE')
     OR has_function_privilege('scholaragent_app', 'purge_whatsapp_outbox()', 'EXECUTE')
     OR has_function_privilege('scholaragent_app', 'claim_stuck_notices(integer)', 'EXECUTE')
     OR has_function_privilege('scholaragent_app', 'reclaim_stale_inbox()', 'EXECUTE') THEN
    RAISE EXCEPTION 'scholaragent_app must not EXECUTE outbox or inbox recovery functions.';
  END IF;

  IF NOT has_function_privilege('scholaragent_runtime', 'reclaim_stale_outbox()', 'EXECUTE')
     OR NOT has_function_privilege('scholaragent_runtime', 'release_outbox_lease(text)', 'EXECUTE')
     OR NOT has_function_privilege('scholaragent_runtime', 'purge_whatsapp_outbox()', 'EXECUTE')
     OR NOT has_function_privilege('scholaragent_runtime', 'claim_stuck_notices(integer)', 'EXECUTE')
     OR NOT has_function_privilege('scholaragent_runtime', 'reclaim_stale_inbox()', 'EXECUTE') THEN
    RAISE EXCEPTION 'scholaragent_runtime must EXECUTE the outbox recovery functions.';
  END IF;

  IF NOT has_function_privilege('scholaragent_app', 'whatsapp_outbox_guard()', 'EXECUTE')
     OR NOT has_function_privilege('scholaragent_app', 'outbox_attempt_budget(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'scholaragent_app must EXECUTE the outbox guard and budget lookup.';
  END IF;

  IF has_function_privilege('scholaragent_runtime', 'outbox_attempt_budget(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'scholaragent_runtime must not EXECUTE outbox_attempt_budget.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
     WHERE tgname = 'whatsapp_outbox_guard' AND tgenabled = 'O'
  ) THEN
    RAISE EXCEPTION 'whatsapp_outbox_guard is missing or disabled.';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'whatsapp_inbox_limits'
       AND column_name = 'chat_attempt_budget'
  ) OR NOT EXISTS (
    SELECT 1
      FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'whatsapp_inbox_limits'
       AND column_name = 'document_attempt_budget'
  ) THEN
    RAISE EXCEPTION 'whatsapp_inbox_limits is missing attempt-budget columns.';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM whatsapp_inbox_limits
     WHERE singleton
       AND chat_attempt_budget BETWEEN 1 AND 50
       AND document_attempt_budget BETWEEN 1 AND 50
  ) THEN
    RAISE EXCEPTION 'whatsapp_inbox_limits attempt budgets are missing.';
  END IF;

  IF has_table_privilege('scholaragent_app', 'whatsapp_inbox_limits', 'SELECT')
     OR has_table_privilege('scholaragent_runtime', 'whatsapp_inbox_limits', 'SELECT') THEN
    RAISE EXCEPTION 'app and runtime must not read whatsapp_inbox_limits.';
  END IF;
END
$$;

INSERT INTO schema_migrations (version) VALUES ('007_whatsapp_outbox')
  ON CONFLICT (version) DO NOTHING;

RESET ROLE;
