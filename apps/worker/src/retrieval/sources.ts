/**
 * @otis/worker/retrieval/sources
 *
 * Transactional dirty/tombstone marking helpers and canonical per-source
 * content loaders across all 8 R19 source kinds.
 */

import { sha256 } from '@otis/identity';
import {
  buildEntityText,
  buildInteractionText,
  buildMemoryText,
  buildRecordRowText,
  buildTaskText,
  chunkLimitForKind,
  normalizeWhitespace,
  splitIntoChunks,
} from './chunker.js';
import { RETRIEVAL_PROFILE, type RetrievalSourceKind } from './profile.js';

export interface DirtySourceInput {
  workspaceId: string;
  sourceKind: RetrievalSourceKind;
  sourceId: string;
  ownerUserId?: string | null;
  chatId?: string | null;
  entityId?: string | null;
  sourceUpdatedAt?: string;
  deleted?: boolean;
}

export function dirtyRetrievalSourceStatement(
  db: D1Database,
  input: DirtySourceInput,
): D1PreparedStatement {
  const now = new Date().toISOString();
  const sourceUpdatedAt = input.sourceUpdatedAt ?? now;
  const deleted = input.deleted ? 1 : 0;
  return db
    .prepare(
      `INSERT INTO retrieval_sources (
         workspace_id, source_kind, source_id, owner_user_id, chat_id, entity_id,
         dirty, deleted, source_revision, indexed_revision, content_hash, profile_id,
         attempts, next_attempt_at, last_error, source_updated_at, indexed_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, 1, 0, NULL, ?, 0, NULL, NULL, ?, NULL, ?, ?)
       ON CONFLICT(workspace_id, source_kind, source_id) DO UPDATE SET
         owner_user_id = COALESCE(excluded.owner_user_id, retrieval_sources.owner_user_id),
         chat_id = COALESCE(excluded.chat_id, retrieval_sources.chat_id),
         entity_id = COALESCE(excluded.entity_id, retrieval_sources.entity_id),
         dirty = 1,
         deleted = excluded.deleted,
         source_revision = retrieval_sources.source_revision + 1,
         source_updated_at = excluded.source_updated_at,
         attempts = 0,
         next_attempt_at = NULL,
         last_error = NULL,
         updated_at = excluded.updated_at`,
    )
    .bind(
      input.workspaceId,
      input.sourceKind,
      input.sourceId,
      input.ownerUserId ?? null,
      input.chatId ?? null,
      input.entityId ?? null,
      deleted,
      RETRIEVAL_PROFILE.profileId,
      sourceUpdatedAt,
      now,
      now,
    );
}

export function publishRetrievalHint(
  ctx: ExecutionContext | undefined,
  env: { DISPATCH_QUEUE?: Queue<unknown>; ENVIRONMENT?: string },
  workspaceId: string,
): void {
  if (!env.DISPATCH_QUEUE || env.ENVIRONMENT === 'test') return;
  const task = env.DISPATCH_QUEUE
    .send({ kind: 'retrieval_index', workspace_id: workspaceId })
    .catch(() => undefined);
  if (ctx) ctx.waitUntil(task);
  else void task;
}

export type CanonicalSourceLoad =
  | {
      eligible: true;
      title: string | null;
      chunks: string[];
      joinedBody: string;
      contentHash: string;
      ownerUserId: string | null;
      chatId: string | null;
      entityId: string | null;
      occurredAt: string | null;
    }
  | {
      eligible: false;
    };

async function finalizeCanonical(params: {
  title: string | null;
  chunks: string[];
  ownerUserId?: string | null;
  chatId?: string | null;
  entityId?: string | null;
  occurredAt?: string | null;
}): Promise<CanonicalSourceLoad> {
  const cleanChunks = params.chunks.map((c) => normalizeWhitespace(c)).filter((c) => c.length > 0);
  if (cleanChunks.length === 0) return { eligible: false };
  const joinedBody = cleanChunks.join('\n\n');
  const contentHash = await sha256(JSON.stringify({ title: params.title ?? null, chunks: cleanChunks }));
  return {
    eligible: true,
    title: params.title,
    chunks: cleanChunks,
    joinedBody,
    contentHash,
    ownerUserId: params.ownerUserId ?? null,
    chatId: params.chatId ?? null,
    entityId: params.entityId ?? null,
    occurredAt: params.occurredAt ?? null,
  };
}

