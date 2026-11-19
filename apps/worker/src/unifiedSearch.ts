/**
 * Unified workspace search across entities (including active phone/email contacts),
 * notes & quotes, tasks, files, and conversation history.
 */

import type { UnifiedSearchResponse, UnifiedSearchResultItem } from '@otis/contracts';
import { contactComparison } from '@otis/ledger';
import { searchWorkspaceHistory } from './conversationSearch.js';
import { retrieveWorkspaceSources, type RetrievalEnv, type RetrievedSourceHit } from './retrieval/index.js';

type FailedSearchCategory = NonNullable<UnifiedSearchResponse['failed_categories']>[number];

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function buildContactLikePattern(trimmed: string): string {
  if (trimmed.includes('@')) {
    return `%${escapeLike(contactComparison('email', trimmed).toLowerCase())}%`;
  }
  if (/\d/.test(trimmed)) {
    const normalizedPhone = contactComparison('phone', trimmed);
    if (normalizedPhone.length > 0) {
      return `%${escapeLike(normalizedPhone.toLowerCase())}%`;
    }
  }
  return `%${escapeLike(trimmed.toLowerCase())}%`;
}

export async function unifiedWorkspaceSearch(
  db: D1Database,
  workspaceId: string,
  userId: string,
  queryText: string,
  limitPerCategory = 5,
  retrieval?: { env?: Partial<RetrievalEnv>; vectorCache?: Map<string, number[]> },
): Promise<UnifiedSearchResponse> {
  const trimmed = queryText.trim();
  if (!trimmed) {
    return {
      query: '',
      categories: {
        entities: [],
        notes: [],
        quotes: [],
        tasks: [],
        files: [],
        chats: [],
      },
      total_matches: 0,
      returned_count: 0,
      count_kind: 'returned',
    };
  }

  const likePattern = `%${escapeLike(trimmed)}%`;
  const contactLikePattern = buildContactLikePattern(trimmed);
  const failedCategories: FailedSearchCategory[] = [];
  const entityNameMap = new Map<string, string>();

  interface RawInteractionRow {
    interaction_id: string;
    entity_id: string | null;
    kind: string;
    occurred_at: string;
    actor_name: string | null;
    head_value_json: string | null;
    payload_json: string | null;
  }
  interface RawTaskRow {
    id: string;
    title: string;
    status: string;
    due_local_date: string | null;
    due_instant: string | null;
    entity_id: string | null;
  }
  interface RawFileRow {
    id: string;
    filename: string | null;
    content_type: string | null;
    entity_id: string | null;
  }

  const entityResults: UnifiedSearchResultItem[] = [];
  const chatResults: UnifiedSearchResultItem[] = [];
  let rawInteractions: RawInteractionRow[] = [];
  let rawTasks: RawTaskRow[] = [];
  let rawFiles: RawFileRow[] = [];
  let hybridHits: RetrievedSourceHit[] = [];

  await Promise.all([
    // Hybrid FTS5 + dense semantic search (runs concurrently; non-fatal if semantic index absent)
    (async () => {
      try {
        const res = await retrieveWorkspaceSources(
          { DB: db, ...retrieval?.env },
          {
            workspaceId,
            actorUserId: userId,
            query: trimmed,
            limit: Math.min(limitPerCategory * 4, 24),
            vectorCache: retrieval?.vectorCache,
            budgetMs: 1200,
          },
        );
        hybridHits = res.items;
      } catch {
        hybridHits = [];
      }
    })(),

    // 1. Entities (name, company/address state, aliases, and active phone/email contacts)
    (async () => {
      try {
        const { results } = await db
          .prepare(
            `SELECT e.id, e.name, e.kind, e.status,
                    (SELECT s.value_text FROM entity_state s
                     WHERE s.workspace_id = e.workspace_id AND s.entity_id = e.id
                       AND s.field_name = 'company' AND s.state = 'clear') AS company,
                    (SELECT c.value FROM entity_contacts c
                     WHERE c.workspace_id = e.workspace_id AND c.entity_id = e.id
                       AND c.state = 'active'
                       AND (c.value LIKE ? ESCAPE '\\' OR LOWER(c.comparison_key) LIKE ? ESCAPE '\\')
                     ORDER BY c.is_primary DESC LIMIT 1) AS matched_contact
             FROM entities e
             WHERE e.workspace_id = ?
               AND NOT EXISTS (
                 SELECT 1 FROM entity_redirects redirect
                 WHERE redirect.workspace_id = e.workspace_id AND redirect.source_entity_id = e.id
               )
               AND (
                 e.name LIKE ? ESCAPE '\\'
                 OR EXISTS (
                   SELECT 1 FROM entity_state s
                   WHERE s.workspace_id = e.workspace_id AND s.entity_id = e.id
                     AND s.field_name IN ('company', 'address')
                     AND s.state = 'clear'
                     AND s.value_text LIKE ? ESCAPE '\\'
                 )
                 OR EXISTS (
                   SELECT 1 FROM entity_aliases a
                   WHERE a.workspace_id = e.workspace_id AND a.entity_id = e.id
                     AND a.alias LIKE ? ESCAPE '\\'
                 )
                 OR EXISTS (
                   SELECT 1 FROM entity_contacts c
                   WHERE c.workspace_id = e.workspace_id AND c.entity_id = e.id
                     AND c.state = 'active'
                     AND (c.value LIKE ? ESCAPE '\\' OR LOWER(c.comparison_key) LIKE ? ESCAPE '\\')
                 )
               )
             ORDER BY e.updated_at DESC LIMIT ?`,
          )
          .bind(
            likePattern,
            contactLikePattern,
            workspaceId,
            likePattern,
            likePattern,
            likePattern,
            likePattern,
            contactLikePattern,
            limitPerCategory,
          )
          .all<{
            id: string;
            name: string;
            kind?: string | null;
            status?: string | null;
            company?: string | null;
            matched_contact?: string | null;
          }>();

        for (const e of results ?? []) {
          entityNameMap.set(e.id, e.name);
          entityResults.push({
            id: e.id,
            category: 'entity',
            title: e.name,
            detail: [e.kind || 'lead', e.status, e.company, e.matched_contact].filter(Boolean).join(' · '),
            entityId: e.id,
            entityName: e.name,
          });
        }
      } catch (err) {
        failedCategories.push('entities');
        console.error('[unifiedSearch] entity search error:', err);
      }
    })(),

    // 2. Notes & Quotes (Interactions)
    (async () => {
      try {
        const { results } = await db
          .prepare(
            `SELECT i.root_event_id AS interaction_id, i.entity_id, i.kind, i.occurred_at,
                    u.display_name AS actor_name, i.head_value_json, e.payload_json
             FROM interaction_state i
             LEFT JOIN events e ON i.workspace_id = e.workspace_id AND i.head_event_id = e.id
             LEFT JOIN users u ON u.id = e.actor_user_id
             WHERE i.workspace_id = ? AND i.state = 'active'
               AND (i.head_value_json LIKE ? ESCAPE '\\' OR e.payload_json LIKE ? ESCAPE '\\')
             ORDER BY i.occurred_at DESC LIMIT ?`,
          )
          .bind(workspaceId, likePattern, likePattern, limitPerCategory * 2)
          .all<RawInteractionRow>();
        rawInteractions = results ?? [];
      } catch (err) {
        failedCategories.push('notes_quotes');
        console.error('[unifiedSearch] interactions search error:', err);
      }
    })(),

    // 3. Tasks
    (async () => {
      try {
        const { results } = await db
          .prepare(
            `SELECT id, title, status, due_local_date, due_instant, entity_id
             FROM tasks
             WHERE workspace_id = ? AND status != 'cancelled' AND title LIKE ? ESCAPE '\\'
             ORDER BY updated_at DESC LIMIT ?`,
          )
          .bind(workspaceId, likePattern, limitPerCategory)
          .all<RawTaskRow>();
        rawTasks = results ?? [];
      } catch (err) {
        failedCategories.push('tasks');
        console.error('[unifiedSearch] tasks search error:', err);
      }
    })(),

    // 4. Files
    (async () => {
      try {
        const { results } = await db
          .prepare(
            `SELECT m.id, m.filename, m.content_type, l.entity_id
             FROM media_objects m
             LEFT JOIN attachment_links l ON l.workspace_id = m.workspace_id AND l.media_id = m.id AND l.state = 'active'
             WHERE m.workspace_id = ? AND m.state NOT IN ('deleted', 'expired', 'rejected') AND m.filename LIKE ? ESCAPE '\\'
             ORDER BY m.updated_at DESC LIMIT ?`,
          )
          .bind(workspaceId, likePattern, limitPerCategory)
          .all<RawFileRow>();
        rawFiles = results ?? [];
      } catch (err) {
        failedCategories.push('files');
        console.error('[unifiedSearch] files search error:', err);
      }
    })(),

    // 5. Chats (conversations)
    (async () => {
      try {
        const chatSearch = await searchWorkspaceHistory(db, workspaceId, userId, {
          query: trimmed,
          limit: limitPerCategory,
          mode: 'relevance',
        });
        for (const item of chatSearch.items) {
          chatResults.push({
            id: item.message_id,
            category: 'chat',
            title: item.chat_title || 'Conversation',
            snippet: item.excerpt,
            detail: item.author_name ? `From ${item.author_name}` : undefined,
            date: item.recorded_at?.slice(0, 10),
            chatId: item.chat_id,
            messageId: item.message_id,
          });
        }
      } catch (err) {
        failedCategories.push('chats');
        console.error('[unifiedSearch] chats search error:', err);
      }
    })(),
  ]);

  // Resolve any missing entity names across interactions, tasks, and files in one batch
  const missingEntityIds = new Set<string>();
  for (const row of [...rawInteractions, ...rawTasks, ...rawFiles]) {
    if (row.entity_id && !entityNameMap.has(row.entity_id)) {
      missingEntityIds.add(row.entity_id);
    }
  }
  if (missingEntityIds.size > 0) {
    const ids = [...missingEntityIds].slice(0, 90);
    const placeholders = ids.map(() => '?').join(',');
    const { results: names } = await db
      .prepare(`SELECT id, name FROM entities WHERE workspace_id = ? AND id IN (${placeholders})`)
      .bind(workspaceId, ...ids)
      .all<{ id: string; name: string }>();
    for (const row of names ?? []) {
      entityNameMap.set(row.id, row.name);
    }
  }

  const noteResults: UnifiedSearchResultItem[] = [];
  const quoteResults: UnifiedSearchResultItem[] = [];
  for (const item of rawInteractions) {
    let text = '';
    let role = '';
    let amount = 0;
    let currency = '';

    try {
      const parsed = JSON.parse(item.head_value_json || item.payload_json || '{}') as Record<string, unknown>;
      text = String(parsed.text || parsed.summary || parsed.notes || parsed.description || '');
      role = String(parsed.role || '');
      amount = Number(parsed.amount || 0);
      currency = String(parsed.currency || '');
    } catch {
      text = String(item.head_value_json || '');
    }

    const entName = item.entity_id ? entityNameMap.get(item.entity_id) : undefined;
    if (item.kind === 'quote') {
      const quoteTitle = `${role === 'expected' ? 'Expected budget' : 'Offered quote'}: ${amount / 100} ${currency}`;
      quoteResults.push({
        id: item.interaction_id,
        category: 'quote',
        title: quoteTitle,
        snippet: text || undefined,
        detail: entName ? `For ${entName}` : undefined,
        date: item.occurred_at?.slice(0, 10),
        entityId: item.entity_id || undefined,
        entityName: entName,
      });
    } else {
      noteResults.push({
        id: item.interaction_id,
        category: 'note',
        title: text.length > 60 ? `${text.slice(0, 60)}…` : text || `${item.kind} entry`,
        snippet: text,
        detail: [entName ? `For ${entName}` : null, item.actor_name ? `by ${item.actor_name}` : null].filter(Boolean).join(' · '),
        date: item.occurred_at?.slice(0, 10),
        entityId: item.entity_id || undefined,
        entityName: entName,
      });
    }
  }

  const taskResults: UnifiedSearchResultItem[] = rawTasks.map((t) => {
    const entName = t.entity_id ? entityNameMap.get(t.entity_id) : undefined;
    const due = t.due_local_date || t.due_instant;
    return {
      id: t.id,
      category: 'task',
      title: t.title,
      detail: [t.status, due ? `Due: ${due}` : null, entName ? `For ${entName}` : null].filter(Boolean).join(' · '),
      date: due || undefined,
      entityId: t.entity_id || undefined,
      entityName: entName,
    };
  });

  const fileResults: UnifiedSearchResultItem[] = rawFiles.map((f) => {
    const entName = f.entity_id ? entityNameMap.get(f.entity_id) : undefined;
    return {
      id: f.id,
      category: 'file',
      title: f.filename || 'File',
      detail: [f.content_type, entName ? `For ${entName}` : null].filter(Boolean).join(' · '),
      entityId: f.entity_id || undefined,
      entityName: entName,
    };
  });

  const boundedEntities = [...entityResults];
  const seenEntityIds = new Set(boundedEntities.map((item) => item.id));
  const boundedNotes = [...noteResults];
  const seenNoteIds = new Set(boundedNotes.map((item) => item.id));
  const boundedQuotes = [...quoteResults];
  const seenQuoteIds = new Set(boundedQuotes.map((item) => item.id));
  const boundedTasks = [...taskResults];
  const seenTaskIds = new Set(boundedTasks.map((item) => item.id));
  const boundedFiles = [...fileResults];
  const seenFileIds = new Set(boundedFiles.map((item) => item.id));
  const boundedChats = [...chatResults];
  const seenChatIds = new Set(boundedChats.map((item) => item.id));

  for (const hit of hybridHits) {
    if (hit.sourceKind === 'entity' && !seenEntityIds.has(hit.sourceId) && boundedEntities.length < limitPerCategory) {
      seenEntityIds.add(hit.sourceId);
      boundedEntities.push({
        id: hit.sourceId,
        category: 'entity',
        title: hit.title,
        detail: hit.detail,
        entityId: hit.entityId ?? hit.sourceId,
        entityName: hit.entityName ?? hit.title,
      });
    } else if (hit.sourceKind === 'interaction') {
      const interKind = (hit.extra?.['kind'] as string | undefined) ?? 'note';
      if (interKind === 'quote') {
        if (!seenQuoteIds.has(hit.sourceId) && boundedQuotes.length < limitPerCategory) {
          seenQuoteIds.add(hit.sourceId);
          boundedQuotes.push({
            id: hit.sourceId,
            category: 'quote',
            title: hit.title,
            snippet: hit.snippet,
            detail: hit.detail,
            date: hit.occurredAt?.slice(0, 10),
            entityId: hit.entityId ?? undefined,
            entityName: hit.entityName ?? undefined,
          });
        }
      } else if (!seenNoteIds.has(hit.sourceId) && boundedNotes.length < limitPerCategory) {
        seenNoteIds.add(hit.sourceId);
        boundedNotes.push({
          id: hit.sourceId,
          category: 'note',
          title: hit.snippet.length > 60 ? `${hit.snippet.slice(0, 60)}…` : hit.title,
          snippet: hit.snippet,
          detail: hit.detail,
          date: hit.occurredAt?.slice(0, 10),
          entityId: hit.entityId ?? undefined,
          entityName: hit.entityName ?? undefined,
        });
      }
    } else if (hit.sourceKind === 'memory' && !seenNoteIds.has(hit.sourceId) && boundedNotes.length < limitPerCategory) {
      seenNoteIds.add(hit.sourceId);
      boundedNotes.push({
        id: hit.sourceId,
        category: 'note',
        title: hit.snippet.length > 60 ? `${hit.snippet.slice(0, 60)}…` : hit.title,
        snippet: hit.snippet,
        detail: hit.detail,
        date: hit.occurredAt?.slice(0, 10),
        entityId: hit.entityId ?? undefined,
        entityName: hit.entityName ?? undefined,
      });
    } else if (hit.sourceKind === 'task' && !seenTaskIds.has(hit.sourceId) && boundedTasks.length < limitPerCategory) {
      seenTaskIds.add(hit.sourceId);
      boundedTasks.push({
        id: hit.sourceId,
        category: 'task',
        title: hit.title,
        detail: hit.detail,
        date: hit.occurredAt?.slice(0, 10),
        entityId: hit.entityId ?? undefined,
        entityName: hit.entityName ?? undefined,
      });
    } else if ((hit.sourceKind === 'document' || hit.sourceKind === 'generated_document') && !seenFileIds.has(hit.sourceId) && boundedFiles.length < limitPerCategory) {
      seenFileIds.add(hit.sourceId);
      boundedFiles.push({
        id: hit.sourceId,
        category: 'file',
        title: hit.title,
        snippet: hit.snippet,
        detail: hit.detail,
        entityId: hit.entityId ?? undefined,
        entityName: hit.entityName ?? undefined,
        chatId: hit.chatId ?? undefined,
      });
    } else if (hit.sourceKind === 'message' && !seenChatIds.has(hit.sourceId) && boundedChats.length < limitPerCategory) {
      seenChatIds.add(hit.sourceId);
      boundedChats.push({
        id: hit.messageId ?? hit.sourceId,
        category: 'chat',
        title: hit.title,
        snippet: hit.snippet,
        detail: hit.detail,
        date: hit.occurredAt?.slice(0, 10),
        chatId: hit.chatId ?? undefined,
        messageId: hit.messageId ?? hit.sourceId,
      });
    }
  }

  const finalNotes = boundedNotes.slice(0, limitPerCategory);
  const finalQuotes = boundedQuotes.slice(0, limitPerCategory);
  const finalEntities = boundedEntities.slice(0, limitPerCategory);
  const finalTasks = boundedTasks.slice(0, limitPerCategory);
  const finalFiles = boundedFiles.slice(0, limitPerCategory);
  const finalChats = boundedChats.slice(0, limitPerCategory);

  const returnedCount =
    finalEntities.length +
    finalNotes.length +
    finalQuotes.length +
    finalTasks.length +
    finalFiles.length +
    finalChats.length;

  return {
    query: trimmed,
    categories: {
      entities: finalEntities,
      notes: finalNotes,
      quotes: finalQuotes,
      tasks: finalTasks,
      files: finalFiles,
      chats: finalChats,
    },
    total_matches: returnedCount,
    returned_count: returnedCount,
    count_kind: 'returned',
    ...(failedCategories.length > 0
      ? { partial: true, failed_categories: failedCategories }
      : {}),
  };
}
