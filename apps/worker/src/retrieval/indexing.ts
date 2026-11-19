/**
 * @otis/worker/retrieval/indexing
 *
 * Crash-safe FTS5 + Vectorize indexing worker, bounded backfill, and
 * durable vector deletion sweep for R19 retrieval.
 */

import { syncSourceExtraFtsStatements } from './ftsSync.js';
import {
  checkBackgroundQuota,
  checkVectorCapacity,
  embedPassagesBatch,
  recordBackgroundUsage,
  resolveGeminiEmbeddingCredential,
} from './embeddings.js';
import {
  ALL_RETRIEVAL_SOURCE_KINDS,
  chunkVectorId,
  RETRIEVAL_PROFILE,
  type RetrievalFetchFn,
  type RetrievalSourceKind,
  type RetrievalVectorIndex,
} from './profile.js';
import {
  dirtyRetrievalSourceStatement,
  loadCanonicalSource,
} from './sources.js';

export interface RetrievalEnv {
  DB: D1Database;
  STORAGE?: R2Bucket;
  CREDENTIALS_KEY?: string;
  GEMINI_API_KEY?: string;
  RETRIEVAL_INDEX?: VectorizeIndex;
  VECTORIZE_TEST_INDEX?: RetrievalVectorIndex;
  EMBEDDING_TEST_FETCH?: RetrievalFetchFn;
  ENVIRONMENT?: string;
}

export function resolveVectorizeIndex(env: RetrievalEnv): RetrievalVectorIndex | null {
  return env.VECTORIZE_TEST_INDEX ?? env.RETRIEVAL_INDEX ?? null;
}

interface DirtySourceRow {
  workspace_id: string;
  source_kind: RetrievalSourceKind;
  source_id: string;
  deleted: number;
  source_revision: number;
  attempts: number;
  owner_user_id: string | null;
  chat_id: string | null;
  entity_id: string | null;
  source_updated_at: string;
}

function nextBackoffIso(now: Date, attempts: number): string {
  const mins = Math.min(60, Math.pow(2, Math.min(attempts, 6)));
  return new Date(now.getTime() + mins * 60_000).toISOString();
}

export async function processRetrievalVectorCleanups(
  env: RetrievalEnv,
  limit = 10,
): Promise<{ deletedCleanups: number; deletedRetiring: number }> {
  const vectorIndex = resolveVectorizeIndex(env);
  let deletedCleanups = 0;
  let deletedRetiring = 0;

  const cleanups = (
    await env.DB.prepare(
      `SELECT id, vector_ids_json, attempts FROM retrieval_vector_cleanups ORDER BY created_at ASC LIMIT ?`,
    )
      .bind(limit)
      .all<{ id: string; vector_ids_json: string; attempts: number }>()
  ).results ?? [];

  for (const cleanup of cleanups) {
    let ids: string[] = [];
    try {
      const parsed: unknown = JSON.parse(cleanup.vector_ids_json);
      if (Array.isArray(parsed)) {
        ids = parsed.filter((id): id is string => typeof id === 'string' && id.length > 0);
      }
    } catch {
      ids = [];
    }

    if (ids.length === 0) {
      await env.DB.prepare(`DELETE FROM retrieval_vector_cleanups WHERE id = ?`).bind(cleanup.id).run();
      deletedCleanups++;
      continue;
    }

    if (!vectorIndex) {
      // Retain cleanup inventory until a Vectorize binding exists (or skip if no vectors can exist).
      continue;
    }

    try {
      for (let i = 0; i < ids.length; i += 100) {
        await vectorIndex.deleteByIds(ids.slice(i, i + 100));
      }
      await env.DB.prepare(`DELETE FROM retrieval_vector_cleanups WHERE id = ?`).bind(cleanup.id).run();
      deletedCleanups++;
    } catch (err) {
      const msg = err instanceof Error ? err.message.slice(0, 200) : 'vector_delete_failed';
      await env.DB.prepare(
        `UPDATE retrieval_vector_cleanups SET attempts = attempts + 1, last_error = ?, updated_at = ? WHERE id = ?`,
      )
        .bind(msg, new Date().toISOString(), cleanup.id)
        .run();
    }
  }

  const retiring = (
    await env.DB.prepare(
      `SELECT vector_id FROM retrieval_chunks WHERE state = 'retiring' ORDER BY updated_at ASC LIMIT 64`,
    ).all<{ vector_id: string }>()
  ).results ?? [];

  if (retiring.length > 0 && vectorIndex) {
    const retiringIds = retiring.map((r) => r.vector_id);
    try {
      await vectorIndex.deleteByIds(retiringIds);
      const placeholders = retiringIds.map(() => '?').join(',');
      await env.DB.prepare(
        `DELETE FROM retrieval_chunks WHERE state = 'retiring' AND vector_id IN (${placeholders})`,
      )
        .bind(...retiringIds)
        .run();
      deletedRetiring = retiringIds.length;
    } catch {
      // Leave retiring rows intact for the next sweep
    }
  }

  return { deletedCleanups, deletedRetiring };
}

