-- =============================================================================
-- ScholarAgent — 002 Corpus & Retrieval
--
-- ingested_documents (one row per logical document) and knowledge_base (one
-- row per embedded chunk, including parent/child columns). Hybrid retrieval
-- SQL lives in lib/core/db.ts; the only SQL-side retrieval helper here is the
-- cascade that retracts chunks when a registry row is deleted.
--
-- Classification integers: 0 = most privileged (Admin), 3 = least (Volunteer).
-- Embeddings are Gemini text-embedding-004: 768 dimensions, cosine, HNSW.
-- Full-text uses `simple` so mixed Hebrew/Latin corpora are tokenised without
-- English-centric stemming.
-- =============================================================================

SET ROLE scholaragent_migrator;

-- =============================================================================
-- knowledge_base
-- =============================================================================

CREATE TABLE IF NOT EXISTS knowledge_base (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  content              TEXT NOT NULL,
  metadata             JSONB,
  classification_level INTEGER NOT NULL DEFAULT 3
                         CONSTRAINT knowledge_base_classification_level_check
                         CHECK (classification_level BETWEEN 0 AND 3),
  embedding            vector(768),
  -- Parent/child ("small-to-big"): children are searched, parents are returned
  -- for generation. Same classification_level on both, written in one transaction.
  parent_id            UUID REFERENCES knowledge_base(id) ON DELETE CASCADE,
  is_parent            BOOLEAN NOT NULL DEFAULT false,
  content_tsv          tsvector GENERATED ALWAYS AS (
                         to_tsvector('simple', coalesce(content, ''))
                       ) STORED,
  created_at           TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS knowledge_base_embedding_hnsw_idx
  ON knowledge_base
  USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

CREATE INDEX IF NOT EXISTS knowledge_base_content_tsv_gin_idx
  ON knowledge_base
  USING gin (content_tsv);

CREATE INDEX IF NOT EXISTS knowledge_base_classification_idx
  ON knowledge_base (classification_level);

CREATE INDEX IF NOT EXISTS knowledge_base_document_id_idx
  ON knowledge_base ((metadata->>'document_id'));

CREATE INDEX IF NOT EXISTS knowledge_base_parent_id_idx
  ON knowledge_base (parent_id)
  WHERE parent_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS knowledge_base_is_parent_idx
  ON knowledge_base (is_parent)
  WHERE is_parent = false;

-- =============================================================================
-- ingested_documents
-- =============================================================================

CREATE TABLE IF NOT EXISTS ingested_documents (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source               TEXT NOT NULL DEFAULT 'whatsapp',
  filename             TEXT NOT NULL,
  mime_type            TEXT NOT NULL,
  size_bytes           BIGINT,
  sha256               TEXT,
  external_media_id    TEXT,
  external_message_id  TEXT,
  uploaded_by_user_id  TEXT NOT NULL,
  uploaded_by_phone    TEXT,
  classification_level INTEGER NOT NULL DEFAULT 3
                         CONSTRAINT ingested_documents_classification_level_check
                         CHECK (classification_level BETWEEN 0 AND 3),
  chunk_count          INTEGER NOT NULL DEFAULT 0,
  status               TEXT NOT NULL DEFAULT 'ingested',
  metadata             JSONB,
  created_at           TIMESTAMPTZ DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS ingested_documents_external_message_id_key
  ON ingested_documents (external_message_id)
  WHERE external_message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS ingested_documents_uploaded_by_idx
  ON ingested_documents (uploaded_by_user_id);

CREATE INDEX IF NOT EXISTS ingested_documents_created_at_idx
  ON ingested_documents (created_at DESC);

-- =============================================================================
-- Cascade: deleting a registry row retracts its chunks
-- =============================================================================
-- ingested_documents.id and knowledge_base.metadata->>'document_id' hold the
-- same value, but a JSONB key cannot carry a foreign key.
--
-- SECURITY DEFINER + pinned search_path: the function runs as the migrator
-- (BYPASSRLS) so FORCE RLS on knowledge_base cannot leave orphaned chunks.
-- set_config to tier 0 remains as defense in depth if the owner flags change.

CREATE OR REPLACE FUNCTION delete_knowledge_chunks_for_document()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM set_config('app.user_permission_level', '0', true);
  DELETE FROM knowledge_base
   WHERE metadata->>'document_id' = OLD.id::text;
  RETURN NULL;
END;
$$;

COMMENT ON FUNCTION delete_knowledge_chunks_for_document() IS
  'Retracts every knowledge_base chunk tagged with the deleted document''s id.';

ALTER FUNCTION delete_knowledge_chunks_for_document() OWNER TO scholaragent_migrator;

DROP TRIGGER IF EXISTS trg_ingested_documents_cascade_chunks ON ingested_documents;
CREATE TRIGGER trg_ingested_documents_cascade_chunks
  AFTER DELETE ON ingested_documents
  FOR EACH ROW
  EXECUTE FUNCTION delete_knowledge_chunks_for_document();

INSERT INTO schema_migrations (version) VALUES ('002_corpus_and_retrieval')
  ON CONFLICT (version) DO NOTHING;

RESET ROLE;
