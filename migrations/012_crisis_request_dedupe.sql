-- =============================================================================
-- ScholarAgent — 012 Crisis receipts deduplicate by request only
--
-- 011 allowed one non-resolved crisis row per requester. Nothing in the live
-- path resolves a row, so after a user's first distress handoff every later
-- one was treated as a duplicate and no manager was alerted. A receipt is now
-- unique per inbound message (request_id) only.
--
-- The overdue fallback sweep is gone, so ack_deadline_at is no longer written.
-- Existing rows keep their values. RLS, grants, and the status CHECK are
-- unchanged. 011 is not edited: its checksum is recorded wherever it ran.
-- =============================================================================

SET ROLE scholaragent_migrator;

DROP INDEX IF EXISTS crisis_escalations_open_requester_key;

ALTER TABLE crisis_escalations ALTER COLUMN ack_deadline_at DROP NOT NULL;

-- =============================================================================
-- Self-check
-- =============================================================================

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_indexes
     WHERE schemaname = 'public' AND indexname = 'crisis_escalations_open_requester_key'
  ) THEN
    RAISE EXCEPTION 'crisis_escalations_open_requester_key still exists.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes
     WHERE schemaname = 'public' AND indexname = 'crisis_escalations_request_id_key'
  ) THEN
    RAISE EXCEPTION 'crisis_escalations_request_id_key is missing.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname = 'crisis_escalations'
       AND c.relrowsecurity AND c.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'FORCE ROW LEVEL SECURITY is not active on crisis_escalations.';
  END IF;
END
$$;

INSERT INTO schema_migrations (version) VALUES ('012_crisis_request_dedupe')
  ON CONFLICT (version) DO NOTHING;

RESET ROLE;