export async function processRetrievalIndexing(
  env: RetrievalEnv,
  opts?: {
    workspaceId?: string;
    sourceLimit?: number;
    now?: Date;
    fetchFn?: RetrievalFetchFn;
  },
): Promise<{
  processed: number;
  embeddedChunks: number;
  cleanedFts: number;
  deferred: number;
}> {
  const now = opts?.now ?? new Date();
  const nowIso = now.toISOString();
  const sourceLimit = Math.min(Math.max(opts?.sourceLimit ?? 8, 1), 16);
  const fetchFn = opts?.fetchFn ?? env.EMBEDDING_TEST_FETCH;
  const vectorIndex = resolveVectorizeIndex(env);

  await processRetrievalVectorCleanups(env);

  const dirtyRows = (
    await env.DB.prepare(
      `SELECT workspace_id, source_kind, source_id, deleted, source_revision, attempts,
              owner_user_id, chat_id, entity_id, source_updated_at
       FROM retrieval_sources
       WHERE dirty = 1
         AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
         ${opts?.workspaceId ? 'AND workspace_id = ?' : ''}
       ORDER BY deleted DESC, source_updated_at DESC
       LIMIT ?`,
    )
      .bind(nowIso, ...(opts?.workspaceId ? [opts.workspaceId] : []), sourceLimit)
      .all<DirtySourceRow>()
  ).results ?? [];

  let processed = 0;
  let embeddedChunks = 0;
  let cleanedFts = 0;
  let deferred = 0;

  interface ReadyForEmbedding {
    row: DirtySourceRow;
    title: string | null;
    chunks: string[];
    contentHash: string;
    ownerUserId: string | null;
    chatId: string | null;
    entityId: string | null;
    occurredAt: string | null;
    vectorIds: string[];
  }

  const embedByWorkspace = new Map<string, ReadyForEmbedding[]>();

  for (const row of dirtyRows) {
    const loaded = row.deleted
      ? ({ eligible: false } as const)
      : await loadCanonicalSource(env.DB, env.STORAGE, {
          workspaceId: row.workspace_id,
          sourceKind: row.source_kind,
          sourceId: row.source_id,
          nowIso,
        });

    if (!loaded.eligible) {
      // Remove extra FTS + retire active/submitted chunks
      const existingChunks = (
        await env.DB.prepare(
          `SELECT vector_id FROM retrieval_chunks
           WHERE workspace_id = ? AND source_kind = ? AND source_id = ? AND state IN ('submitted', 'active')`,
        )
          .bind(row.workspace_id, row.source_kind, row.source_id)
          .all<{ vector_id: string }>()
      ).results ?? [];

      const retireIds = existingChunks.map((c) => c.vector_id);
      if (retireIds.length > 0 && vectorIndex) {
        try {
          await vectorIndex.deleteByIds(retireIds);
        } catch {
          // Leave retiring state cleanup to processRetrievalVectorCleanups
        }
      }

      const stmts: D1PreparedStatement[] = [
        ...syncSourceExtraFtsStatements(env.DB, {
          workspaceId: row.workspace_id,
          sourceKind: row.source_kind,
          sourceId: row.source_id,
          title: null,
          body: '',
          eligible: false,
        }),
      ];

      if (retireIds.length > 0) {
        if (vectorIndex) {
          stmts.push(
            env.DB.prepare(
              `UPDATE retrieval_chunks SET state = 'retiring', updated_at = ?
               WHERE workspace_id = ? AND source_kind = ? AND source_id = ? AND state IN ('submitted', 'active')`,
            ).bind(nowIso, row.workspace_id, row.source_kind, row.source_id),
          );
        } else {
          stmts.push(
            env.DB.prepare(
              `DELETE FROM retrieval_chunks WHERE workspace_id = ? AND source_kind = ? AND source_id = ?`,
            ).bind(row.workspace_id, row.source_kind, row.source_id),
          );
        }
      }

      stmts.push(
        env.DB.prepare(
          `UPDATE retrieval_sources
           SET dirty = 0, indexed_revision = ?, content_hash = NULL, indexed_at = ?, updated_at = ?
           WHERE workspace_id = ? AND source_kind = ? AND source_id = ? AND source_revision = ?`,
        ).bind(
          row.source_revision,
          nowIso,
          nowIso,
          row.workspace_id,
          row.source_kind,
          row.source_id,
          row.source_revision,
        ),
      );

      await env.DB.batch(stmts);
      processed++;
      cleanedFts++;
      continue;
    }

    // Sync supplementary FTS5 unconditionally whenever eligible
    const ftsStmts = syncSourceExtraFtsStatements(env.DB, {
      workspaceId: row.workspace_id,
      sourceKind: row.source_kind,
      sourceId: row.source_id,
      title: loaded.title,
      body: loaded.joinedBody,
      eligible: true,
    });

    if (!vectorIndex) {
      // No Vectorize binding: FTS stays fresh cleanly without re-polling every cron tick.
      await env.DB.batch([
        ...ftsStmts,
        env.DB.prepare(
          `UPDATE retrieval_sources
           SET dirty = 0, content_hash = ?, profile_id = 'fts-only:v1', indexed_at = ?, updated_at = ?
           WHERE workspace_id = ? AND source_kind = ? AND source_id = ? AND source_revision = ?`,
        ).bind(
          loaded.contentHash,
          nowIso,
          nowIso,
          row.workspace_id,
          row.source_kind,
          row.source_id,
          row.source_revision,
        ),
      ]);
      processed++;
      cleanedFts++;
      continue;
    }

    // Check if active chunks already match contentHash + profile
    const activeMatch = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM retrieval_chunks
       WHERE workspace_id = ? AND source_kind = ? AND source_id = ?
         AND state = 'active' AND profile_id = ? AND content_hash = ?`,
    )
      .bind(
        row.workspace_id,
        row.source_kind,
        row.source_id,
        RETRIEVAL_PROFILE.profileId,
        loaded.contentHash,
      )
      .first<{ cnt: number }>();

    if (Number(activeMatch?.cnt ?? 0) === loaded.chunks.length) {
      await env.DB.batch([
        ...ftsStmts,
        env.DB.prepare(
          `UPDATE retrieval_sources
           SET dirty = 0, indexed_revision = ?, content_hash = ?, profile_id = ?, indexed_at = ?, updated_at = ?
           WHERE workspace_id = ? AND source_kind = ? AND source_id = ? AND source_revision = ?`,
        ).bind(
          row.source_revision,
          loaded.contentHash,
          RETRIEVAL_PROFILE.profileId,
          nowIso,
          nowIso,
          row.workspace_id,
          row.source_kind,
          row.source_id,
          row.source_revision,
        ),
      ]);
      processed++;
      continue;
    }

    if (ftsStmts.length > 0) {
      await env.DB.batch(ftsStmts);
      cleanedFts++;
    }

    const vectorIds = await Promise.all(
      loaded.chunks.map((_, idx) =>
        chunkVectorId({
          workspaceId: row.workspace_id,
          sourceKind: row.source_kind,
          sourceId: row.source_id,
          chunkIndex: idx,
          sourceRevision: row.source_revision,
          contentHash: loaded.contentHash,
        }),
      ),
    );

    const list = embedByWorkspace.get(row.workspace_id) ?? [];
    list.push({
      row,
      title: loaded.title,
      chunks: loaded.chunks,
      contentHash: loaded.contentHash,
      ownerUserId: loaded.ownerUserId,
      chatId: loaded.chatId,
      entityId: loaded.entityId,
      occurredAt: loaded.occurredAt,
      vectorIds,
    });
    embedByWorkspace.set(row.workspace_id, list);
  }

  if (!vectorIndex || embedByWorkspace.size === 0) {
    return { processed, embeddedChunks, cleanedFts, deferred };
  }

  const capacity = await checkVectorCapacity(env.DB);
  let remainingCapacity = capacity.remaining;

  for (const [workspaceId, candidates] of embedByWorkspace) {
    const keyRes = await resolveGeminiEmbeddingCredential(env.DB, {
      workspaceId,
      wrappingKeyMaterial: env.CREDENTIALS_KEY,
      platformGeminiKey: env.GEMINI_API_KEY,
    });

    if (!keyRes.key) {
      const backoff = nextBackoffIso(now, 3);
      await env.DB.batch(
        candidates.map((c) =>
          env.DB.prepare(
            `UPDATE retrieval_sources
             SET attempts = attempts + 1, next_attempt_at = ?, last_error = ?, updated_at = ?
             WHERE workspace_id = ? AND source_kind = ? AND source_id = ? AND source_revision = ?`,
          ).bind(
            backoff,
            keyRes.reason ?? 'missing_embedding_key',
            nowIso,
            workspaceId,
            c.row.source_kind,
            c.row.source_id,
            c.row.source_revision,
          ),
        ),
      );
      deferred += candidates.length;
      continue;
    }

    // Batch up to 8 chunks per background call per plans/semantic-retrieval.md
    const selectedSources: ReadyForEmbedding[] = [];
    let selectedChunkCount = 0;
    for (const candidate of candidates) {
      if (candidate.chunks.length > remainingCapacity) {
        deferred++;
        continue;
      }
      if (selectedSources.length > 0 && selectedChunkCount + candidate.chunks.length > 8) {
        break;
      }
      selectedSources.push(candidate);
      selectedChunkCount += candidate.chunks.length;
      remainingCapacity -= candidate.chunks.length;
      if (selectedChunkCount >= 8) break;
    }

    if (selectedSources.length === 0) continue;

    const quota = await checkBackgroundQuota(env.DB, now, selectedChunkCount);
    if (!quota.allowed) {
      const backoff = nextBackoffIso(now, 4);
      await env.DB.batch(
        selectedSources.map((c) =>
          env.DB.prepare(
            `UPDATE retrieval_sources
             SET attempts = attempts + 1, next_attempt_at = ?, last_error = ?, updated_at = ?
             WHERE workspace_id = ? AND source_kind = ? AND source_id = ? AND source_revision = ?`,
          ).bind(
            backoff,
            quota.reason ?? 'quota_paused',
            nowIso,
            workspaceId,
            c.row.source_kind,
            c.row.source_id,
            c.row.source_revision,
          ),
        ),
      );
      deferred += selectedSources.length;
      continue;
    }

    // Persist 'submitted' chunk rows BEFORE dialing Vectorize so concurrent workspace
    // erasure or mid-flight crashes never orphan uninventoried remote vectors.
    const submittedStmts: D1PreparedStatement[] = [];
    const batchItems: Array<{ title: string | null; text: string }> = [];
    const vectorInputs: Array<{
      id: string;
      source: ReadyForEmbedding;
      chunkIndex: number;
      chunkText: string;
    }> = [];

    for (const src of selectedSources) {
      src.chunks.forEach((chunkText, chunkIndex) => {
        const vectorId = src.vectorIds[chunkIndex]!;
        batchItems.push({ title: src.title, text: chunkText });
        vectorInputs.push({ id: vectorId, source: src, chunkIndex, chunkText });
        submittedStmts.push(
          env.DB.prepare(
            `INSERT INTO retrieval_chunks (
               vector_id, workspace_id, source_kind, source_id, chunk_index, profile_id,
               content_hash, chunk_text, title, entity_id, owner_user_id, chat_id,
               state, source_revision, occurred_at, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'submitted', ?, ?, ?, ?)
             ON CONFLICT(vector_id) DO NOTHING`,
          ).bind(
            vectorId,
            workspaceId,
            src.row.source_kind,
            src.row.source_id,
            chunkIndex,
            RETRIEVAL_PROFILE.profileId,
            src.contentHash,
            chunkText,
            src.title,
            src.entityId,
            src.ownerUserId,
            src.chatId,
            src.row.source_revision,
            src.occurredAt,
            nowIso,
            nowIso,
          ),
        );
      });
    }

    await env.DB.batch(submittedStmts);

    const embedRes = await embedPassagesBatch(keyRes.key, batchItems, { fetchFn });
    if (!embedRes.ok) {
      // Remove un-upserted 'submitted' rows on embedding failure
      const placeholders = vectorInputs.map(() => '?').join(',');
      await env.DB.prepare(
        `DELETE FROM retrieval_chunks WHERE state = 'submitted' AND vector_id IN (${placeholders})`,
      )
        .bind(...vectorInputs.map((v) => v.id))
        .run();

      const rateLimitedUntil = embedRes.rateLimited
        ? new Date(now.getTime() + (embedRes.retryAfterMs ?? 5 * 60_000)).toISOString()
        : null;
      await recordBackgroundUsage(env.DB, now, 0, rateLimitedUntil);

      await env.DB.batch(
        selectedSources.map((src) =>
          env.DB.prepare(
            `UPDATE retrieval_sources
             SET attempts = attempts + 1, next_attempt_at = ?, last_error = ?, updated_at = ?
             WHERE workspace_id = ? AND source_kind = ? AND source_id = ? AND source_revision = ?`,
          ).bind(
            rateLimitedUntil ?? nextBackoffIso(now, src.row.attempts + 1),
            embedRes.reason,
            nowIso,
            workspaceId,
            src.row.source_kind,
            src.row.source_id,
            src.row.source_revision,
          ),
        ),
      );
      deferred += selectedSources.length;
      continue;
    }

    try {
      const vectors: VectorizeVector[] = vectorInputs.map((vi, idx) => ({
        id: vi.id,
        values: embedRes.vectors[idx]!,
        metadata: {
          workspace_id: workspaceId,
          source_kind: vi.source.row.source_kind,
          source_id: vi.source.row.source_id,
          chunk_index: vi.chunkIndex,
          profile_id: RETRIEVAL_PROFILE.profileId,
          ...(vi.source.entityId ? { entity_id: vi.source.entityId } : {}),
          ...(vi.source.ownerUserId ? { owner_user_id: vi.source.ownerUserId } : {}),
        },
      }));
      await vectorIndex.upsert(vectors);
    } catch (err) {
      const msg = err instanceof Error ? err.message.slice(0, 200) : 'vectorize_upsert_failed';
      await env.DB.batch(
        selectedSources.map((src) =>
          env.DB.prepare(
            `UPDATE retrieval_sources
             SET attempts = attempts + 1, next_attempt_at = ?, last_error = ?, updated_at = ?
             WHERE workspace_id = ? AND source_kind = ? AND source_id = ? AND source_revision = ?`,
          ).bind(
            nextBackoffIso(now, src.row.attempts + 1),
            msg,
            nowIso,
            workspaceId,
            src.row.source_kind,
            src.row.source_id,
            src.row.source_revision,
          ),
        ),
      );
      deferred += selectedSources.length;
      continue;
    }

    // Retire prior active chunks -> promote newly submitted chunks -> mark clean where revision still matches
    const commitStmts: D1PreparedStatement[] = [];
    for (const src of selectedSources) {
      commitStmts.push(
        env.DB.prepare(
          `UPDATE retrieval_chunks SET state = 'retiring', updated_at = ?
           WHERE workspace_id = ? AND source_kind = ? AND source_id = ? AND state = 'active'`,
        ).bind(nowIso, workspaceId, src.row.source_kind, src.row.source_id),
        env.DB.prepare(
          `UPDATE retrieval_chunks SET state = 'active', updated_at = ?
           WHERE workspace_id = ? AND source_kind = ? AND source_id = ? AND source_revision = ? AND state = 'submitted'`,
        ).bind(nowIso, workspaceId, src.row.source_kind, src.row.source_id, src.row.source_revision),
        env.DB.prepare(
          `UPDATE retrieval_sources
           SET dirty = 0, indexed_revision = ?, content_hash = ?, profile_id = ?, indexed_at = ?, last_error = NULL, updated_at = ?
           WHERE workspace_id = ? AND source_kind = ? AND source_id = ? AND source_revision = ?`,
        ).bind(
          src.row.source_revision,
          src.contentHash,
          RETRIEVAL_PROFILE.profileId,
          nowIso,
          nowIso,
          workspaceId,
          src.row.source_kind,
          src.row.source_id,
          src.row.source_revision,
        ),
      );
    }

    await env.DB.batch(commitStmts);
    await recordBackgroundUsage(env.DB, now, vectorInputs.length);
    await processRetrievalVectorCleanups(env);

    processed += selectedSources.length;
    embeddedChunks += vectorInputs.length;
  }

  return { processed, embeddedChunks, cleanedFts, deferred };
}

/**
 * Progressively enqueues existing unindexed canonical rows into retrieval_sources
 * using a persistent cursor in retrieval_control so Free-tier cron reads stay bounded.
 */
export async function backfillRetrievalSources(
  db: D1Database,
  opts?: { limitPerKind?: number; now?: Date },
): Promise<number> {
  const limitPerKind = Math.min(Math.max(opts?.limitPerKind ?? 5, 1), 15);
  const nowIso = (opts?.now ?? new Date()).toISOString();

  const control = await db
    .prepare(`SELECT backfill_cursors_json FROM retrieval_control WHERE id = 1`)
    .first<{ backfill_cursors_json: string }>();
  let cursors: Record<string, string> = {};
  try {
    const parsed: unknown = control?.backfill_cursors_json
      ? JSON.parse(control.backfill_cursors_json)
      : {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      cursors = parsed as Record<string, string>;
    }
  } catch {
    cursors = {};
  }

  const nextCursors = { ...cursors };
  const dirtyStatements: D1PreparedStatement[] = [];

  for (const kind of ALL_RETRIEVAL_SOURCE_KINDS) {
    const cursor = cursors[kind] ?? '';
    interface BackfillCandidateRow {
      workspace_id: string;
      source_id: string;
      owner_user_id?: string | null;
      chat_id?: string | null;
      entity_id?: string | null;
      updated_at: string;
    }
    let rows: BackfillCandidateRow[] = [];

    if (kind === 'entity') {
      rows = (
        await db
          .prepare(
            `SELECT e.workspace_id, e.id AS source_id, e.id AS entity_id, e.updated_at
             FROM entities e
             WHERE e.id > ?
               AND NOT EXISTS (
                 SELECT 1 FROM entity_redirects r
                 WHERE r.workspace_id = e.workspace_id AND r.source_entity_id = e.id
               )
               AND NOT EXISTS (
                 SELECT 1 FROM retrieval_sources rs
                 WHERE rs.workspace_id = e.workspace_id AND rs.source_kind = 'entity' AND rs.source_id = e.id
                   AND rs.profile_id = ?
               )
             ORDER BY e.id ASC LIMIT ?`,
          )
          .bind(cursor, RETRIEVAL_PROFILE.profileId, limitPerKind)
          .all<BackfillCandidateRow>()
      ).results ?? [];
    } else if (kind === 'interaction') {
      rows = (
        await db
          .prepare(
            `SELECT i.workspace_id, i.root_event_id AS source_id, i.entity_id, i.updated_at
             FROM interaction_state i
             WHERE i.state = 'active' AND i.root_event_id > ?
               AND NOT EXISTS (
                 SELECT 1 FROM retrieval_sources rs
                 WHERE rs.workspace_id = i.workspace_id AND rs.source_kind = 'interaction' AND rs.source_id = i.root_event_id
                   AND rs.profile_id = ?
               )
             ORDER BY i.root_event_id ASC LIMIT ?`,
          )
          .bind(cursor, RETRIEVAL_PROFILE.profileId, limitPerKind)
          .all<BackfillCandidateRow>()
      ).results ?? [];
    } else if (kind === 'task') {
      rows = (
        await db
          .prepare(
            `SELECT t.workspace_id, t.id AS source_id, t.entity_id, t.updated_at
             FROM tasks t
             WHERE t.status != 'cancelled' AND t.id > ?
               AND NOT EXISTS (
                 SELECT 1 FROM retrieval_sources rs
                 WHERE rs.workspace_id = t.workspace_id AND rs.source_kind = 'task' AND rs.source_id = t.id
                   AND rs.profile_id = ?
               )
             ORDER BY t.id ASC LIMIT ?`,
          )
          .bind(cursor, RETRIEVAL_PROFILE.profileId, limitPerKind)
          .all<BackfillCandidateRow>()
      ).results ?? [];
    } else if (kind === 'memory') {
      rows = (
        await db
          .prepare(
            `SELECT m.workspace_id, m.id AS source_id, m.author_user_id AS owner_user_id, m.subject_id AS entity_id, m.observed_at AS updated_at
             FROM memory_entries m
             WHERE m.status = 'active' AND m.id > ?
               AND NOT EXISTS (
                 SELECT 1 FROM retrieval_sources rs
                 WHERE rs.workspace_id = m.workspace_id AND rs.source_kind = 'memory' AND rs.source_id = m.id
                   AND rs.profile_id = ?
               )
             ORDER BY m.id ASC LIMIT ?`,
          )
          .bind(cursor, RETRIEVAL_PROFILE.profileId, limitPerKind)
          .all<BackfillCandidateRow>()
      ).results ?? [];
    } else if (kind === 'record') {
      rows = (
        await db
          .prepare(
            `SELECT r.workspace_id, r.id AS source_id, r.updated_at
             FROM records_rows r
             WHERE r.status = 'active' AND r.id > ?
               AND NOT EXISTS (
                 SELECT 1 FROM retrieval_sources rs
                 WHERE rs.workspace_id = r.workspace_id AND rs.source_kind = 'record' AND rs.source_id = r.id
                   AND rs.profile_id = ?
               )
             ORDER BY r.id ASC LIMIT ?`,
          )
          .bind(cursor, RETRIEVAL_PROFILE.profileId, limitPerKind)
          .all<BackfillCandidateRow>()
      ).results ?? [];
    } else if (kind === 'document') {
      rows = (
        await db
          .prepare(
            `SELECT d.workspace_id, d.media_id AS source_id, d.updated_at
             FROM document_extractions d
             WHERE d.state IN ('ready', 'needs_visual') AND d.media_id > ?
               AND NOT EXISTS (
                 SELECT 1 FROM retrieval_sources rs
                 WHERE rs.workspace_id = d.workspace_id AND rs.source_kind = 'document' AND rs.source_id = d.media_id
                   AND rs.profile_id = ?
               )
             ORDER BY d.media_id ASC LIMIT ?`,
          )
          .bind(cursor, RETRIEVAL_PROFILE.profileId, limitPerKind)
          .all<BackfillCandidateRow>()
      ).results ?? [];
    } else if (kind === 'generated_document') {
      rows = (
        await db
          .prepare(
            `SELECT g.workspace_id, g.id AS source_id, g.source_chat_id AS chat_id, g.updated_at
             FROM generated_documents g
             WHERE g.current_revision_id IS NOT NULL AND g.id > ?
               AND NOT EXISTS (
                 SELECT 1 FROM retrieval_sources rs
                 WHERE rs.workspace_id = g.workspace_id AND rs.source_kind = 'generated_document' AND rs.source_id = g.id
                   AND rs.profile_id = ?
               )
             ORDER BY g.id ASC LIMIT ?`,
          )
          .bind(cursor, RETRIEVAL_PROFILE.profileId, limitPerKind)
          .all<BackfillCandidateRow>()
      ).results ?? [];
    } else if (kind === 'message') {
      rows = (
        await db
          .prepare(
            `SELECT cm.workspace_id, cm.id AS source_id, cm.author_user_id AS owner_user_id, cm.chat_id, cm.created_at AS updated_at
             FROM chat_messages cm
             WHERE cm.author_kind = 'member' AND length(trim(cm.content_text)) > 0 AND cm.id > ?
               AND NOT EXISTS (
                 SELECT 1 FROM retrieval_sources rs
                 WHERE rs.workspace_id = cm.workspace_id AND rs.source_kind = 'message' AND rs.source_id = cm.id
                   AND rs.profile_id = ?
               )
             ORDER BY cm.id ASC LIMIT ?`,
          )
          .bind(cursor, RETRIEVAL_PROFILE.profileId, limitPerKind)
          .all<BackfillCandidateRow>()
      ).results ?? [];
    }

    if (rows.length > 0) {
      nextCursors[kind] = rows[rows.length - 1]!.source_id;
      for (const r of rows) {
        dirtyStatements.push(
          dirtyRetrievalSourceStatement(db, {
            workspaceId: r.workspace_id,
            sourceKind: kind,
            sourceId: r.source_id,
            ownerUserId: r.owner_user_id ?? null,
            chatId: r.chat_id ?? null,
            entityId: r.entity_id ?? null,
            sourceUpdatedAt: r.updated_at,
          }),
        );
      }
    } else if (cursor) {
      // Wrap around cursor smoothly on full table completion so future Vectorize activation picks up fts-only rows
      nextCursors[kind] = '';
    }
  }

  dirtyStatements.push(
    db
      .prepare(`UPDATE retrieval_control SET backfill_cursors_json = ?, updated_at = ? WHERE id = 1`)
      .bind(JSON.stringify(nextCursors), nowIso),
  );

  if (dirtyStatements.length > 0) {
    await db.batch(dirtyStatements);
  }
  return dirtyStatements.length - 1;
}
