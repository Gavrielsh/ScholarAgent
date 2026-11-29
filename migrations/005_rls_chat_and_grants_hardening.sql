-- =============================================================================
-- ScholarAgent — 005 Chat/memory RLS hardening & knowledge_gaps grants
--
-- Idempotent re-assert of Wave 2 policy: L2/L3 cannot read a peer's
-- chat_history or user_memories. L0 still reads both tables; L1 still reads
-- L2/L3 chat_history for staff reports. scholaragent_app keeps INSERT-only
-- on knowledge_gaps (no SELECT) until a reporting layer exists.
--
-- Safe to apply on a database that already stamped 004.
-- =============================================================================

SET ROLE scholaragent_migrator;

DROP POLICY IF EXISTS rls_chat_history_select ON chat_history;
CREATE POLICY rls_chat_history_select ON chat_history
  FOR SELECT
  USING (
    (
      nullif(current_setting('app.sender_id', true), '') IS NOT NULL
      AND sender_id = current_setting('app.sender_id', true)
    )
    OR current_setting('app.user_permission_level', true) = '0'
    OR (
      current_setting('app.user_permission_level', true) IN ('0', '1')
      AND EXISTS (
        SELECT 1 FROM users u
         WHERE u.phone_number = chat_history.sender_id
           AND u.permission_level = ANY(ARRAY[2, 3])
      )
    )
  );

DROP POLICY IF EXISTS rls_user_memories_select ON user_memories;
CREATE POLICY rls_user_memories_select ON user_memories
  FOR SELECT
  USING (
    (
      nullif(current_setting('app.sender_id', true), '') IS NOT NULL
      AND sender_id = current_setting('app.sender_id', true)
    )
    OR current_setting('app.user_permission_level', true) = '0'
  );

GRANT INSERT ON knowledge_gaps TO scholaragent_app;
REVOKE SELECT, UPDATE, DELETE ON knowledge_gaps FROM scholaragent_app;

DO $$
BEGIN
  IF has_table_privilege('scholaragent_app', 'knowledge_gaps', 'SELECT') THEN
    RAISE EXCEPTION 'scholaragent_app must not SELECT knowledge_gaps.';
  END IF;

  IF NOT has_table_privilege('scholaragent_app', 'knowledge_gaps', 'INSERT') THEN
    RAISE EXCEPTION 'scholaragent_app must be able to INSERT knowledge_gaps.';
  END IF;

  IF NOT (SELECT relrowsecurity AND relforcerowsecurity
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relname = 'chat_history') THEN
    RAISE EXCEPTION 'FORCE ROW LEVEL SECURITY is not active on chat_history.';
  END IF;

  IF NOT (SELECT relrowsecurity AND relforcerowsecurity
            FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relname = 'user_memories') THEN
    RAISE EXCEPTION 'FORCE ROW LEVEL SECURITY is not active on user_memories.';
  END IF;
END
$$;

INSERT INTO schema_migrations (version) VALUES ('005_rls_chat_and_grants_hardening')
  ON CONFLICT (version) DO NOTHING;

RESET ROLE;
