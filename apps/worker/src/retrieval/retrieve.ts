/**
 * @otis/worker/retrieval/retrieve
 *
 * Shared R19 hybrid retrieval: runs lexical FTS5 streams (memory, messages, extra)
 * and bounded dense Vectorize queries in parallel, fuses ranks with RRF, and
 * enforces canonical D1 authority, suppressions, redirects, and workspace scope.
 */

import { requireMembership } from '@otis/identity';
import {
  buildEntityText,
  buildInteractionText,
  buildSafeFtsMatchQuery,
  normalizeWhitespace,
} from './chunker.js';
import { embedQueryText, resolveGeminiEmbeddingCredential } from './embeddings.js';
import { resolveVectorizeIndex, type RetrievalEnv } from './indexing.js';
import {
  EXTRA_FTS_SOURCE_KINDS,
  ftsScopeToken,
  type RetrievalFetchFn,
  type RetrievalSourceKind,
} from './profile.js';

export interface RetrievedSourceHit {
  sourceKind: RetrievalSourceKind;
  sourceId: string;
  score: number;
  matchedBy: Array<'lexical' | 'semantic'>;
  title: string;
  snippet: string;
  detail?: string;
  entityId?: string | null;
  entityName?: string | null;
  chatId?: string | null;
  chatTitle?: string | null;
  messageId?: string | null;
  documentId?: string | null;
  authorUserId?: string | null;
  authorName?: string | null;
  occurredAt?: string | null;
  /** Structured payload hints for callers like memory/tasks/entities without extra queries. */
  extra?: Record<string, unknown>;
}

export interface RetrieveSourcesResult {
  items: RetrievedSourceHit[];
  coverage: {
    lexicalUsed: boolean;
    semanticUsed: boolean;
    semanticDegradedReason?: string;
  };
}

export interface RetrieveSourcesOptions {
  workspaceId: string;
  actorUserId: string;
  query: string;
  kinds?: RetrievalSourceKind[];
  limit?: number;
  entityIds?: string[];
  vectorCache?: Map<string, number[]>;
  budgetMs?: number;
  fetchFn?: RetrievalFetchFn;
  /** Skip redundant requireMembership when caller already verified active membership in this turn. */
  membershipVerified?: boolean;
}

const DEFAULT_KINDS: RetrievalSourceKind[] = [
  'entity',
  'memory',
  'interaction',
  'task',
  'record',
  'document',
  'generated_document',
  'message',
];

function parseSourceKey(raw: string): { sourceKind: RetrievalSourceKind; sourceId: string } | null {
  const sep = raw.indexOf(':');
  if (sep <= 0) return null;
  const kind = raw.slice(0, sep) as RetrievalSourceKind;
  const id = raw.slice(sep + 1);
  if (!id) return null;
  return { sourceKind: kind, sourceId: id };
}

function hitKey(kind: RetrievalSourceKind, id: string): string {
  return `${kind}:${id}`;
}

function firstChunk(chunks: string[]): string[] {
  return chunks.slice(0, 50);
}

