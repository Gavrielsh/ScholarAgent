-- =============================================================================
-- ScholarAgent — 003 Users, Chat & Operational Tables
--
-- users            RBAC registry (no RLS; writes are GRANT-scoped in 004)
-- chat_history     per-sender conversation turns
-- user_memories    rolling per-sender summary
-- audit_logs       append-only RAG trail
-- knowledge_gaps   unanswered-question flywheel (phase 1: write only)
-- =============================================================================

SET ROLE scholaragent_migrator;

-- =============================================================================
-- users
-- =============================================================================

CREATE TABLE IF NOT EXISTS users (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_number     VARCHAR(20) UNIQUE NOT NULL,
  permission_level INTEGER NOT NULL DEFAULT 3
                     CONSTRAINT users_permission_level_check
                     CHECK (permission_level BETWEEN 0 AND 3),
  organization_id  UUID,
  display_name     TEXT,
  created_at       TIMESTAMPTZ DEFAULT now(),
  updated_at       TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS users_phone_number_idx ON users (phone_number);

-- =============================================================================
-- chat_history
-- =============================================================================

CREATE TABLE IF NOT EXISTS chat_history (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sender_id   TEXT NOT NULL,
  role        TEXT NOT NULL
                CONSTRAINT chat_history_role_check
                CHECK (role IN ('user', 'assistant', 'system')),
  content     TEXT NOT NULL,
  message_id  TEXT,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS chat_history_sender_occurred_idx
  ON chat_history (sender_id, occurred_at ASC, created_at ASC);

CREATE INDEX IF NOT EXISTS chat_history_sender_created_idx
  ON chat_history (sender_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS chat_history_message_id_key
  ON chat_history (message_id)
  WHERE message_id IS NOT NULL;

-- =============================================================================
-- user_memories
-- =============================================================================

CREATE TABLE IF NOT EXISTS user_memories (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sender_id  TEXT UNIQUE NOT NULL,
  summary    TEXT NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT now()
);

-- =============================================================================
-- audit_logs
-- =============================================================================
-- max_similarity is recorded for later analysis. It is NOT a comparable
-- confidence score: SimilarDocument.similarity is `1 - cosine` on the dense
-- arm and `ts_rank_cd` on the lexical arm (lib/core/db.ts). NULL means no
-- chunk was retrieved, which is distinct from a poor match.

CREATE TABLE IF NOT EXISTS audit_logs (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  query                 TEXT NOT NULL,
  user_id               TEXT NOT NULL,
  retrieved_chunk_ids   UUID[],
  latency_ms            INTEGER NOT NULL,
  max_similarity        REAL,
  created_at            TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS audit_logs_user_id_idx ON audit_logs (user_id);
CREATE INDEX IF NOT EXISTS audit_logs_created_at_idx ON audit_logs (created_at);

-- =============================================================================
-- knowledge_gaps
-- =============================================================================

CREATE TABLE IF NOT EXISTS knowledge_gaps (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  question               TEXT NOT NULL,
  asker_id               TEXT NOT NULL,
  asker_permission_level INTEGER
                           CONSTRAINT knowledge_gaps_asker_level_check
                           CHECK (asker_permission_level BETWEEN 0 AND 3),
  signal                 TEXT NOT NULL
                           CONSTRAINT knowledge_gaps_signal_check
                           CHECK (signal IN (
                             'model_declared_insufficient',
                             'empty_retrieval',
                             'low_confidence'
                           )),
  max_similarity         REAL,
  retrieved_count        INTEGER NOT NULL DEFAULT 0,
  embedding              vector(768),
  cluster_id             UUID,
  status                 TEXT NOT NULL DEFAULT 'open'
                           CONSTRAINT knowledge_gaps_status_check
                           CHECK (status IN (
                             'open', 'routed', 'answered',
                             'approved', 'rejected', 'wont_fix'
                           )),
  message_id             TEXT,
  occurred_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS knowledge_gaps_message_id_key
  ON knowledge_gaps (message_id)
  WHERE message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS knowledge_gaps_status_occurred_idx
  ON knowledge_gaps (status, occurred_at DESC);

CREATE INDEX IF NOT EXISTS knowledge_gaps_cluster_idx
  ON knowledge_gaps (cluster_id)
  WHERE cluster_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS knowledge_gaps_embedding_hnsw_idx
  ON knowledge_gaps
  USING hnsw (embedding vector_cosine_ops)
  WHERE embedding IS NOT NULL;

INSERT INTO schema_migrations (version) VALUES ('003_users_chat_and_ops')
  ON CONFLICT (version) DO NOTHING;

RESET ROLE;
