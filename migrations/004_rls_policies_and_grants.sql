-- =============================================================================
-- ScholarAgent — 004 RLS Policies & Table Grants
--
-- ENABLE + FORCE ROW LEVEL SECURITY on every table that holds tier- or
-- sender-sensitive rows. FORCE applies policies to the table owner as well;
-- the runtime pool never connects as owner, and SET LOCAL ROLE scholaragent_app
-- is what makes policies evaluate for application traffic.
--
-- Session GUCs (SET LOCAL / set_config(..., true) inside a transaction):
--   app.user_permission_level  — integer 0..3 as text
--   app.sender_id              — E.164 phone; own-history path
--
-- Integer GUC reads always go through
--   nullif(current_setting('app.user_permission_level', true), '')::integer
-- so a pooled connection that returns '' after the first transaction denies
-- rather than raising SQLSTATE 22P02.
-- =============================================================================

SET ROLE scholaragent_migrator;

-- =============================================================================
-- 1. ENABLE + FORCE
-- =============================================================================

ALTER TABLE knowledge_base ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge_base FORCE ROW LEVEL SECURITY;

ALTER TABLE ingested_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE ingested_documents FORCE ROW LEVEL SECURITY;

ALTER TABLE chat_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE chat_history FORCE ROW LEVEL SECURITY;

ALTER TABLE user_memories ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_memories FORCE ROW LEVEL SECURITY;

-- users, audit_logs, knowledge_gaps, schema_migrations: no RLS. Access is
-- table-level GRANT/REVOKE only.

-- =============================================================================
-- 2. Policies — knowledge_base
-- =============================================================================

DROP POLICY IF EXISTS rls_knowledge_access ON knowledge_base;
CREATE POLICY rls_knowledge_access ON knowledge_base
  FOR SELECT
  USING (
    classification_level >= nullif(current_setting('app.user_permission_level', true), '')::integer
  );

DROP POLICY IF EXISTS rls_knowledge_base_insert ON knowledge_base;
CREATE POLICY rls_knowledge_base_insert ON knowledge_base
  FOR INSERT
  WITH CHECK (
    nullif(current_setting('app.user_permission_level', true), '')::integer IN (0, 1)
    AND classification_level >= nullif(current_setting('app.user_permission_level', true), '')::integer
  );

DROP POLICY IF EXISTS rls_knowledge_base_update ON knowledge_base;
CREATE POLICY rls_knowledge_base_update ON knowledge_base
  FOR UPDATE
  USING (
    nullif(current_setting('app.user_permission_level', true), '')::integer IN (0, 1)
  )
  WITH CHECK (
    nullif(current_setting('app.user_permission_level', true), '')::integer IN (0, 1)
    AND classification_level >= nullif(current_setting('app.user_permission_level', true), '')::integer
  );

DROP POLICY IF EXISTS rls_knowledge_base_delete ON knowledge_base;
CREATE POLICY rls_knowledge_base_delete ON knowledge_base
  FOR DELETE
  USING (
    nullif(current_setting('app.user_permission_level', true), '')::integer IN (0, 1)
  );

-- =============================================================================
-- 3. Policies — ingested_documents
-- =============================================================================

DROP POLICY IF EXISTS rls_ingested_documents_select ON ingested_documents;
CREATE POLICY rls_ingested_documents_select ON ingested_documents
  FOR SELECT
  USING (
    classification_level >= nullif(current_setting('app.user_permission_level', true), '')::integer
  );

DROP POLICY IF EXISTS rls_ingested_documents_insert ON ingested_documents;
CREATE POLICY rls_ingested_documents_insert ON ingested_documents
  FOR INSERT
  WITH CHECK (
    nullif(current_setting('app.user_permission_level', true), '')::integer IN (0, 1)
    AND classification_level >= nullif(current_setting('app.user_permission_level', true), '')::integer
  );

DROP POLICY IF EXISTS rls_ingested_documents_update ON ingested_documents;
CREATE POLICY rls_ingested_documents_update ON ingested_documents
  FOR UPDATE
  USING (
    nullif(current_setting('app.user_permission_level', true), '')::integer IN (0, 1)
  )
  WITH CHECK (
    nullif(current_setting('app.user_permission_level', true), '')::integer IN (0, 1)
    AND classification_level >= nullif(current_setting('app.user_permission_level', true), '')::integer
  );

DROP POLICY IF EXISTS rls_ingested_documents_delete ON ingested_documents;
CREATE POLICY rls_ingested_documents_delete ON ingested_documents
  FOR DELETE
  USING (
    nullif(current_setting('app.user_permission_level', true), '')::integer IN (0, 1)
  );

-- =============================================================================
-- 4. Policies — chat_history
-- =============================================================================
-- SELECT:
--   * own rows when app.sender_id is set (volunteer path);
--   * L0 reads every row (staff reports / history Q&A);
--   * L0/L1 may read rows whose sender is L2 or L3 (adminHistory.ts).
-- L2/L3 with only a permission GUC cannot read a peer's transcript.
-- INSERT: only the sender identified by app.sender_id.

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

DROP POLICY IF EXISTS rls_chat_history_insert ON chat_history;
CREATE POLICY rls_chat_history_insert ON chat_history
  FOR INSERT
  WITH CHECK (
    nullif(current_setting('app.sender_id', true), '') IS NOT NULL
    AND sender_id = current_setting('app.sender_id', true)
  );

-- =============================================================================
-- 5. Policies — user_memories
-- =============================================================================
-- SELECT: own row, or L0 (admin reports). L1/L2/L3 cannot read another sender.
-- INSERT/UPDATE: strictly the owning sender.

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

