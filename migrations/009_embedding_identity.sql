-- =============================================================================
-- ScholarAgent — 009 Embedding identity
--
-- knowledge_base.embedding is vector(768). That type checks the length, not
-- which model produced the numbers. A later Gemini model, or the mock
-- provider, can occupy the same column and be ranked as if it were the same
-- space. This migration records the space on each row.
--
-- Existing non-null embeddings are stamped legacy:unversioned:768. Retrieval
-- does not treat that label as the current model, so those rows drop out of
-- the dense leg until scripts/reconcile_documents.ts --reembed-stale rewrites
-- them. Parents and other rows with a null embedding stay unlabeled.
--
-- 001–008 are unchanged. The table GRANT in 004 already covers columns added
-- later, and the policies key off classification_level, so no new grant or
-- policy is required. The check below is what keeps a searchable row from
-- being stored without an identity.
-- =============================================================================

SET ROLE scholaragent_migrator;

ALTER TABLE knowledge_base
  ADD COLUMN IF NOT EXISTS embedding_model TEXT,
  ADD COLUMN IF NOT EXISTS embedding_dimensions INTEGER;

-- One-time label. Not the current model: dense search must not mix these
-- vectors with anything embedded after this migration.
UPDATE knowledge_base
   SET embedding_model = 'legacy:unversioned:768',
       embedding_dimensions = 768
 WHERE embedding IS NOT NULL
   AND embedding_model IS NULL;

ALTER TABLE knowledge_base
  DROP CONSTRAINT IF EXISTS knowledge_base_embedding_identity_check;

ALTER TABLE knowledge_base
  ADD CONSTRAINT knowledge_base_embedding_identity_check
  CHECK (
    (
      embedding IS NULL
      AND embedding_model IS NULL
      AND embedding_dimensions IS NULL
    )
    OR (
      embedding IS NOT NULL
      AND embedding_model IS NOT NULL
      AND embedding_model ~ '^[a-z0-9_.:-]{1,128}$'
      AND embedding_dimensions = 768
    )
  );

CREATE INDEX IF NOT EXISTS knowledge_base_embedding_model_idx
  ON knowledge_base (embedding_model)
  WHERE embedding IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'knowledge_base_embedding_identity_check'
      AND conrelid = 'public.knowledge_base'::regclass
  ) THEN
    RAISE EXCEPTION 'knowledge_base embedding identity constraint is missing.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM knowledge_base
    WHERE embedding IS NOT NULL
      AND (
        embedding_model IS NULL
        OR embedding_dimensions IS DISTINCT FROM 768
      )
  ) THEN
    RAISE EXCEPTION 'searchable knowledge_base rows are missing an embedding identity.';
  END IF;
END
$$;

INSERT INTO schema_migrations (version) VALUES ('009_embedding_identity')
  ON CONFLICT (version) DO NOTHING;

RESET ROLE;
