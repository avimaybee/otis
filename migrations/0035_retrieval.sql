-- R19 Hybrid Semantic Retrieval: D1 source/chunk/FTS state, Pacific quota control,
-- and durable Vectorize cleanup inventory. Canonical business/conversation tables remain
-- the sole source of truth and authority; retrieval tables store derived index state only.

CREATE TABLE retrieval_sources (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  source_kind TEXT NOT NULL CHECK(source_kind IN (
    'memory',
    'message',
    'interaction',
    'entity',
    'task',
    'record',
    'document',
    'generated_document'
  )),
  source_id TEXT NOT NULL,
  owner_user_id TEXT,
  chat_id TEXT,
  entity_id TEXT,
  dirty INTEGER NOT NULL DEFAULT 1 CHECK(dirty IN (0, 1)),
  deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0, 1)),
  source_revision INTEGER NOT NULL DEFAULT 1,
  indexed_revision INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT,
  profile_id TEXT NOT NULL DEFAULT 'gemini-embedding-2:768:v1',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  last_error TEXT,
  source_updated_at TEXT NOT NULL,
  indexed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, source_kind, source_id)
);

CREATE INDEX idx_retrieval_sources_due
  ON retrieval_sources(dirty, deleted, next_attempt_at, updated_at, workspace_id);

CREATE INDEX idx_retrieval_sources_ws_updated
  ON retrieval_sources(workspace_id, source_updated_at DESC);

CREATE TABLE retrieval_chunks (
  vector_id TEXT NOT NULL PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  source_kind TEXT NOT NULL CHECK(source_kind IN (
    'memory',
    'message',
    'interaction',
    'entity',
    'task',
    'record',
    'document',
    'generated_document'
  )),
  source_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  profile_id TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  chunk_text TEXT NOT NULL,
  title TEXT,
  entity_id TEXT,
  owner_user_id TEXT,
  chat_id TEXT,
  state TEXT NOT NULL DEFAULT 'submitted' CHECK(state IN ('submitted', 'active', 'retiring')),
  source_revision INTEGER NOT NULL DEFAULT 1,
  occurred_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX idx_retrieval_chunks_active
  ON retrieval_chunks(workspace_id, source_kind, source_id, chunk_index)
  WHERE state = 'active';

CREATE INDEX idx_retrieval_chunks_retiring
  ON retrieval_chunks(state, updated_at);

CREATE INDEX idx_retrieval_chunks_ws_source
  ON retrieval_chunks(workspace_id, source_kind, source_id);

CREATE VIRTUAL TABLE retrieval_extra_fts USING fts5(
  scope_token,
  source_key,
  title,
  body,
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TABLE retrieval_control (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  pacific_day TEXT NOT NULL,
  foreground_units INTEGER NOT NULL DEFAULT 0,
  background_units INTEGER NOT NULL DEFAULT 0,
  rate_limited_until TEXT,
  backfill_cursors_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);

INSERT INTO retrieval_control (
  id, pacific_day, foreground_units, background_units, backfill_cursors_json, updated_at
) VALUES (
  1, '1970-01-01', 0, 0, '{}', '1970-01-01T00:00:00.000Z'
);

CREATE TABLE retrieval_vector_cleanups (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  vector_ids_json TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