export async function retrieveWorkspaceSources(
  env: RetrievalEnv,
  opts: RetrieveSourcesOptions,
): Promise<RetrieveSourcesResult> {
  const trimmedQuery = normalizeWhitespace(opts.query);
  const limit = Math.min(Math.max(opts.limit ?? 15, 1), 40);
  const kinds = opts.kinds && opts.kinds.length > 0 ? opts.kinds : DEFAULT_KINDS;
  const kindSet = new Set<RetrievalSourceKind>(kinds);

  if (!opts.membershipVerified) {
    await requireMembership(env.DB, opts.workspaceId, opts.actorUserId);
  }

  if (!trimmedQuery) {
    return {
      items: [],
      coverage: { lexicalUsed: false, semanticUsed: false },
    };
  }

  const ftsQuery = buildSafeFtsMatchQuery(trimmedQuery);
  const scopeToken = ftsScopeToken(opts.workspaceId);
  const wantExtra = kinds.some((k) => EXTRA_FTS_SOURCE_KINDS.has(k));
  const streamLimit = Math.min(Math.max(limit * 2, 16), 36);

  interface CandidateScore {
    sourceKind: RetrievalSourceKind;
    sourceId: string;
    score: number;
    matchedBy: Set<'lexical' | 'semantic'>;
    snippetHint?: string;
    titleHint?: string;
  }

  const candidates = new Map<string, CandidateScore>();
  const addRankHit = (
    kind: RetrievalSourceKind,
    id: string,
    rankIndex: number,
    channel: 'lexical' | 'semantic',
    weight = 1,
    snippetHint?: string,
    titleHint?: string,
  ): void => {
    if (!kindSet.has(kind) || !id) return;
    const key = hitKey(kind, id);
    const rrf = (weight * 1) / (60 + rankIndex + 1);
    const existing = candidates.get(key);
    if (existing) {
      existing.score += rrf;
      existing.matchedBy.add(channel);
      if (!existing.snippetHint && snippetHint) existing.snippetHint = snippetHint;
      if (!existing.titleHint && titleHint) existing.titleHint = titleHint;
    } else {
      candidates.set(key, {
        sourceKind: kind,
        sourceId: id,
        score: rrf,
        matchedBy: new Set([channel]),
        ...(snippetHint ? { snippetHint } : {}),
        ...(titleHint ? { titleHint } : {}),
      });
    }
  };

  let lexicalUsed = false;
  let semanticUsed = false;
  let semanticDegradedReason: string | undefined;

  const vectorIndex = resolveVectorizeIndex(env);
  const fetchFn = opts.fetchFn ?? env.EMBEDDING_TEST_FETCH;
  const cacheKey = trimmedQuery.toLowerCase();

  await Promise.all([
    // 1. Memory FTS stream
    (async () => {
      if (!ftsQuery || !kindSet.has('memory')) return;
      try {
        const { results } = await env.DB.prepare(
          `SELECT m.id, snippet(memory_entries_fts, 1, '', '', ' … ', 32) AS excerpt
           FROM memory_entries_fts f
           JOIN memory_entries m ON m.id = f.entry_id
           WHERE m.workspace_id = ? AND m.status = 'active'
             AND NOT EXISTS (
               SELECT 1 FROM memory_suppressions s
               WHERE s.workspace_id = m.workspace_id AND s.target_memory_id = m.id
             )
             AND (m.scope != 'member_in_workspace' OR m.subject_id = ?)
             AND memory_entries_fts MATCH ?
           ORDER BY bm25(memory_entries_fts)
           LIMIT ?`,
        )
          .bind(opts.workspaceId, opts.actorUserId, ftsQuery, streamLimit)
          .all<{ id: string; excerpt: string | null }>();
        lexicalUsed = true;
        (results ?? []).forEach((row, idx) => {
          addRankHit('memory', String(row.id), idx, 'lexical', 1, row.excerpt ?? undefined);
        });
      } catch {
        // Non-fatal: other streams still serve results
      }
    })(),

    // 2. Message FTS stream
    (async () => {
      if (!ftsQuery || !kindSet.has('message')) return;
      try {
        const { results } = await env.DB.prepare(
          `SELECT cm.id, snippet(chat_message_fts, 1, '', '', ' … ', 32) AS excerpt
           FROM chat_message_fts
           JOIN chat_messages cm ON cm.rowid = chat_message_fts.rowid
           WHERE scope_token MATCH ?
             AND cm.workspace_id = ?
             AND cm.author_kind = 'member'
             AND NOT EXISTS (
               SELECT 1 FROM memory_suppressions s
               WHERE s.workspace_id = cm.workspace_id AND s.source_message_id = cm.inbound_message_id
             )
             AND chat_message_fts MATCH ?
           ORDER BY bm25(chat_message_fts)
           LIMIT ?`,
        )
          .bind(scopeToken, opts.workspaceId, ftsQuery, streamLimit)
          .all<{ id: string; excerpt: string | null }>();
        lexicalUsed = true;
        (results ?? []).forEach((row, idx) => {
          addRankHit('message', String(row.id), idx, 'lexical', 1, row.excerpt ?? undefined);
        });
      } catch {
        // Non-fatal
      }
    })(),

    // 3. Extra entities/interactions/tasks/records/documents FTS stream
    (async () => {
      if (!ftsQuery || !wantExtra) return;
      try {
        const { results } = await env.DB.prepare(
          `SELECT source_key, title, snippet(retrieval_extra_fts, 3, '', '', ' … ', 32) AS excerpt
           FROM retrieval_extra_fts
           WHERE scope_token = ? AND retrieval_extra_fts MATCH ?
           ORDER BY bm25(retrieval_extra_fts)
           LIMIT ?`,
        )
          .bind(scopeToken, ftsQuery, streamLimit)
          .all<{ source_key: string; title: string | null; excerpt: string | null }>();
        lexicalUsed = true;
        (results ?? []).forEach((row, idx) => {
          const parsed = parseSourceKey(String(row.source_key));
          if (!parsed) return;
          addRankHit(
            parsed.sourceKind,
            parsed.sourceId,
            idx,
            'lexical',
            1,
            row.excerpt ?? undefined,
            row.title ?? undefined,
          );
        });
      } catch {
        // Non-fatal
      }
    })(),

    // 4. Dense Vectorize semantic stream
    (async () => {
      if (!vectorIndex || trimmedQuery.length < 3) return;
      try {
        let queryVector = opts.vectorCache?.get(cacheKey);
        if (!queryVector) {
          const keyRes = await resolveGeminiEmbeddingCredential(env.DB, {
            workspaceId: opts.workspaceId,
            actorUserId: opts.actorUserId,
            wrappingKeyMaterial: env.CREDENTIALS_KEY,
            platformGeminiKey: env.GEMINI_API_KEY,
          });
          if (!keyRes.key) {
            semanticDegradedReason = keyRes.reason ?? 'missing_key';
            return;
          }
          const emb = await embedQueryText(keyRes.key, trimmedQuery, {
            fetchFn,
            timeoutMs: opts.budgetMs ?? 1200,
          });
          if (!emb.ok) {
            semanticDegradedReason = emb.reason;
            return;
          }
          queryVector = emb.vector;
          opts.vectorCache?.set(cacheKey, queryVector);
        }

        const vRes = await vectorIndex.query(queryVector, {
          topK: Math.min(Math.max(limit * 3, 18), 30),
          filter: { workspace_id: opts.workspaceId },
          returnMetadata: 'all',
        });

        const matches = vRes.matches ?? [];
        const unresolvedIds: string[] = [];
        const matchMeta: Array<{
          vectorId: string;
          kind?: RetrievalSourceKind;
          id?: string;
          idx: number;
        }> = [];

        matches.forEach((m, idx) => {
          const meta = m.metadata as { workspace_id?: unknown; source_kind?: unknown; source_id?: unknown } | undefined;
          if (meta?.workspace_id && meta.workspace_id !== opts.workspaceId) return;
          if (typeof meta?.source_kind === 'string' && typeof meta?.source_id === 'string') {
            matchMeta.push({
              vectorId: m.id,
              kind: meta.source_kind as RetrievalSourceKind,
              id: meta.source_id,
              idx,
            });
          } else {
            unresolvedIds.push(m.id);
            matchMeta.push({ vectorId: m.id, idx });
          }
        });

        const chunkLookup = new Map<
          string,
          { kind: RetrievalSourceKind; id: string; text: string; title: string | null }
        >();

        if (matches.length > 0) {
          const allVectorIds = firstChunk(matches.map((m) => m.id));
          if (allVectorIds.length > 0) {
            const ph = allVectorIds.map(() => '?').join(',');
            const { results: chunkRows } = await env.DB.prepare(
              `SELECT vector_id, source_kind, source_id, chunk_text, title
               FROM retrieval_chunks
               WHERE workspace_id = ? AND state = 'active' AND vector_id IN (${ph})`,
            )
              .bind(opts.workspaceId, ...allVectorIds)
              .all<{
                vector_id: string;
                source_kind: RetrievalSourceKind;
                source_id: string;
                chunk_text: string;
                title: string | null;
              }>();
            for (const cr of chunkRows ?? []) {
              chunkLookup.set(cr.vector_id, {
                kind: cr.source_kind,
                id: cr.source_id,
                text: cr.chunk_text,
                title: cr.title,
              });
            }
          }
        }

        semanticUsed = true;
        for (const item of matchMeta) {
          const chunk = chunkLookup.get(item.vectorId);
          const kind = chunk?.kind ?? item.kind;
          const id = chunk?.id ?? item.id;
          if (!kind || !id) continue;
          // If unresolved and not present as active in D1, ignore stale vector
          if (!chunk && unresolvedIds.includes(item.vectorId)) continue;
          addRankHit(
            kind,
            id,
            item.idx,
            'semantic',
            1.1,
            chunk?.text.slice(0, 260),
            chunk?.title ?? undefined,
          );
        }
      } catch {
        semanticDegradedReason = 'vector_query_failed';
      }
    })(),
  ]);

  if (candidates.size === 0) {
    return {
      items: [],
      coverage: {
        lexicalUsed,
        semanticUsed,
        ...(semanticDegradedReason ? { semanticDegradedReason } : {}),
      },
    };
  }

  // Rank candidates and hydrate top pool from authoritative canonical D1 tables
  const topCandidates = [...candidates.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.min(Math.max(limit * 2, 16), 40));

  const idsByKind = new Map<RetrievalSourceKind, string[]>();
  for (const cand of topCandidates) {
    const arr = idsByKind.get(cand.sourceKind) ?? [];
    arr.push(cand.sourceId);
    idsByKind.set(cand.sourceKind, arr);
  }

  const hydrated = new Map<string, Omit<RetrievedSourceHit, 'score' | 'matchedBy'>>();
  const entityIdFilter = opts.entityIds && opts.entityIds.length > 0 ? new Set(opts.entityIds) : null;
  const nowIso = new Date().toISOString();

  await Promise.all([
    // Entities
    (async () => {
      const ids = firstChunk(idsByKind.get('entity') ?? []);
      if (ids.length === 0) return;
      const ph = ids.map(() => '?').join(',');
      const { results } = await env.DB.prepare(
        `SELECT e.id, e.name, e.kind, e.status, e.updated_at,
                (SELECT s.value_text FROM entity_state s
                 WHERE s.workspace_id = e.workspace_id AND s.entity_id = e.id
                   AND s.field_name = 'company' AND s.state = 'clear') AS company
         FROM entities e
         WHERE e.workspace_id = ? AND e.id IN (${ph})
           AND NOT EXISTS (
             SELECT 1 FROM entity_redirects r
             WHERE r.workspace_id = e.workspace_id AND r.source_entity_id = e.id
           )`,
      )
        .bind(opts.workspaceId, ...ids)
        .all<{
          id: string;
          name: string;
          kind: string | null;
          status: string | null;
          updated_at: string;
          company: string | null;
        }>();
      for (const e of results ?? []) {
        if (entityIdFilter && !entityIdFilter.has(e.id)) continue;
        hydrated.set(hitKey('entity', e.id), {
          sourceKind: 'entity',
          sourceId: e.id,
          title: e.name,
          snippet: buildEntityText({
            name: e.name,
            kind: e.kind,
            status: e.status,
            fields: e.company ? [{ field_name: 'company', value_text: e.company }] : [],
          }),
          detail: [e.kind || 'lead', e.status, e.company].filter(Boolean).join(' · '),
          entityId: e.id,
          entityName: e.name,
          occurredAt: e.updated_at,
          extra: { kind: e.kind, status: e.status, company: e.company },
        });
      }
    })(),

    // Memories
    (async () => {
      const ids = firstChunk(idsByKind.get('memory') ?? []);
      if (ids.length === 0) return;
      const ph = ids.map(() => '?').join(',');
      const { results } = await env.DB.prepare(
        `SELECT m.id, m.scope, m.subject_id, m.category, m.content, m.observed_at, m.created_at,
                m.source_event_id, m.source_message_id, m.author_user_id, m.business_revision,
                e.name AS entity_name
         FROM memory_entries m
         LEFT JOIN entities e ON e.workspace_id = m.workspace_id AND e.id = m.subject_id
         WHERE m.workspace_id = ? AND m.id IN (${ph}) AND m.status = 'active'
           AND NOT EXISTS (
             SELECT 1 FROM memory_suppressions s
             WHERE s.workspace_id = m.workspace_id AND s.target_memory_id = m.id
           )
           AND (m.scope != 'member_in_workspace' OR m.subject_id = ?)`,
      )
        .bind(opts.workspaceId, ...ids, opts.actorUserId)
        .all<{
          id: string;
          scope: string;
          subject_id: string | null;
          category: string;
          content: string;
          observed_at: string;
          created_at: string;
          source_event_id: string | null;
          source_message_id: string | null;
          author_user_id: string | null;
          business_revision: number;
          entity_name: string | null;
        }>();
      for (const m of results ?? []) {
        if (entityIdFilter && (!m.subject_id || !entityIdFilter.has(m.subject_id))) continue;
        hydrated.set(hitKey('memory', m.id), {
          sourceKind: 'memory',
          sourceId: m.id,
          title: m.entity_name ? `${m.entity_name} · ${m.category}` : m.category,
          snippet: m.content,
          detail: m.scope,
          entityId: m.subject_id,
          entityName: m.entity_name,
          authorUserId: m.author_user_id,
          occurredAt: m.observed_at,
          extra: {
            scope: m.scope,
            category: m.category,
            content: m.content,
            source_event_id: m.source_event_id,
            source_message_id: m.source_message_id,
            created_at: m.created_at,
            business_revision: m.business_revision,
          },
        });
      }
    })(),

    // Interactions
    (async () => {
      const ids = firstChunk(idsByKind.get('interaction') ?? []);
      if (ids.length === 0) return;
      const ph = ids.map(() => '?').join(',');
      const { results } = await env.DB.prepare(
        `SELECT i.root_event_id, COALESCE(r.target_entity_id, i.entity_id) AS entity_id,
                i.kind, i.occurred_at, i.head_value_json, e.payload_json,
                u.display_name AS actor_name, ent.name AS entity_name
         FROM interaction_state i
         LEFT JOIN entity_redirects r ON r.workspace_id = i.workspace_id AND r.source_entity_id = i.entity_id
         LEFT JOIN events e ON e.workspace_id = i.workspace_id AND e.id = i.head_event_id
         LEFT JOIN users u ON u.id = e.actor_user_id
         LEFT JOIN entities ent ON ent.workspace_id = i.workspace_id AND ent.id = COALESCE(r.target_entity_id, i.entity_id)
         WHERE i.workspace_id = ? AND i.root_event_id IN (${ph}) AND i.state = 'active'`,
      )
        .bind(opts.workspaceId, ...ids)
        .all<{
          root_event_id: string;
          entity_id: string | null;
          kind: string;
          occurred_at: string;
          head_value_json: string | null;
          payload_json: string | null;
          actor_name: string | null;
          entity_name: string | null;
        }>();
      for (const inter of results ?? []) {
        if (entityIdFilter && (!inter.entity_id || !entityIdFilter.has(inter.entity_id))) continue;
        const formatted = buildInteractionText({
          kind: inter.kind,
          entityName: inter.entity_name,
          occurredAt: inter.occurred_at,
          headValueJson: inter.head_value_json,
          payloadJson: inter.payload_json,
        });
        hydrated.set(hitKey('interaction', inter.root_event_id), {
          sourceKind: 'interaction',
          sourceId: inter.root_event_id,
          title: formatted.split('\n')[0] || inter.kind,
          snippet: formatted.split('\n').slice(1).join(' ') || formatted,
          detail: [inter.entity_name ? `For ${inter.entity_name}` : null, inter.actor_name ? `by ${inter.actor_name}` : null]
            .filter(Boolean)
            .join(' · '),
          entityId: inter.entity_id,
          entityName: inter.entity_name,
          authorName: inter.actor_name,
          occurredAt: inter.occurred_at,
          extra: {
            kind: inter.kind,
            head_value_json: inter.head_value_json,
            payload_json: inter.payload_json,
          },
        });
      }
    })(),

    // Tasks
    (async () => {
      const ids = firstChunk(idsByKind.get('task') ?? []);
      if (ids.length === 0) return;
      const ph = ids.map(() => '?').join(',');
      const { results } = await env.DB.prepare(
        `SELECT t.id, t.title, t.status, t.due_local_date, t.due_instant, t.entity_id, t.updated_at,
                e.name AS entity_name
         FROM tasks t
         LEFT JOIN entities e ON e.workspace_id = t.workspace_id AND e.id = t.entity_id
         WHERE t.workspace_id = ? AND t.id IN (${ph}) AND t.status != 'cancelled'`,
      )
        .bind(opts.workspaceId, ...ids)
        .all<{
          id: string;
          title: string;
          status: string;
          due_local_date: string | null;
          due_instant: string | null;
          entity_id: string | null;
          updated_at: string;
          entity_name: string | null;
        }>();
      for (const t of results ?? []) {
        if (entityIdFilter && (!t.entity_id || !entityIdFilter.has(t.entity_id))) continue;
        const due = t.due_local_date || t.due_instant;
        hydrated.set(hitKey('task', t.id), {
          sourceKind: 'task',
          sourceId: t.id,
          title: t.title,
          snippet: [t.status, due ? `Due: ${due}` : null, t.entity_name ? `For ${t.entity_name}` : null]
            .filter(Boolean)
            .join(' · '),
          detail: [t.status, due ? `Due: ${due}` : null, t.entity_name ? `For ${t.entity_name}` : null]
            .filter(Boolean)
            .join(' · '),
          entityId: t.entity_id,
          entityName: t.entity_name,
          occurredAt: due || t.updated_at,
          extra: { status: t.status, due_local_date: t.due_local_date, due_instant: t.due_instant },
        });
      }
    })(),

    // Records
    (async () => {
      const ids = firstChunk(idsByKind.get('record') ?? []);
      if (ids.length === 0) return;
      const ph = ids.map(() => '?').join(',');
      const { results } = await env.DB.prepare(
        `SELECT r.id, r.list_id, r.updated_at, l.name AS list_name
         FROM records_rows r
         JOIN records_lists l ON l.workspace_id = r.workspace_id AND l.id = r.list_id
         WHERE r.workspace_id = ? AND r.id IN (${ph}) AND r.status = 'active' AND l.status = 'active'`,
      )
        .bind(opts.workspaceId, ...ids)
        .all<{ id: string; list_id: string; updated_at: string; list_name: string }>();
      for (const r of results ?? []) {
        const cand = candidates.get(hitKey('record', r.id));
        hydrated.set(hitKey('record', r.id), {
          sourceKind: 'record',
          sourceId: r.id,
          title: r.list_name,
          snippet: cand?.snippetHint || 'Information row',
          detail: `Information list · ${r.list_name}`,
          occurredAt: r.updated_at,
          extra: { list_id: r.list_id, list_name: r.list_name },
        });
      }
    })(),

    // Uploaded PDF Documents
    (async () => {
      const ids = firstChunk(idsByKind.get('document') ?? []);
      if (ids.length === 0) return;
      const ph = ids.map(() => '?').join(',');
      const { results } = await env.DB.prepare(
        `SELECT d.media_id, d.updated_at, m.filename, m.content_type,
                (SELECT l.entity_id FROM attachment_links l
                 WHERE l.workspace_id = d.workspace_id AND l.media_id = d.media_id AND l.state = 'active'
                 LIMIT 1) AS entity_id
         FROM document_extractions d
         JOIN media_objects m ON m.id = d.media_id AND m.workspace_id = d.workspace_id
         WHERE d.workspace_id = ? AND d.media_id IN (${ph})
           AND d.state IN ('ready', 'needs_visual')
           AND m.state = 'ready' AND m.deletion_claimed_at IS NULL
           AND (m.retained = 1 OR m.expires_at > ?)`,
      )
        .bind(opts.workspaceId, ...ids, nowIso)
        .all<{
          media_id: string;
          updated_at: string;
          filename: string | null;
          content_type: string | null;
          entity_id: string | null;
        }>();
      for (const d of results ?? []) {
        if (entityIdFilter && (!d.entity_id || !entityIdFilter.has(d.entity_id))) continue;
        const cand = candidates.get(hitKey('document', d.media_id));
        hydrated.set(hitKey('document', d.media_id), {
          sourceKind: 'document',
          sourceId: d.media_id,
          title: d.filename || 'Document',
          snippet: cand?.snippetHint || 'Extracted PDF document',
          detail: d.content_type || 'application/pdf',
          entityId: d.entity_id,
          documentId: d.media_id,
          occurredAt: d.updated_at,
        });
      }
    })(),

    // Generated Documents
    (async () => {
      const ids = firstChunk(idsByKind.get('generated_document') ?? []);
      if (ids.length === 0) return;
      const ph = ids.map(() => '?').join(',');
      const { results } = await env.DB.prepare(
        `SELECT g.id, g.title AS doc_title, g.source_chat_id, r.title AS rev_title, r.updated_at
         FROM generated_documents g
         JOIN document_revisions r ON r.workspace_id = g.workspace_id AND r.id = g.current_revision_id
         WHERE g.workspace_id = ? AND g.id IN (${ph}) AND r.render_state != 'draft'`,
      )
        .bind(opts.workspaceId, ...ids)
        .all<{
          id: string;
          doc_title: string;
          source_chat_id: string;
          rev_title: string;
          updated_at: string;
        }>();
      for (const g of results ?? []) {
        const cand = candidates.get(hitKey('generated_document', g.id));
        hydrated.set(hitKey('generated_document', g.id), {
          sourceKind: 'generated_document',
          sourceId: g.id,
          title: g.rev_title || g.doc_title,
          snippet: cand?.snippetHint || 'Generated document',
          detail: 'Generated document',
          chatId: g.source_chat_id,
          documentId: g.id,
          occurredAt: g.updated_at,
        });
      }
    })(),

    // Messages
    (async () => {
      const ids = firstChunk(idsByKind.get('message') ?? []);
      if (ids.length === 0) return;
      const ph = ids.map(() => '?').join(',');
      const { results } = await env.DB.prepare(
        `SELECT cm.id, cm.inbound_message_id, cm.chat_id, cm.author_user_id, cm.content_text,
                cm.sequence, cm.created_at, c.title AS chat_title, u.display_name AS author_name
         FROM chat_messages cm
         LEFT JOIN chats c ON c.id = cm.chat_id AND c.workspace_id = cm.workspace_id
         LEFT JOIN users u ON u.id = cm.author_user_id
         WHERE cm.workspace_id = ? AND cm.id IN (${ph})
           AND cm.author_kind = 'member'
           AND (cm.inbound_message_id IS NULL OR NOT EXISTS (
             SELECT 1 FROM memory_suppressions s
             WHERE s.workspace_id = cm.workspace_id AND s.source_message_id = cm.inbound_message_id
           ))`,
      )
        .bind(opts.workspaceId, ...ids)
        .all<{
          id: string;
          inbound_message_id: string | null;
          chat_id: string;
          author_user_id: string | null;
          content_text: string;
          sequence: number;
          created_at: string;
          chat_title: string | null;
          author_name: string | null;
        }>();
      for (const m of results ?? []) {
        const cand = candidates.get(hitKey('message', m.id));
        hydrated.set(hitKey('message', m.id), {
          sourceKind: 'message',
          sourceId: m.id,
          title: m.chat_title || 'Conversation',
          snippet: cand?.snippetHint || m.content_text.slice(0, 220),
          detail: m.author_name ? `From ${m.author_name}` : undefined,
          chatId: m.chat_id,
          chatTitle: m.chat_title,
          messageId: m.id,
          authorUserId: m.author_user_id,
          authorName: m.author_name,
          occurredAt: m.created_at,
          extra: {
            inbound_message_id: m.inbound_message_id,
            sequence: m.sequence,
            content_text: m.content_text,
          },
        });
      }
    })(),
  ]);

  const items: RetrievedSourceHit[] = [];
  for (const cand of topCandidates) {
    const base = hydrated.get(hitKey(cand.sourceKind, cand.sourceId));
    if (!base) continue;
    items.push({
      ...base,
      score: cand.score,
      matchedBy: [...cand.matchedBy],
    });
    if (items.length >= limit) break;
  }

  return {
    items,
    coverage: {
      lexicalUsed,
      semanticUsed,
      ...(semanticDegradedReason ? { semanticDegradedReason } : {}),
    },
  };
}