DROP POLICY IF EXISTS rls_user_memories_insert ON user_memories;
CREATE POLICY rls_user_memories_insert ON user_memories
  FOR INSERT
  WITH CHECK (
    nullif(current_setting('app.sender_id', true), '') IS NOT NULL
    AND sender_id = current_setting('app.sender_id', true)
  );

DROP POLICY IF EXISTS rls_user_memories_update ON user_memories;
CREATE POLICY rls_user_memories_update ON user_memories
  FOR UPDATE
  USING (
    nullif(current_setting('app.sender_id', true), '') IS NOT NULL
    AND sender_id = current_setting('app.sender_id', true)
  )
  WITH CHECK (
    nullif(current_setting('app.sender_id', true), '') IS NOT NULL
    AND sender_id = current_setting('app.sender_id', true)
  );

-- =============================================================================
-- 6. Explicit table grants
-- =============================================================================
-- Start from a known state: revoke default-privilege leftovers, then grant
-- the least privilege each identity actually needs.

REVOKE ALL ON TABLE
    knowledge_base,
    ingested_documents,
    chat_history,
    user_memories,
    audit_logs,
    knowledge_gaps,
    users,
    schema_migrations
  FROM scholaragent_app, scholaragent_runtime;

GRANT SELECT, INSERT, UPDATE, DELETE ON knowledge_base TO scholaragent_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ingested_documents TO scholaragent_app;
GRANT SELECT, INSERT ON chat_history TO scholaragent_app;
GRANT SELECT, INSERT, UPDATE ON user_memories TO scholaragent_app;
GRANT SELECT, INSERT ON audit_logs TO scholaragent_app;
GRANT INSERT ON knowledge_gaps TO scholaragent_app;
GRANT SELECT ON users TO scholaragent_app;
GRANT SELECT ON schema_migrations TO scholaragent_app;

-- Registry writes stay on the runtime connecting role, never on scholaragent_app.
-- The management hierarchy is enforced inside the SQL
-- (DELETE … WHERE permission_level > requester), not by a prior read.
GRANT SELECT, INSERT, UPDATE, DELETE ON users TO scholaragent_runtime;

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO scholaragent_app;

-- Belt-and-braces in case ALTER DEFAULT PRIVILEGES re-granted these.
REVOKE INSERT, UPDATE, DELETE ON users FROM scholaragent_app;
REVOKE SELECT, UPDATE, DELETE ON knowledge_gaps FROM scholaragent_app;
REVOKE UPDATE, DELETE ON audit_logs FROM scholaragent_app;
REVOKE DELETE ON user_memories FROM scholaragent_app;
REVOKE INSERT, UPDATE, DELETE ON schema_migrations FROM scholaragent_app;

-- =============================================================================
-- 7. Self-check
-- =============================================================================

DO $$
DECLARE
  bad_role   text;
  unforced   text;
  wrong_owner text;
BEGIN
  SELECT rolname INTO bad_role
    FROM pg_roles
   WHERE rolname IN ('scholaragent_app', 'scholaragent_runtime')
     AND (rolsuper OR rolbypassrls);

  IF bad_role IS NOT NULL THEN
    RAISE EXCEPTION
      '% holds SUPERUSER or BYPASSRLS; RLS would not be enforced.', bad_role;
  END IF;

  SELECT string_agg(c.relname, ', ') INTO unforced
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public'
     AND c.relname IN ('knowledge_base', 'ingested_documents', 'chat_history', 'user_memories')
     AND NOT (c.relrowsecurity AND c.relforcerowsecurity);

  IF unforced IS NOT NULL THEN
    RAISE EXCEPTION 'FORCE ROW LEVEL SECURITY is not active on: %', unforced;
  END IF;

  SELECT string_agg(c.relname, ', ') INTO wrong_owner
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_roles r ON r.oid = c.relowner
   WHERE n.nspname = 'public'
     AND c.relkind = 'r'
     AND c.relname IN (
       'knowledge_base', 'ingested_documents', 'users', 'chat_history',
       'user_memories', 'audit_logs', 'knowledge_gaps', 'schema_migrations'
     )
     AND r.rolname <> 'scholaragent_migrator';

  IF wrong_owner IS NOT NULL THEN
    RAISE EXCEPTION 'tables not owned by scholaragent_migrator: %', wrong_owner;
  END IF;

  IF has_table_privilege('scholaragent_app', 'users', 'INSERT')
     OR has_table_privilege('scholaragent_app', 'users', 'UPDATE')
     OR has_table_privilege('scholaragent_app', 'users', 'DELETE') THEN
    RAISE EXCEPTION 'scholaragent_app must not write users.';
  END IF;

  IF NOT has_table_privilege('scholaragent_runtime', 'users', 'INSERT')
     OR NOT has_table_privilege('scholaragent_runtime', 'users', 'DELETE') THEN
    RAISE EXCEPTION 'scholaragent_runtime must be able to write users.';
  END IF;

  IF has_table_privilege('scholaragent_app', 'knowledge_gaps', 'SELECT') THEN
    RAISE EXCEPTION 'scholaragent_app must not SELECT knowledge_gaps.';
  END IF;

  IF NOT has_table_privilege('scholaragent_app', 'knowledge_gaps', 'INSERT') THEN
    RAISE EXCEPTION 'scholaragent_app must be able to INSERT knowledge_gaps.';
  END IF;

  IF NOT pg_has_role('scholaragent_runtime', 'scholaragent_app', 'member') THEN
    RAISE EXCEPTION
      'scholaragent_runtime is not a member of scholaragent_app; SET LOCAL ROLE would fail.';
  END IF;
END
$$;

INSERT INTO schema_migrations (version) VALUES ('004_rls_policies_and_grants')
  ON CONFLICT (version) DO NOTHING;

RESET ROLE;
