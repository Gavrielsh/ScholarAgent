-- =============================================================================
-- ScholarAgent — 011 Approval receipts and crisis escalations
--
-- Operational state for the tool registry. Rows survive a worker restart.
-- They do not hold a phone, a display name, or message text: the binding is a
-- SHA-256 of the parsed input, and the person is users.id.
--
-- scholaragent_app reaches the rows only inside a transaction that has set
-- app.user_id and app.user_permission_level, then SET LOCAL ROLE. Runtime has
-- no table DML. Corpus RLS is unchanged.
-- =============================================================================

SET ROLE scholaragent_migrator;

CREATE TABLE IF NOT EXISTS approval_records (
  approval_id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  status                      TEXT NOT NULL
                                CONSTRAINT approval_records_status_check
                                CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'consumed')),
  tool_name                   TEXT NOT NULL
                                CONSTRAINT approval_records_tool_name_check
                                CHECK (tool_name IN ('manage_user', 'ingest_document')),
  input_hash                  TEXT NOT NULL
                                CONSTRAINT approval_records_input_hash_check
                                CHECK (input_hash ~ '^[0-9a-f]{64}$'),
  requester_user_id           UUID NOT NULL,
  requester_permission_level  INTEGER NOT NULL
                                CONSTRAINT approval_records_requester_level_check
                                CHECK (requester_permission_level BETWEEN 0 AND 3),
  approver_user_id            UUID,
  approver_permission_level   INTEGER
                                CONSTRAINT approval_records_approver_level_check
                                CHECK (approver_permission_level IS NULL OR approver_permission_level = 0),
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at                  TIMESTAMPTZ NOT NULL,
  decided_at                  TIMESTAMPTZ,
  consumed_at                 TIMESTAMPTZ,
  CONSTRAINT approval_records_approver_distinct_check
    CHECK (approver_user_id IS NULL OR approver_user_id <> requester_user_id)
);

CREATE INDEX IF NOT EXISTS approval_records_requester_idx
  ON approval_records (requester_user_id, status);