export async function loadCanonicalSource(
  db: D1Database,
  storage: R2Bucket | undefined,
  params: { workspaceId: string; sourceKind: RetrievalSourceKind; sourceId: string; nowIso?: string },
): Promise<CanonicalSourceLoad> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const limit = chunkLimitForKind(params.sourceKind);

  switch (params.sourceKind) {
    case 'entity': {
      const entity = await db
        .prepare(
          `SELECT e.id, e.name, e.kind, e.status, e.updated_at
           FROM entities e
           WHERE e.workspace_id = ? AND e.id = ?
             AND NOT EXISTS (
               SELECT 1 FROM entity_redirects r
               WHERE r.workspace_id = e.workspace_id AND r.source_entity_id = e.id
             )`,
        )
        .bind(params.workspaceId, params.sourceId)
        .first<{ id: string; name: string; kind: string | null; status: string | null; updated_at: string }>();
      if (!entity) return { eligible: false };

      const [aliasesRes, fieldsRes, contactsRes] = await Promise.all([
        db
          .prepare(`SELECT alias FROM entity_aliases WHERE workspace_id = ? AND entity_id = ? LIMIT 30`)
          .bind(params.workspaceId, entity.id)
          .all<{ alias: string }>(),
        db
          .prepare(
            `SELECT field_name, value_text FROM entity_state
             WHERE workspace_id = ? AND entity_id = ? AND state IN ('clear', 'disputed') LIMIT 40`,
          )
          .bind(params.workspaceId, entity.id)
          .all<{ field_name: string; value_text: string | null }>(),
        db
          .prepare(
            `SELECT method, value, label FROM entity_contacts
             WHERE workspace_id = ? AND entity_id = ? AND state = 'active' LIMIT 20`,
          )
          .bind(params.workspaceId, entity.id)
          .all<{ method: string; value: string; label: string | null }>(),
      ]);

      const text = buildEntityText({
        name: entity.name,
        kind: entity.kind,
        status: entity.status,
        aliases: (aliasesRes.results ?? []).map((a) => a.alias),
        fields: fieldsRes.results ?? [],
        contacts: contactsRes.results ?? [],
      });
      return finalizeCanonical({
        title: entity.name,
        chunks: splitIntoChunks(text, { maxChunks: limit }),
        entityId: entity.id,
        occurredAt: entity.updated_at,
      });
    }

    case 'memory': {
      const mem = await db
        .prepare(
          `SELECT m.id, m.scope, m.subject_id, m.category, m.content, m.author_user_id, m.observed_at,
                  e.name AS entity_name
           FROM memory_entries m
           LEFT JOIN entities e ON e.workspace_id = m.workspace_id AND e.id = m.subject_id
           WHERE m.workspace_id = ? AND m.id = ? AND m.status = 'active'
             AND NOT EXISTS (
               SELECT 1 FROM memory_suppressions s
               WHERE s.workspace_id = m.workspace_id AND s.target_memory_id = m.id
             )`,
        )
        .bind(params.workspaceId, params.sourceId)
        .first<{
          id: string;
          scope: string;
          subject_id: string | null;
          category: string;
          content: string;
          author_user_id: string | null;
          observed_at: string;
          entity_name: string | null;
        }>();
      if (!mem) return { eligible: false };

      const text = buildMemoryText({
        category: mem.category,
        scope: mem.scope,
        content: mem.content,
        entityName: mem.entity_name,
      });
      return finalizeCanonical({
        title: mem.entity_name || mem.category,
        chunks: splitIntoChunks(text, { maxChunks: limit }),
        ownerUserId: mem.scope === 'member_in_workspace' ? mem.subject_id : mem.author_user_id,
        entityId: mem.subject_id,
        occurredAt: mem.observed_at,
      });
    }

    case 'message': {
      const msg = await db
        .prepare(
          `SELECT cm.id, cm.chat_id, cm.author_user_id, cm.author_kind, cm.content_text,
                  cm.inbound_message_id, cm.created_at, c.title AS chat_title, mi.raw_payload
           FROM chat_messages cm
           LEFT JOIN chats c ON c.id = cm.chat_id AND c.workspace_id = cm.workspace_id
           LEFT JOIN messages_in mi ON mi.id = cm.inbound_message_id AND mi.workspace_id = cm.workspace_id
           WHERE cm.workspace_id = ? AND cm.id = ?
             AND cm.author_kind = 'member'
             AND (cm.inbound_message_id IS NULL OR NOT EXISTS (
               SELECT 1 FROM memory_suppressions s
               WHERE s.workspace_id = cm.workspace_id AND s.source_message_id = cm.inbound_message_id
             ))`,
        )
        .bind(params.workspaceId, params.sourceId)
        .first<{
          id: string;
          chat_id: string;
          author_user_id: string | null;
          author_kind: string;
          content_text: string;
          inbound_message_id: string | null;
          created_at: string;
          chat_title: string | null;
          raw_payload: string | null;
        }>();
      if (!msg) return { eligible: false };

      const trimmed = normalizeWhitespace(msg.content_text ?? '');
      if (!trimmed || trimmed.startsWith('/')) return { eligible: false };
      if (msg.raw_payload) {
        try {
          const parsed = JSON.parse(msg.raw_payload) as { presentation?: unknown };
          if (parsed.presentation === 'control') return { eligible: false };
        } catch {
          // Ignore malformed raw_payload
        }
      }
      return finalizeCanonical({
        title: msg.chat_title || 'Conversation',
        chunks: splitIntoChunks(trimmed, { maxChunks: limit }),
        ownerUserId: msg.author_user_id,
        chatId: msg.chat_id,
        occurredAt: msg.created_at,
      });
    }

    case 'interaction': {
      const inter = await db
        .prepare(
          `SELECT i.root_event_id, COALESCE(r.target_entity_id, i.entity_id) AS canonical_entity_id,
                  i.kind, i.occurred_at, i.head_value_json, e.payload_json, ent.name AS entity_name
           FROM interaction_state i
           LEFT JOIN entity_redirects r ON r.workspace_id = i.workspace_id AND r.source_entity_id = i.entity_id
           LEFT JOIN events e ON e.workspace_id = i.workspace_id AND e.id = i.head_event_id
           LEFT JOIN entities ent ON ent.workspace_id = i.workspace_id AND ent.id = COALESCE(r.target_entity_id, i.entity_id)
           WHERE i.workspace_id = ? AND i.root_event_id = ? AND i.state = 'active'`,
        )
        .bind(params.workspaceId, params.sourceId)
        .first<{
          root_event_id: string;
          canonical_entity_id: string | null;
          kind: string;
          occurred_at: string;
          head_value_json: string | null;
          payload_json: string | null;
          entity_name: string | null;
        }>();
      if (!inter) return { eligible: false };

      const text = buildInteractionText({
        kind: inter.kind,
        entityName: inter.entity_name,
        occurredAt: inter.occurred_at,
        headValueJson: inter.head_value_json,
        payloadJson: inter.payload_json,
      });
      return finalizeCanonical({
        title: inter.entity_name ? `${inter.kind} · ${inter.entity_name}` : inter.kind,
        chunks: splitIntoChunks(text, { maxChunks: limit }),
        entityId: inter.canonical_entity_id,
        occurredAt: inter.occurred_at,
      });
    }

    case 'task': {
      const task = await db
        .prepare(
          `SELECT t.id, t.title, t.status, t.due_local_date, t.due_instant, t.entity_id, t.updated_at,
                  e.name AS entity_name
           FROM tasks t
           LEFT JOIN entities e ON e.workspace_id = t.workspace_id AND e.id = t.entity_id
           WHERE t.workspace_id = ? AND t.id = ? AND t.status != 'cancelled'`,
        )
        .bind(params.workspaceId, params.sourceId)
        .first<{
          id: string;
          title: string;
          status: string;
          due_local_date: string | null;
          due_instant: string | null;
          entity_id: string | null;
          updated_at: string;
          entity_name: string | null;
        }>();
      if (!task) return { eligible: false };

      const text = buildTaskText({
        title: task.title,
        status: task.status,
        entityName: task.entity_name,
        dueLocalDate: task.due_local_date,
        dueInstant: task.due_instant,
      });
      return finalizeCanonical({
        title: task.title,
        chunks: splitIntoChunks(text, { maxChunks: limit }),
        entityId: task.entity_id,
        occurredAt: task.updated_at,
      });
    }

    case 'record': {
      const row = await db
        .prepare(
          `SELECT r.id, r.list_id, r.status, r.updated_at, l.name AS list_name, l.status AS list_status
           FROM records_rows r
           JOIN records_lists l ON l.workspace_id = r.workspace_id AND l.id = r.list_id
           WHERE r.workspace_id = ? AND r.id = ?`,
        )
        .bind(params.workspaceId, params.sourceId)
        .first<{
          id: string;
          list_id: string;
          status: string;
          updated_at: string;
          list_name: string;
          list_status: string;
        }>();
      if (!row || row.status !== 'active' || row.list_status !== 'active') {
        return { eligible: false };
      }

      const { results: vals } = await db
        .prepare(
          `SELECT v.value_text, v.value_json, c.core_binding_json, fd.display_label, fd.field_name
           FROM records_values v
           LEFT JOIN records_list_columns c ON c.workspace_id = v.workspace_id AND c.id = v.column_id
           LEFT JOIN field_defs fd ON fd.workspace_id = c.workspace_id AND fd.id = c.field_id
           WHERE v.workspace_id = ? AND v.row_id = ?
           ORDER BY c.position ASC LIMIT 50`,
        )
        .bind(params.workspaceId, row.id)
        .all<{
          value_text: string | null;
          value_json: string | null;
          core_binding_json: string | null;
          display_label: string | null;
          field_name: string | null;
        }>();

      const cells: Array<{ columnName: string; displayValue: string }> = [];
      for (const v of vals ?? []) {
        let colName = v.display_label || v.field_name || '';
        if (!colName && v.core_binding_json) {
          try {
            const parsed = JSON.parse(v.core_binding_json) as { label?: string; field_name?: string };
            colName = parsed.label || parsed.field_name || '';
          } catch {
            // ignore
          }
        }
        let val = v.value_text?.trim() ?? '';
        if (!val && v.value_json) {
          try {
            const parsed = JSON.parse(v.value_json);
            if (typeof parsed === 'string' || typeof parsed === 'number' || typeof parsed === 'boolean') {
              val = String(parsed);
            }
          } catch {
            // ignore
          }
        }
        if (val) {
          cells.push({ columnName: colName || 'value', displayValue: val });
        }
      }

      const text = buildRecordRowText({ listTitle: row.list_name, status: row.status, cells });
      return finalizeCanonical({
        title: row.list_name,
        chunks: splitIntoChunks(text, { maxChunks: limit }),
        occurredAt: row.updated_at,
      });
    }

    case 'document': {
      const doc = await db
        .prepare(
          `SELECT d.media_id, d.state, d.result_key, d.updated_at,
                  m.filename, m.state AS media_state, m.retained, m.expires_at, m.deletion_claimed_at,
                  (SELECT l.entity_id FROM attachment_links l
                   WHERE l.workspace_id = d.workspace_id AND l.media_id = d.media_id AND l.state = 'active'
                   LIMIT 1) AS entity_id
           FROM document_extractions d
           JOIN media_objects m ON m.id = d.media_id AND m.workspace_id = d.workspace_id
           WHERE d.workspace_id = ? AND d.media_id = ?`,
        )
        .bind(params.workspaceId, params.sourceId)
        .first<{
          media_id: string;
          state: string;
          result_key: string | null;
          updated_at: string;
          filename: string | null;
          media_state: string;
          retained: number;
          expires_at: string;
          deletion_claimed_at: string | null;
          entity_id: string | null;
        }>();
      if (
        !doc ||
        !['ready', 'needs_visual'].includes(doc.state) ||
        !doc.result_key ||
        doc.media_state !== 'ready' ||
        doc.deletion_claimed_at ||
        (doc.retained !== 1 && doc.expires_at <= nowIso) ||
        !storage
      ) {
        return { eligible: false };
      }

      const obj = await storage.get(doc.result_key);
      if (!obj) return { eligible: false };
      let sections: string[] = [];
      try {
        const parsed = await obj.json<unknown>();
        if (Array.isArray(parsed)) {
          sections = parsed.filter((s): s is string => typeof s === 'string');
        }
      } catch {
        return { eligible: false };
      }
      const chunks = splitIntoChunks(sections.join('\n\n'), { maxChunks: limit });
      return finalizeCanonical({
        title: doc.filename || 'Document',
        chunks,
        entityId: doc.entity_id,
        occurredAt: doc.updated_at,
      });
    }

    case 'generated_document': {
      const gen = await db
        .prepare(
          `SELECT g.id, g.title AS doc_title, g.source_chat_id, r.id AS revision_id,
                  r.title AS rev_title, r.source_key, r.render_state, r.updated_at
           FROM generated_documents g
           JOIN document_revisions r ON r.workspace_id = g.workspace_id AND r.id = g.current_revision_id
           WHERE g.workspace_id = ? AND g.id = ?`,
        )
        .bind(params.workspaceId, params.sourceId)
        .first<{
          id: string;
          doc_title: string;
          source_chat_id: string;
          revision_id: string;
          rev_title: string;
          source_key: string | null;
          render_state: string;
          updated_at: string;
        }>();
      if (!gen || !gen.source_key || gen.render_state === 'draft' || !storage) {
        return { eligible: false };
      }

      const obj = await storage.get(gen.source_key);
      if (!obj) return { eligible: false };
      const markdown = await obj.text();
      return finalizeCanonical({
        title: gen.rev_title || gen.doc_title,
        chunks: splitIntoChunks(markdown, { maxChunks: limit }),
        chatId: gen.source_chat_id,
        occurredAt: gen.updated_at,
      });
    }
  }
}