CREATE TABLE IF NOT EXISTS crisis_escalations (
  escalation_id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  requester_user_id           UUID NOT NULL,
  requester_permission_level  INTEGER NOT NULL
                                CONSTRAINT crisis_escalations_requester_level_check
                                CHECK (requester_permission_level BETWEEN 0 AND 3),
  request_id                  TEXT NOT NULL
                                CONSTRAINT crisis_escalations_request_id_check
                                CHECK (request_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  reason                      TEXT NOT NULL
                                CONSTRAINT crisis_escalations_reason_check
                                CHECK (reason = 'distress'),
  status                      TEXT NOT NULL
                                CONSTRAINT crisis_escalations_status_check
                                CHECK (status IN ('open', 'acknowledged', 'escalated_fallback', 'resolved')),
  opened_at                   TIMESTAMPTZ NOT NULL DEFAULT now(),
  ack_deadline_at             TIMESTAMPTZ NOT NULL,
  acknowledged_at             TIMESTAMPTZ,
  fallback_at                 TIMESTAMPTZ,
  fallback_notified_at        TIMESTAMPTZ,
  resolved_at                 TIMESTAMPTZ,
  responder_permission_level  INTEGER
                                CONSTRAINT crisis_escalations_responder_level_check
                                CHECK (
                                  responder_permission_level IS NULL
                                  OR responder_permission_level IN (0, 1)
                                )
);

CREATE UNIQUE INDEX IF NOT EXISTS crisis_escalations_request_id_key
  ON crisis_escalations (request_id);

CREATE UNIQUE INDEX IF NOT EXISTS crisis_escalations_open_requester_key
  ON crisis_escalations (requester_user_id)
  WHERE status <> 'resolved';

ALTER TABLE approval_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE approval_records FORCE ROW LEVEL SECURITY;
ALTER TABLE crisis_escalations ENABLE ROW LEVEL SECURITY;
ALTER TABLE crisis_escalations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS approval_records_insert ON approval_records;
CREATE POLICY approval_records_insert ON approval_records
  FOR INSERT
  WITH CHECK (
    status = 'pending'
    AND requester_user_id = nullif(current_setting('app.user_id', true), '')::uuid
    AND requester_permission_level = nullif(current_setting('app.user_permission_level', true), '')::integer
  );

DROP POLICY IF EXISTS approval_records_select ON approval_records;
CREATE POLICY approval_records_select ON approval_records
  FOR SELECT
  USING (
    requester_user_id = nullif(current_setting('app.user_id', true), '')::uuid
    OR nullif(current_setting('app.user_permission_level', true), '')::integer = 0
  );

DROP POLICY IF EXISTS approval_records_update ON approval_records;
CREATE POLICY approval_records_update ON approval_records
  FOR UPDATE
  USING (
    requester_user_id = nullif(current_setting('app.user_id', true), '')::uuid
    OR nullif(current_setting('app.user_permission_level', true), '')::integer = 0
  )
  WITH CHECK (
    (
      nullif(current_setting('app.user_permission_level', true), '')::integer = 0
      AND status IN ('approved', 'denied', 'expired')
    )
    OR (
      requester_user_id = nullif(current_setting('app.user_id', true), '')::uuid
      AND status IN ('consumed', 'expired')
    )
  );

DROP POLICY IF EXISTS crisis_escalations_insert ON crisis_escalations;
CREATE POLICY crisis_escalations_insert ON crisis_escalations
  FOR INSERT
  WITH CHECK (
    status = 'open'
    AND reason = 'distress'
    AND requester_user_id = nullif(current_setting('app.user_id', true), '')::uuid
    AND requester_permission_level = nullif(current_setting('app.user_permission_level', true), '')::integer
  );

DROP POLICY IF EXISTS crisis_escalations_select ON crisis_escalations;
CREATE POLICY crisis_escalations_select ON crisis_escalations
  FOR SELECT
  USING (
    requester_user_id = nullif(current_setting('app.user_id', true), '')::uuid
    OR nullif(current_setting('app.user_permission_level', true), '')::integer <= 1
  );

DROP POLICY IF EXISTS crisis_escalations_update ON crisis_escalations;
CREATE POLICY crisis_escalations_update ON crisis_escalations
  FOR UPDATE
  USING (
    nullif(current_setting('app.user_permission_level', true), '')::integer <= 1
  )
  WITH CHECK (
    nullif(current_setting('app.user_permission_level', true), '')::integer <= 1
    AND status IN ('acknowledged', 'escalated_fallback', 'resolved')
  );

REVOKE ALL ON TABLE approval_records FROM scholaragent_app, scholaragent_runtime;
REVOKE ALL ON TABLE crisis_escalations FROM scholaragent_app, scholaragent_runtime;

GRANT SELECT, INSERT, UPDATE ON TABLE approval_records TO scholaragent_app;
GRANT SELECT, INSERT, UPDATE ON TABLE crisis_escalations TO scholaragent_app;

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
   WHERE n.nspname = 'public' AND c.relname = 'approval_records';
  IF NOT COALESCE(forced, false) THEN
    RAISE EXCEPTION 'FORCE ROW LEVEL SECURITY is not active on approval_records.';
  END IF;

  SELECT c.relrowsecurity AND c.relforcerowsecurity INTO forced
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relname = 'crisis_escalations';
  IF NOT COALESCE(forced, false) THEN
    RAISE EXCEPTION 'FORCE ROW LEVEL SECURITY is not active on crisis_escalations.';
  END IF;

  IF NOT has_table_privilege('scholaragent_app', 'approval_records', 'SELECT')
     OR NOT has_table_privilege('scholaragent_app', 'approval_records', 'INSERT')
     OR NOT has_table_privilege('scholaragent_app', 'approval_records', 'UPDATE')
     OR has_table_privilege('scholaragent_app', 'approval_records', 'DELETE') THEN
    RAISE EXCEPTION 'scholaragent_app privileges on approval_records are wrong.';
  END IF;

  IF NOT has_table_privilege('scholaragent_app', 'crisis_escalations', 'SELECT')
     OR NOT has_table_privilege('scholaragent_app', 'crisis_escalations', 'INSERT')
     OR NOT has_table_privilege('scholaragent_app', 'crisis_escalations', 'UPDATE')
     OR has_table_privilege('scholaragent_app', 'crisis_escalations', 'DELETE') THEN
    RAISE EXCEPTION 'scholaragent_app privileges on crisis_escalations are wrong.';
  END IF;

  IF has_table_privilege('scholaragent_runtime', 'approval_records', 'SELECT')
     OR has_table_privilege('scholaragent_runtime', 'approval_records', 'INSERT')
     OR has_table_privilege('scholaragent_runtime', 'approval_records', 'UPDATE')
     OR has_table_privilege('scholaragent_runtime', 'approval_records', 'DELETE')
     OR has_table_privilege('scholaragent_runtime', 'crisis_escalations', 'SELECT')
     OR has_table_privilege('scholaragent_runtime', 'crisis_escalations', 'INSERT')
     OR has_table_privilege('scholaragent_runtime', 'crisis_escalations', 'UPDATE')
     OR has_table_privilege('scholaragent_runtime', 'crisis_escalations', 'DELETE') THEN
    RAISE EXCEPTION 'scholaragent_runtime must not have DML on agent operation tables.';
  END IF;
END
$$;

INSERT INTO schema_migrations (version) VALUES ('011_agent_operations')
  ON CONFLICT (version) DO NOTHING;

RESET ROLE;
