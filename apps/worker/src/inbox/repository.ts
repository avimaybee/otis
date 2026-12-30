/**
 * @otis/worker/inbox/repository
 * Conversation storage, chats, messages, and atomic message acceptance.
 * In accordance with docs/contracts.md and docs/archive/plans/004-inbound-routing.md.
 */

import type {
  Chat,
  ChatMessage,
  ChatListResponse,
  AcceptMessageResponse,
  RecordsContext,
} from '@otis/contracts';
import { DEFAULT_CHAT_MODEL, DOMAIN_BOUNDS, IMAGE_BOUNDS, DOCUMENT_BOUNDS, STEERING_BOUNDS, validateRecordsContext } from '@otis/contracts';
import { sha256 } from '@otis/identity';
import { dirtyRetrievalSourceStatement } from '../retrieval/index.js';
import { PRODUCTION_REGISTRY } from '@otis/agent';
import { resolveModelForChat, resolveVoiceRouteForWorkspace, type PlatformKeys } from '../providers/service.js';
import {
  loadMediaRow,
  imageAttachmentGuardStatement,
  linkImageAttachmentStatement,
  documentAttachmentGuardStatement,
  linkDocumentAttachmentStatement,
  markMediaTranscribingStatement,
  mediaValidatedGuardStatement,
  transcriptionIntentStatement,
} from '../media/repository.js';

export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConflictError';
  }
}

export class SteeringRunClosedError extends Error {}

export class ForbiddenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ForbiddenError';
  }
}

export class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotFoundError';
  }
}

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

/**
 * Creates a chat authored by the authenticated member.
 */
export async function createChat(
  db: D1Database,
  params: {
    workspaceId: string;
    authorUserId: string;
    title?: string;
    clientChatId?: string;
    modelOverride?: string | null;
  },
): Promise<Chat> {
  if (params.clientChatId !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(params.clientChatId)) throw new ValidationError('Invalid client_chat_id.');
  if (params.title !== undefined && (typeof params.title !== 'string' || !params.title.trim() || params.title.length > 200)) throw new ValidationError('title must be 1–200 characters.');
  const now = new Date().toISOString();
  const id = params.clientChatId || `chat_${crypto.randomUUID()}`;
  const title = (params.title || 'New conversation').trim();
  const member = await db.prepare(`SELECT 1 FROM workspace_users WHERE workspace_id = ? AND user_id = ?`).bind(params.workspaceId, params.authorUserId).first();
  if (!member) throw new NotFoundError('Workspace not found or access denied.');
  const checkExisting = async () => {
    const existing = await getChat(db, params.workspaceId, id);
    if (existing && (existing.author_user_id !== params.authorUserId || existing.title !== title || existing.model_override !== (params.modelOverride || null))) throw new ConflictError('Chat ID already used with different input or author.');
    return existing;
  };
  const existing = await checkExisting(); if (existing) return existing;
  try {
    await db.batch([
      db.prepare(`INSERT INTO acceptance_guards (id, guard_ok) VALUES (?, (SELECT 1 FROM workspace_users WHERE workspace_id = ? AND user_id = ?)) ON CONFLICT(id) DO UPDATE SET guard_ok = excluded.guard_ok`).bind(`guard_chat_${params.workspaceId}`, params.workspaceId, params.authorUserId),
      db.prepare(`INSERT INTO chats (id, workspace_id, author_user_id, title, model_override, is_archived, activity_cursor, created_at, updated_at, last_activity_at) VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`).bind(id, params.workspaceId, params.authorUserId, title, params.modelOverride || null, now, now, now),
    ]);
  } catch (error) {
    const stillMember = await db.prepare(`SELECT 1 FROM workspace_users WHERE workspace_id = ? AND user_id = ?`).bind(params.workspaceId, params.authorUserId).first();
    if (!stillMember) throw new NotFoundError('Workspace not found or access denied.');
    const raced = await checkExisting(); if (raced) return raced;
    if (params.clientChatId) throw new ConflictError('Chat ID could not be used. Choose a new ID.');
    throw error;
  }

  return {
    id,
    workspace_id: params.workspaceId,
    author_user_id: params.authorUserId,
    title,
    model_override: params.modelOverride || null,
    is_archived: false,
    activity_cursor: 0,
    created_at: now,
    updated_at: now,
    last_activity_at: now,
  };
}

/**
 * Automatically creates a readable, concise title from the user's first message text.
 */
export function generateChatTitle(firstMessageText: string): string {
  const cleaned = firstMessageText
    .replace(/^[/#]+\s*/, '')
    .replace(/[*_`~[\]]/g, '')
    .trim();
  if (!cleaned) return 'New conversation';
  const firstSentence = cleaned.split(/[\n.?!]/)[0]?.trim() || cleaned;
  // Strip lightweight greeting/filler prefixes when substantive text follows so
  // sidebar rows read like topics ("Thirteen Auras quote") instead of "Hey otis...".
  const stripped = firstSentence
    .replace(
      /^(?:(?:hey|hi|hello|yo|salut|buna|bună|szia)\s+(?:otis[\s,:-]*)?|(?:otis[\s,:-]+)|(?:quick\s+(?:update|note|check)[\s,:-]+)|(?:log\s+a\s+client\s+update[\s,:-]+)|(?:can\s+you\s+|could\s+you\s+|please\s+))/i,
      '',
    )
    .trim();
  const base = stripped.length >= 4 ? stripped : firstSentence;
  const words = base.split(/\s+/).filter(Boolean);
  let title = words.slice(0, 6).join(' ');
  if (title.length > 50) {
    title = title.slice(0, 47).trim() + '…';
  }
  return title.charAt(0).toUpperCase() + title.slice(1);
}

/**
 * Updates a chat title (renaming a conversation).
 */
export async function updateChatTitle(
  db: D1Database,
  params: {
    workspaceId: string;
    chatId: string;
    userId: string;
    title: string;
  },
): Promise<Chat> {
  const title = (params.title || '').trim();
  if (!title || title.length > 200) {
    throw new ValidationError('Chat title must be 1–200 characters.');
  }
  const chat = await getChat(db, params.workspaceId, params.chatId);
  if (!chat) throw new NotFoundError('Chat not found in this workspace.');
  const member = await db
    .prepare(`SELECT role FROM workspace_users WHERE workspace_id = ? AND user_id = ?`)
    .bind(params.workspaceId, params.userId)
    .first<{ role: string }>();
  if (!member) throw new ForbiddenError('User is not a member of this workspace.');
  if (chat.author_user_id !== params.userId && member.role !== 'owner') {
    throw new ForbiddenError('Only the chat author or workspace owner can rename this conversation.');
  }
  const now = new Date().toISOString();
  await db
    .prepare(`UPDATE chats SET title = ?, updated_at = ? WHERE id = ? AND workspace_id = ?`)
    .bind(title, now, params.chatId, params.workspaceId)
    .run();
  return { ...chat, title, updated_at: now };
}

/**
 * Permanently deletes a chat and its messages and runs.
 */
export async function deleteChat(
  db: D1Database,
  params: {
    workspaceId: string;
    chatId: string;
    userId: string;
  },
): Promise<{ deleted: boolean; chatId: string }> {
  const chat = await getChat(db, params.workspaceId, params.chatId);
  if (!chat) throw new NotFoundError('Chat not found in this workspace.');
  const member = await db
    .prepare(`SELECT role FROM workspace_users WHERE workspace_id = ? AND user_id = ?`)
    .bind(params.workspaceId, params.userId)
    .first<{ role: string }>();
  if (!member) throw new ForbiddenError('User is not a member of this workspace.');
  if (chat.author_user_id !== params.userId && member.role !== 'owner') {
    throw new ForbiddenError('Only the chat author or workspace owner can delete this conversation.');
  }

  await db.batch([
    // Unlink non-cascadeable or circular references
    db.prepare(`UPDATE telegram_users SET active_chat_id = NULL WHERE active_chat_id = ?`).bind(params.chatId),
    db.prepare(`UPDATE media_objects SET chat_id = NULL WHERE chat_id = ?`).bind(params.chatId),
    db.prepare(`UPDATE briefs SET chat_id = NULL, message_id = NULL, run_id = NULL WHERE chat_id = ?`).bind(params.chatId),
    // Delete chat-bound transient state
    db.prepare(`DELETE FROM pending_clarifications WHERE chat_id = ?`).bind(params.chatId),
    db.prepare(`DELETE FROM run_activity WHERE chat_id = ? AND workspace_id = ?`).bind(params.chatId, params.workspaceId),
    db.prepare(`DELETE FROM chat_messages WHERE chat_id = ? AND workspace_id = ?`).bind(params.chatId, params.workspaceId),
    // Unlink durable agent runs and inbound messages from this deleted chat so history/audit integrity is preserved
    db.prepare(`UPDATE agent_runs SET chat_id = NULL WHERE chat_id = ? AND workspace_id = ?`).bind(params.chatId, params.workspaceId),
    db.prepare(`UPDATE messages_in SET chat_id = NULL WHERE chat_id = ? AND workspace_id = ?`).bind(params.chatId, params.workspaceId),
    // Finally delete the chat record
    db.prepare(`DELETE FROM chats WHERE id = ? AND workspace_id = ?`).bind(params.chatId, params.workspaceId),
  ]);

  return { deleted: true, chatId: params.chatId };
}

/**
 * Resolves the effective model key and thinking snapshot for a chat exactly
 * as web acceptance does, so Telegram runs pin the same values and a later
 * /model or /thinking cannot change an already accepted run. Pure reads.
 */
export async function resolveThinkingSnapshot(
  db: D1Database,
  params: {
    workspaceId: string;
    chatId: string;
    command?: {
      modelOverride?: string | null;
      thinkingOverride?: { model_key: string; choice_id: string } | null;
    };
  },
): Promise<{ effectiveModelKey: string; thinkingSnapshotJson: string }> {
  const chatRow = await db
    .prepare(
      `SELECT c.model_override, s.default_model, c.thinking_override_json
       FROM chats c
       LEFT JOIN workspace_settings s ON s.workspace_id = c.workspace_id
       WHERE c.id = ? AND c.workspace_id = ?`
    )
    .bind(params.chatId, params.workspaceId)
    .first<{
      model_override: string | null;
      default_model: string | null;
      thinking_override_json: string | null;
    }>();

  let effectiveModelKey = chatRow?.model_override ?? chatRow?.default_model ?? DEFAULT_CHAT_MODEL;
  if (params.command && 'modelOverride' in params.command) {
    effectiveModelKey = params.command.modelOverride ?? chatRow?.default_model ?? DEFAULT_CHAT_MODEL;
  }

  let effectiveThinkingOverride: { model_key: string; choice_id: string } | null = null;
  if (params.command && 'thinkingOverride' in params.command) {
    effectiveThinkingOverride = params.command.thinkingOverride ?? null;
  } else if (chatRow?.thinking_override_json) {
    try {
      const parsed = JSON.parse(chatRow.thinking_override_json);
      if (parsed.model_key === effectiveModelKey) {
        effectiveThinkingOverride = parsed;
      }
    } catch {
      effectiveThinkingOverride = null;
    }
  }

  const entry = PRODUCTION_REGISTRY.entries.find((e) => e.commandKey === effectiveModelKey);
  const targetChoiceId = effectiveThinkingOverride?.choice_id ?? entry?.thinking?.defaultChoiceId;
  const choice = entry?.thinking?.choices.find((c) => c.id === targetChoiceId);
  const thinkingSnapshot = (entry && choice)
    ? {
        version: 1,
        model_key: entry.commandKey,
        endpoint_family: entry.endpointFamily,
        choice_id: choice.id,
        choice_label: choice.label,
        request: choice.request,
        evidence_ref: choice.evidenceRef ?? null,
      }
    : {
        version: 1,
        model_key: effectiveModelKey,
        endpoint_family: entry?.endpointFamily ?? 'gemini-interactions',
        choice_id: 'default',
        choice_label: 'Provider default',
        request: { kind: 'provider_default' },
      };
  return { effectiveModelKey, thinkingSnapshotJson: JSON.stringify(thinkingSnapshot) };
}

/**
 * Gets a chat by ID within a specific workspace.
 */
export async function getChat(
  db: D1Database,
  workspaceId: string,
  chatId: string,
): Promise<Chat | null> {
  const row = await db
    .prepare(
      `SELECT id, workspace_id, author_user_id, (SELECT display_name FROM users WHERE users.id = chats.author_user_id) AS author_display_name, title, model_override, thinking_override_json, is_archived, activity_cursor, created_at, updated_at, last_activity_at
       FROM chats WHERE id = ? AND workspace_id = ?`
    )
    .bind(chatId, workspaceId)
    .first<Record<string, unknown>>();

  if (!row) return null;

  let thinkingOverride: { model_key: string; choice_id: string } | null = null;
  if (row['thinking_override_json']) {
    try {
      thinkingOverride = JSON.parse(String(row['thinking_override_json']));
    } catch {
      thinkingOverride = null;
    }
  }

  return {
    id: String(row['id']),
    workspace_id: String(row['workspace_id']),
    author_user_id: String(row['author_user_id']),
    author_display_name: row['author_display_name'] ? String(row['author_display_name']) : null,
    title: String(row['title']),
    model_override: row['model_override'] ? String(row['model_override']) : null,
    thinking_override: thinkingOverride,
    thinking_override_json: row['thinking_override_json'] ? String(row['thinking_override_json']) : null,
    is_archived: Boolean(row['is_archived']),
    activity_cursor: Number(row['activity_cursor']),
    created_at: String(row['created_at']),
    updated_at: String(row['updated_at']),
    last_activity_at: String(row['last_activity_at']),
  };
}

interface ChatCursor {
  t: string;
  id: string;
}

function encodeChatCursor(c: ChatCursor): string {
  return btoa(JSON.stringify(c));
}

function decodeChatCursor(str?: string): ChatCursor | null {
  if (!str) return null;
  try {
    const parsed: unknown = JSON.parse(atob(str));
    if (parsed && typeof parsed === 'object' && 't' in parsed && 'id' in parsed && typeof parsed.t === 'string' && Number.isFinite(Date.parse(parsed.t)) && typeof parsed.id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(parsed.id)) return { t: parsed.t, id: parsed.id };
  } catch { /* invalid cursors must never broaden the read */ }
  throw new ValidationError('Invalid chat cursor.');
}

/**
 * Lists chats in a workspace with optional author filter ('mine' vs 'team') and stable cursor pagination.
 */
export async function listChats(
  db: D1Database,
  workspaceId: string,
  options: {
    filter?: 'mine' | 'team';
    userId?: string;
    cursor?: string;
    limit?: number;
  } = {},
): Promise<ChatListResponse> {
  const limit = Math.min(options.limit || 25, 100);
  let query = `SELECT id, workspace_id, author_user_id,
                      (SELECT display_name FROM users WHERE users.id = chats.author_user_id) AS author_display_name,
                      title, model_override, thinking_override_json, is_archived, activity_cursor, created_at, updated_at, last_activity_at,
                      EXISTS (
                        SELECT 1 FROM pending_clarifications pc
                        WHERE pc.workspace_id = chats.workspace_id AND pc.chat_id = chats.id AND pc.status = 'pending'
                      ) AS has_pending_question,
                      EXISTS (
                        SELECT 1 FROM agent_runs ar
                        WHERE ar.workspace_id = chats.workspace_id AND ar.chat_id = chats.id AND ar.status IN ('queued', 'running')
                      ) AS has_active_run,
                      (SELECT m.channel FROM chat_messages m WHERE m.workspace_id = chats.workspace_id AND m.chat_id = chats.id ORDER BY m.sequence ASC LIMIT 1) AS first_channel
               FROM chats WHERE workspace_id = ?`;
  const binds: (string | number)[] = [workspaceId];

  if (options.filter === 'mine' && options.userId) {
    query += ` AND author_user_id = ?`;
    binds.push(options.userId);
  }

  const parsedCursor = decodeChatCursor(options.cursor);
  if (parsedCursor) {
    if (parsedCursor.id) {
      query += ` AND (last_activity_at < ? OR (last_activity_at = ? AND id < ?))`;
      binds.push(parsedCursor.t, parsedCursor.t, parsedCursor.id);
    } else {
      query += ` AND last_activity_at < ?`;
      binds.push(parsedCursor.t);
    }
  }

  query += ` ORDER BY last_activity_at DESC, id DESC LIMIT ?`;
  binds.push(limit + 1);

  const stmt = db.prepare(query);
  const rows = (await stmt.bind(...binds).all<Record<string, unknown>>()).results || [];

  let nextCursor: string | undefined;
  if (rows.length > limit) {
    // Remove the extra probe row from the current page's results
    rows.pop();
    // Build nextCursor using the LAST RETURNED item
    const lastReturned = rows[rows.length - 1];
    if (lastReturned) {
      nextCursor = encodeChatCursor({
        t: String(lastReturned['last_activity_at']),
        id: String(lastReturned['id']),
      });
    }
  }

  const chats: Chat[] = rows.map((row) => {
    let thinkingOverride: { model_key: string; choice_id: string } | null = null;
    if (row['thinking_override_json']) {
      try {
        thinkingOverride = JSON.parse(String(row['thinking_override_json']));
      } catch {
        thinkingOverride = null;
      }
    }
    return {
      id: String(row['id']),
      workspace_id: String(row['workspace_id']),
      author_user_id: String(row['author_user_id']),
      author_display_name: row['author_display_name'] ? String(row['author_display_name']) : null,
      title: String(row['title']),
      model_override: row['model_override'] ? String(row['model_override']) : null,
      thinking_override: thinkingOverride,
      thinking_override_json: row['thinking_override_json'] ? String(row['thinking_override_json']) : null,
      is_archived: Boolean(row['is_archived']),
      activity_cursor: Number(row['activity_cursor']),
      created_at: String(row['created_at']),
      updated_at: String(row['updated_at']),
      last_activity_at: String(row['last_activity_at']),
      ...(Number(row['has_pending_question']) > 0 ? { has_pending_question: true } : {}),
      ...(Number(row['has_active_run']) > 0 ? { has_active_run: true } : {}),
      ...(row['first_channel'] === 'telegram' || row['first_channel'] === 'web'
        ? { channel: row['first_channel'] as 'web' | 'telegram' }
        : {}),
    };
  });

  return {
    chats,
    next_cursor: nextCursor,
  };
}

/**
 * Lists messages for a given chat, ordered by monotonic sequence.
 */
export async function listChatMessages(
  db: D1Database,
  workspaceId: string,
  chatId: string,
  options: {
    beforeSeq?: number;
    limit?: number;
  } = {},
): Promise<ChatMessage[]> {
  const limit = Math.min(options.limit || 50, DOMAIN_BOUNDS.MAX_TRANSCRIPT_PAGE);

  let query = `SELECT id, workspace_id, chat_id, author_user_id, (SELECT display_name FROM users WHERE users.id = chat_messages.author_user_id) AS author_display_name, author_kind, channel, inbound_message_id, client_message_id, content_text, media_id, run_id, sequence, created_at, updated_at
               FROM chat_messages WHERE workspace_id = ? AND chat_id = ?`;
  const binds: (string | number)[] = [workspaceId, chatId];

  if (options.beforeSeq !== undefined) {
    query += ` AND sequence < ?`;
    binds.push(options.beforeSeq);
  }

  query += ` ORDER BY sequence DESC LIMIT ?`;
  binds.push(limit);

  const rows = (await db.prepare(query).bind(...binds).all<Record<string, unknown>>()).results || [];

  // Attached images and documents for the listed messages in one batched D1 roundtrip.
  const ids = rows.map((r) => String(r['id']));
  const attached = new Map<string, string[]>();
  const docAttached = new Map<string, string[]>();
  if (ids.length > 0) {
    const placeholders = ids.map(() => '?').join(',');
    try {
      const [imgRes, docRes] = await db.batch([
        db
          .prepare(
            `SELECT chat_message_id, media_id FROM message_image_attachments
             WHERE workspace_id = ? AND chat_message_id IN (${placeholders}) ORDER BY position ASC`,
          )
          .bind(workspaceId, ...ids),
        db
          .prepare(
            `SELECT chat_message_id, media_id FROM message_document_attachments
             WHERE workspace_id = ? AND chat_message_id IN (${placeholders}) ORDER BY position ASC`,
          )
          .bind(workspaceId, ...ids),
      ]);
      for (const link of (imgRes?.results ?? []) as Array<{ chat_message_id: string; media_id: string }>) {
        const list = attached.get(link.chat_message_id) ?? [];
        list.push(link.media_id);
        attached.set(link.chat_message_id, list);
      }
      for (const link of (docRes?.results ?? []) as Array<{ chat_message_id: string; media_id: string }>) {
        const list = docAttached.get(link.chat_message_id) ?? [];
        list.push(link.media_id);
        docAttached.set(link.chat_message_id, list);
      }
    } catch {
      // Degrade gracefully if an attachment table is temporarily inaccessible; fall back per table.
      try {
        const linkRows = (
          await db
            .prepare(
              `SELECT chat_message_id, media_id FROM message_image_attachments
               WHERE workspace_id = ? AND chat_message_id IN (${placeholders}) ORDER BY position ASC`,
            )
            .bind(workspaceId, ...ids)
            .all<{ chat_message_id: string; media_id: string }>()
        ).results || [];
        for (const link of linkRows) {
          const list = attached.get(link.chat_message_id) ?? [];
          list.push(link.media_id);
          attached.set(link.chat_message_id, list);
        }
      } catch { /* ignore */ }
      try {
        const docLinkRows = (
          await db
            .prepare(
              `SELECT chat_message_id, media_id FROM message_document_attachments
               WHERE workspace_id = ? AND chat_message_id IN (${placeholders}) ORDER BY position ASC`,
            )
            .bind(workspaceId, ...ids)
            .all<{ chat_message_id: string; media_id: string }>()
        ).results || [];
        for (const link of docLinkRows) {
          const list = docAttached.get(link.chat_message_id) ?? [];
          list.push(link.media_id);
          docAttached.set(link.chat_message_id, list);
        }
      } catch { /* ignore */ }
    }
  }

  return rows.reverse().map((r) => ({
    id: String(r['id']),
    workspace_id: String(r['workspace_id']),
    chat_id: String(r['chat_id']),
    author_user_id: r['author_user_id'] ? String(r['author_user_id']) : null,
    author_display_name: r['author_display_name'] ? String(r['author_display_name']) : null,
    author_kind: r['author_kind'] as 'member' | 'system',
    channel: r['channel'] as 'web' | 'telegram' | 'system',
    inbound_message_id: r['inbound_message_id'] ? String(r['inbound_message_id']) : null,
    client_message_id: r['client_message_id'] ? String(r['client_message_id']) : null,
    content_text: String(r['content_text']),
    media_id: r['media_id'] ? String(r['media_id']) : null,
    image_media_ids: attached.get(String(r['id'])) ?? null,
    document_media_ids: docAttached.get(String(r['id'])) ?? null,
    run_id: r['run_id'] ? String(r['run_id']) : null,
    sequence: Number(r['sequence']),
    created_at: String(r['created_at']),
    updated_at: String(r['updated_at']),
  }));
}

/**
 * Web Durable Acceptance.
 * In one transaction:
 * - Checks deduplication (same UUID with same payload returns recorded IDs, conflicting UUID returns 409)
 * - Verifies author permission (only the chat author may append)
 * - Allocates monotonic workspace acceptance sequence and chat activity cursor atomically
 * - Persists message_in, chat_message, agent_run, run_activity, and outbox
 * Returns 202 stable IDs.
 */
export async function acceptWebMessage(
  db: D1Database,
  params: {
    workspaceId: string;
    chatId: string;
    userId: string;
    clientMessageId: string;
    text?: string;
    mediaId?: string;
    /** Validated still-image uploads attached to this message (fresh messages only). */
    imageMediaIds?: string[];
    /** Validated document uploads attached to this message. */
    documentMediaIds?: string[];
    /** Marker indicating an automatically attached oversized paste. */
    isPastedText?: boolean;
    /**
     * Records-page target for assistant turns composed beside the grid.
     * Validated at the route; re-validated here so a forged caller cannot
     * smuggle an oversized or malformed target into the frozen fingerprint.
     */
    recordsContext?: RecordsContext;
    /** Command completion is committed with acceptance, using the same dedupe/guard path. */
    command?: {
      reply: string;
      /** Audited UI action; it must not become a conversational message. */
      presentation?: 'control';
      applied?: boolean;
      selectedWorkspaceId?: string;
      modelOverride?: string | null;
      thinkingOverride?: { model_key: string; choice_id: string } | null;
    };
    /** An explicitly targeted answer belongs to its original waiting run. */
    answerRunId?: string;
    steerRunId?: string;
    answerContext?: { clarificationId: string; fields?: Record<string, unknown> };
    platformKeys?: PlatformKeys;
  },
): Promise<AcceptMessageResponse> {
  const text = (params.text || '').trim();
  const mediaId = params.mediaId || null;
  const imageMediaIds = [...new Set(params.imageMediaIds ?? [])];
  const documentMediaIds = [...new Set(params.documentMediaIds ?? [])];

  if (!text && !mediaId && imageMediaIds.length === 0 && documentMediaIds.length === 0) {
    throw new ValidationError('Message must contain text or a media attachment.');
  }

  if (imageMediaIds.length > IMAGE_BOUNDS.MAX_PER_MESSAGE) {
    throw new ValidationError(`At most ${IMAGE_BOUNDS.MAX_PER_MESSAGE} images may be attached to a message.`);
  }

  if (documentMediaIds.length > DOCUMENT_BOUNDS.MAX_PER_MESSAGE) {
    throw new ValidationError(`At most ${DOCUMENT_BOUNDS.MAX_PER_MESSAGE} documents may be attached to a message.`);
  }

  if (text.length > DOMAIN_BOUNDS.MAX_INPUT_CHARS) {
    throw new ValidationError(
      `Message length ${text.length} exceeds limit of ${DOMAIN_BOUNDS.MAX_INPUT_CHARS} characters.`,
    );
  }

  // Calculate canonical payload fingerprint. The records target freezes
  // with the accepted input: retries, paused questions, and later
  // navigation cannot retarget the turn, and a changed target is a
  // different payload (conflict, never silent overwrite).
  let recordsContextJson: string | undefined;
  if (params.recordsContext !== undefined) {
    const contextCheck = validateRecordsContext(params.recordsContext);
    if (!contextCheck.valid) {
      throw new ValidationError(`Invalid records_context: ${contextCheck.message}`);
    }
    recordsContextJson = JSON.stringify(params.recordsContext);
  }
  const canonicalPayload = JSON.stringify({
    text,
    media_id: mediaId,
    ...(imageMediaIds.length > 0 ? { image_media_ids: [...imageMediaIds].sort() } : {}),
    ...(documentMediaIds.length > 0 ? { document_media_ids: [...documentMediaIds].sort() } : {}),
    ...(params.isPastedText ? { is_pasted_text: true } : {}),
    ...(params.command?.presentation === 'control' ? { presentation: 'control' } : {}),
    ...(params.answerContext ? { answer: params.answerContext } : {}),
    ...(recordsContextJson !== undefined ? { records_context: recordsContextJson } : {}),
  });
  const fingerprint = await sha256(canonicalPayload);

  // Batch independent pre-checks: membership, chat + author, dedupe row, and
  // thinking snapshot metadata (single D1 roundtrip instead of 4–5).
  const preBatch = await db.batch([
    db.prepare(`SELECT 1 AS ok FROM workspace_users WHERE workspace_id = ? AND user_id = ?`).bind(params.workspaceId, params.userId),
    db.prepare(
      `SELECT id, workspace_id, author_user_id, (SELECT display_name FROM users WHERE users.id = chats.author_user_id) AS author_display_name,
              title, model_override, thinking_override_json, is_archived, activity_cursor, created_at, updated_at, last_activity_at
       FROM chats WHERE id = ? AND workspace_id = ?`,
    ).bind(params.chatId, params.workspaceId),
    db.prepare(
      `SELECT id, workspace_id, user_id, chat_id, payload_fingerprint, acceptance_sequence
       FROM messages_in WHERE channel = 'web' AND external_id = ?`,
    ).bind(params.clientMessageId),
    db.prepare(
      `SELECT default_model FROM workspace_settings WHERE workspace_id = ?`,
    ).bind(params.workspaceId),
  ]);
  const member = ((preBatch[0] as unknown as { results?: Record<string, unknown>[] }).results ?? [])[0] ?? null;
  if (!member) throw new ForbiddenError('User is no longer an active member of this workspace.');
  const rawChat = ((preBatch[1] as unknown as { results?: Record<string, unknown>[] }).results ?? [])[0] ?? null;
  if (!rawChat) throw new NotFoundError('Chat not found in this workspace.');
  const authorChat: Chat = {
    id: String(rawChat['id']),
    workspace_id: String(rawChat['workspace_id']),
    author_user_id: String(rawChat['author_user_id']),
    author_display_name: rawChat['author_display_name'] ? String(rawChat['author_display_name']) : null,
    title: String(rawChat['title']),
    model_override: rawChat['model_override'] ? String(rawChat['model_override']) : null,
    thinking_override: (() => {
      if (!rawChat['thinking_override_json']) return null;
      try { return JSON.parse(String(rawChat['thinking_override_json'])) as { model_key: string; choice_id: string }; } catch { return null; }
    })(),
    thinking_override_json: rawChat['thinking_override_json'] ? String(rawChat['thinking_override_json']) : null,
    is_archived: Boolean(rawChat['is_archived']),
    activity_cursor: Number(rawChat['activity_cursor']),
    created_at: String(rawChat['created_at']),
    updated_at: String(rawChat['updated_at']),
    last_activity_at: String(rawChat['last_activity_at']),
  };
  if (authorChat.author_user_id !== params.userId) throw new ForbiddenError('Only the chat author can append messages to this conversation.');

  // 0. Identical-retry replay before any attachment validation: when
  // acceptance succeeded but its response was lost, the same transport ID
  // and fingerprint return the already-accepted message/run instead of
  // failing on already-linked files. Reuse by a different payload stays a
  // conflict; reuse of the same files by a different message stays forbidden.
  const existingInbound = ((preBatch[2] as unknown as { results?: Record<string, unknown>[] }).results ?? [])[0] ?? null;
  const prefetchedDefaultModel = (((preBatch[3] as unknown as { results?: Array<{ default_model?: string | null }> }).results ?? [])[0]?.default_model) ?? null;

  if (existingInbound) {
    // Check if it's the exact same caller, workspace, chat, and payload
    const matches =
      existingInbound['workspace_id'] === params.workspaceId &&
      existingInbound['user_id'] === params.userId &&
      existingInbound['chat_id'] === params.chatId &&
      existingInbound['payload_fingerprint'] === fingerprint;

    if (matches) {
      // Find linked chat_message and agent_run to return recorded stable IDs
      const inboundId = String(existingInbound['id']);
      const linkedMsg = await db
        .prepare(`SELECT id FROM chat_messages WHERE inbound_message_id = ?`)
        .bind(inboundId)
        .first<{ id: string }>();

      let linkedRun = await db
        .prepare(`SELECT run_id AS id FROM chat_messages WHERE inbound_message_id = ?`)
        .bind(inboundId)
        .first<{ id: string }>();
      if (!linkedRun && params.command?.presentation === 'control') linkedRun = await db.prepare(`SELECT id FROM agent_runs WHERE source_message_id = ? AND workspace_id = ? AND chat_id = ? AND executor_kind = 'command'`).bind(inboundId, params.workspaceId, params.chatId).first<{ id: string }>();

      const steering = linkedMsg ? await db.prepare(`SELECT 1 FROM run_activity WHERE workspace_id = ? AND run_id = ? AND type = 'message_accepted' AND json_extract(payload_json, '$.steering_message_id') = ?`).bind(params.workspaceId, linkedRun?.id ?? '', linkedMsg.id).first() : null;

      return {
        status: 'accepted',
        message_id: linkedMsg ? linkedMsg.id : params.command?.presentation === 'control' ? inboundId : '',
        run_id: linkedRun ? linkedRun.id : '',
        mode: steering ? 'steer' : params.answerContext ? 'clarification' : 'new_run',
        acceptance_sequence: Number(existingInbound['acceptance_sequence']),
      };
    }

    // Conflicting reuse of clientMessageId
    throw new ConflictError(
      'Client message ID already used with different payload or context.',
    );
  }

  // Voice attachment: the recording must be the caller's validated private
  // object for this chat, and the route is snapshotted now. A steering voice
  // note would attach to a run that is already executing, so it is refused
  // until the active turn finishes.
  //
  // Image attachments follow the same ownership/chat/state/expiry checks but
  // skip the STT route: images are prompt input, never transcription jobs.
  // Each upload claim carries its own client UUID, so unlike voice there is
  // no claim-UUID match against this message. Steering/answer runs and
  // control commands cannot carry images: the turn loader only reads the
  // fresh message's attachments, and control replies persist no user message
  // to link against.
  const needsModel = Boolean(mediaId) || imageMediaIds.length > 0;
  const resolvedChatModel = needsModel
    ? await resolveModelForChat(db, {
      workspaceId: params.workspaceId,
      actorUserId: params.userId,
      chatId: params.chatId,
      platformKeys: params.platformKeys,
    })
    : null;
  if (imageMediaIds.length > 0 && (params.steerRunId || params.answerRunId)) {
    throw new ValidationError('Images cannot be added to a running turn yet. Wait for it to finish, then send them with a new message.');
  }
  if (imageMediaIds.length > 0 && params.command?.presentation === 'control') {
    throw new ValidationError('Images cannot be attached to commands.');
  }
  let mediaContext: {
    mediaId: string;
    format: 'audio/webm' | 'audio/mp4' | 'audio/ogg';
    route: 'native' | 'groq_stt';
    sttModel: string | null;
  } | null = null;
  if (mediaId) {
    if (params.steerRunId) {
      throw new ValidationError('Voice notes cannot be added to a running turn yet. Wait for it to finish, then send the recording.');
    }
    const media = await loadMediaRow(db, params.workspaceId, mediaId);
    if (
      !media ||
      media.chat_id !== params.chatId ||
      media.uploader_user_id !== params.userId ||
      // Claimed uploads are bound to their stable message UUID; media
      // ingested by the server from a channel (Telegram) has no client UUID.
      (media.client_message_id !== null && media.client_message_id !== params.clientMessageId)
    ) {
      throw new ValidationError('The voice recording is not available for this message.');
    }
    if (media.state !== 'validated') {
      throw new ValidationError('The voice recording is not ready to send.');
    }
    if (media.expires_at <= new Date().toISOString()) {
      throw new ValidationError('The voice recording expired before it was sent.');
    }
    const route = await resolveVoiceRouteForWorkspace(db, {
      workspaceId: params.workspaceId,
      model: resolvedChatModel?.available ? resolvedChatModel.entry : null,
      audioMimeOrExt: media.format ?? media.content_type ?? '',
      platformKeys: params.platformKeys,
    });
    if (route.route === 'unavailable') {
      throw new ValidationError(route.message);
    }
    mediaContext = {
      mediaId,
      format: (media.format ?? 'audio/webm') as 'audio/webm' | 'audio/mp4' | 'audio/ogg',
      route: route.route,
      sttModel: route.route === 'groq_stt' ? route.sttModel : null,
    };
  }

  let imageContext: Array<{ mediaId: string; format: string; contentType: string }> | null = null;
  if (imageMediaIds.length > 0) {
    imageContext = [];
    for (const imageId of imageMediaIds) {
      const media = await loadMediaRow(db, params.workspaceId, imageId);
      if (
        !media ||
        media.chat_id !== params.chatId ||
        media.uploader_user_id !== params.userId ||
        (media.format !== 'image/jpeg' && media.format !== 'image/png' && media.format !== 'image/webp')
      ) {
        throw new ValidationError('An attached image is not available for this message.');
      }
      if (media.state !== 'validated') {
        throw new ValidationError('An attached image is not ready to send.');
      }
      if (media.expires_at <= new Date().toISOString()) {
        throw new ValidationError('An attached image expired before it was sent.');
      }
      const alreadyLinked = await db
        .prepare(`SELECT 1 FROM message_image_attachments WHERE media_id = ?`)
        .bind(imageId)
        .first();
      if (alreadyLinked) {
        throw new ValidationError('An attached image was already sent with another message.');
      }
      imageContext.push({
        mediaId: imageId,
        format: media.format,
        contentType: media.content_type ?? media.format,
      });
    }
    // Fail at send time when the chat's model provably cannot take images;
    // the handler rechecks the pinned entry before provider spend.
    if (resolvedChatModel?.available && resolvedChatModel.entry.capabilities.vision === 'unsupported') {
      throw new ValidationError(
        `Model '${resolvedChatModel.entry.commandKey}' does not accept image input. Send text only or switch models.`,
      );
    }
  }

  let documentContext: Array<{ mediaId: string; contentType: string }> | null = null;
  if (documentMediaIds.length > 0) {
    if (params.steerRunId || params.answerRunId) {
      throw new ValidationError('Documents cannot be added to a running turn yet. Wait for it to finish, then send them with a new message.');
    }
    if (params.command?.presentation === 'control') {
      throw new ValidationError('Documents cannot be attached to commands.');
    }
    documentContext = [];
    for (const docId of documentMediaIds) {
      const media = await db
        .prepare(
          `SELECT m.* FROM media_objects m
           WHERE m.id = ? AND m.workspace_id = ?
           AND EXISTS (SELECT 1 FROM workspace_users WHERE workspace_id = m.workspace_id AND user_id = ?)`,
        )
        .bind(docId, params.workspaceId, params.userId)
        .first<{ id: string; state: string; content_type: string | null; expires_at: string; retained: number; uploader_user_id: string | null }>();

      if (!media || !['ready', 'validated'].includes(media.state)) {
        throw new ValidationError('An attached document is not available for this message.');
      }
      if (media.uploader_user_id && media.uploader_user_id !== params.userId) {
        throw new ValidationError('An attached document is not available for this message.');
      }
      if (media.retained !== 1 && media.expires_at <= new Date().toISOString()) {
        throw new ValidationError('An attached document expired before it was sent.');
      }
      const alreadyLinked = await db
        .prepare(`SELECT 1 FROM message_document_attachments WHERE media_id = ?`)
        .bind(docId)
        .first();
      if (alreadyLinked) {
        throw new ValidationError('An attached document was already sent with another message.');
      }
      documentContext.push({
        mediaId: docId,
        contentType: media.content_type ?? 'application/pdf',
      });
    }
  }

  // 2. Validate Chat & Author permission
  const chat = authorChat;

  const readSteeringSize = () => db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(length(cm.content_text)), 0) AS chars FROM chat_messages cm
    WHERE cm.workspace_id = ? AND cm.run_id = ? AND EXISTS (SELECT 1 FROM run_activity a WHERE a.workspace_id = cm.workspace_id AND a.run_id = cm.run_id AND a.type = 'message_accepted' AND json_extract(a.payload_json, '$.steering_message_id') = cm.id)`)
    .bind(params.workspaceId, params.steerRunId ?? '').first<{ count: number; chars: number }>();
  if (params.steerRunId) {
    const size = await readSteeringSize();
    if ((size?.count ?? 0) >= STEERING_BOUNDS.MAX_MESSAGES_PER_RUN || (size?.chars ?? 0) + text.length > STEERING_BOUNDS.MAX_CHARS_PER_RUN) throw new ValidationError('This run has reached its additional-context limit. Let it finish, then continue in a new turn.');
  }

  // 3. Atomically allocate sequence numbers and persist all records
  const now = new Date().toISOString();
  const messageInId = `min_${crypto.randomUUID()}`;
  const chatMessageId = `msg_${crypto.randomUUID()}`;
  const runId = params.steerRunId ?? params.answerRunId ?? `run_${crypto.randomUUID()}`;
  const outboxId = `out_${crypto.randomUUID()}`;
  const activityId = `act_${crypto.randomUUID()}`;

  // Compute thinking snapshot in-memory from pre-fetched chat + workspace_settings rows.
  let effectiveModelKey = authorChat.model_override ?? prefetchedDefaultModel ?? DEFAULT_CHAT_MODEL;
  if (params.command && 'modelOverride' in params.command) {
    effectiveModelKey = params.command.modelOverride ?? prefetchedDefaultModel ?? DEFAULT_CHAT_MODEL;
  }
  let effectiveThinkingOverride: { model_key: string; choice_id: string } | null = null;
  if (params.command && 'thinkingOverride' in params.command) {
    effectiveThinkingOverride = params.command.thinkingOverride ?? null;
  } else if (authorChat.thinking_override_json) {
    try {
      const parsed = JSON.parse(authorChat.thinking_override_json) as { model_key?: string; choice_id?: string };
      if (parsed.model_key === effectiveModelKey && typeof parsed.choice_id === 'string') {
        effectiveThinkingOverride = { model_key: parsed.model_key, choice_id: parsed.choice_id };
      }
    } catch {
      effectiveThinkingOverride = null;
    }
  }
  const thinkingEntry = PRODUCTION_REGISTRY.entries.find((e) => e.commandKey === effectiveModelKey);
  const targetChoiceId = effectiveThinkingOverride?.choice_id ?? thinkingEntry?.thinking?.defaultChoiceId;
  const thinkingChoice = thinkingEntry?.thinking?.choices.find((c) => c.id === targetChoiceId);
  const thinkingSnapshotJson = JSON.stringify(
    thinkingEntry && thinkingChoice
      ? {
          version: 1,
          model_key: thinkingEntry.commandKey,
          endpoint_family: thinkingEntry.endpointFamily,
          choice_id: thinkingChoice.id,
          choice_label: thinkingChoice.label,
          request: thinkingChoice.request,
          evidence_ref: thinkingChoice.evidenceRef ?? null,
        }
      : {
          version: 1,
          model_key: effectiveModelKey,
          endpoint_family: thinkingEntry?.endpointFamily ?? 'gemini-interactions',
          choice_id: 'default',
          choice_label: 'Provider default',
          request: { kind: 'provider_default' },
        },
  );

  const shouldAutoName = (chat.title === 'New conversation' || chat.title === 'Untitled conversation') && Boolean(text) && !text.startsWith('/');
  const autoTitle = shouldAutoName ? generateChatTitle(text) : null;

  // Single D1 Batch:
  // Step 0: Transaction Guard (aborts batch if caller is no longer active member or not chat author)
  // Step 1: Update workspace last_acceptance_sequence
  // Step 2: Update chat activity_cursor and auto-name title if default
  // Step 3: Insert messages_in (reading workspace sequence)
  // Step 4: Insert agent_runs
  // Step 5: Insert chat_messages
  // Step 6: Insert run_activity ('message_accepted')
  // Step 7: Insert outbox for WorkspaceActor
  let commitResults: D1Result[];
  try {
    commitResults = await db.batch([
      ...(mediaContext ? [
        mediaValidatedGuardStatement(db, {
          workspaceId: params.workspaceId,
          mediaId: mediaContext.mediaId,
          uploaderUserId: params.userId,
          nowIso: now,
        }),
        markMediaTranscribingStatement(db, {
          workspaceId: params.workspaceId,
          mediaId: mediaContext.mediaId,
          nowIso: now,
        }),
      ] : []),
      ...(params.steerRunId ? [db.prepare(`INSERT INTO acceptance_guards (id, guard_ok) SELECT ?, CASE WHEN COUNT(*) < ? AND COALESCE(SUM(length(cm.content_text)), 0) + ? <= ? THEN 1 ELSE NULL END FROM chat_messages cm WHERE cm.workspace_id = ? AND cm.run_id = ? AND EXISTS (SELECT 1 FROM run_activity a WHERE a.workspace_id = cm.workspace_id AND a.run_id = cm.run_id AND a.type = 'message_accepted' AND json_extract(a.payload_json, '$.steering_message_id') = cm.id) ON CONFLICT(id) DO UPDATE SET guard_ok = excluded.guard_ok`).bind(`guard_steer_b_${params.workspaceId}`, STEERING_BOUNDS.MAX_MESSAGES_PER_RUN, text.length, STEERING_BOUNDS.MAX_CHARS_PER_RUN, params.workspaceId, params.steerRunId)] : []),
      ...(params.steerRunId ? [db.prepare(`INSERT INTO acceptance_guards (id, guard_ok) VALUES (?, (SELECT 1 FROM agent_runs WHERE id = ? AND workspace_id = ? AND chat_id = ? AND executor_kind = 'agent' AND status IN ('running', 'queued') AND COALESCE(json_extract(agent_progress_json, '$.phase'), '') <> 'completed')) ON CONFLICT(id) DO UPDATE SET guard_ok = excluded.guard_ok`).bind(`guard_steer_s_${params.workspaceId}`, params.steerRunId, params.workspaceId, params.chatId)] : []),
      ...(params.command?.selectedWorkspaceId ? [db.prepare(
        `INSERT INTO acceptance_guards (id, guard_ok) VALUES (?,
          (SELECT 1 FROM workspace_users WHERE workspace_id = ? AND user_id = ?))
         ON CONFLICT(id) DO UPDATE SET guard_ok = excluded.guard_ok`,
      ).bind(`guard_cmd_ws_${params.workspaceId}`, params.command.selectedWorkspaceId, params.userId)] : []),
      ...(params.command && 'modelOverride' in params.command ? [db.prepare(
        `UPDATE chats SET model_override = ? WHERE id = ? AND workspace_id = ?`,
      ).bind(params.command.modelOverride ?? null, params.chatId, params.workspaceId)] : []),
      ...(params.command && 'thinkingOverride' in params.command ? [db.prepare(
        `UPDATE chats SET thinking_override_json = ? WHERE id = ? AND workspace_id = ?`,
      ).bind(params.command.thinkingOverride ? JSON.stringify(params.command.thinkingOverride) : null, params.chatId, params.workspaceId)] : []),
      db
        .prepare(
          `INSERT INTO acceptance_guards (id, guard_ok)
           VALUES (
             ?,
             (SELECT 1
              FROM workspace_users wu
              JOIN chats c ON c.id = ? AND c.workspace_id = wu.workspace_id AND c.author_user_id = wu.user_id
              WHERE wu.workspace_id = ? AND wu.user_id = ?)
           )
           ON CONFLICT(id) DO UPDATE SET guard_ok = excluded.guard_ok`
        )
        .bind(
          `guard_msg_${params.workspaceId}`,
          params.chatId,
          params.workspaceId,
          params.userId,
        ),

      db
        .prepare(
          `UPDATE workspaces SET last_acceptance_sequence = last_acceptance_sequence + 1, updated_at = ? WHERE id = ?`
        )
        .bind(now, params.workspaceId),

      db
        .prepare(
          `UPDATE chats SET activity_cursor = activity_cursor + 1, last_activity_at = ?, updated_at = ?, title = CASE WHEN title IN ('New conversation', 'Untitled conversation') AND ? IS NOT NULL THEN ? ELSE title END WHERE id = ?`
        )
        .bind(now, now, autoTitle, autoTitle, params.chatId),

      db
        .prepare(
          `INSERT INTO messages_in (id, workspace_id, user_id, channel, external_id, payload_fingerprint, raw_payload, status, acceptance_sequence, chat_id, created_at, updated_at)
           VALUES (?, ?, ?, 'web', ?, ?, ?, 'queued', (SELECT last_acceptance_sequence FROM workspaces WHERE id = ?), ?, ?, ?)
           RETURNING acceptance_sequence`
        )
        .bind(
          messageInId,
          params.workspaceId,
          params.userId,
          params.clientMessageId,
          fingerprint,
          canonicalPayload,
          params.workspaceId,
          params.chatId,
          now,
          now,
        ),

      ...(!params.answerRunId && !params.steerRunId ? [db
        .prepare(
          `INSERT INTO agent_runs (id, workspace_id, chat_id, source_message_id, source_job_id, executor_kind, status, model_key, thinking_snapshot_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, NULL, ?, ?,
             (SELECT COALESCE(c.model_override, s.default_model, '${DEFAULT_CHAT_MODEL}') FROM chats c
               LEFT JOIN workspace_settings s ON s.workspace_id = c.workspace_id WHERE c.id = ?), ?, ?, ?)`
        )
        .bind(runId, params.workspaceId, params.chatId, messageInId,
          params.command ? 'command' : 'agent', params.command ? 'succeeded' : 'queued', params.chatId, thinkingSnapshotJson, now, now)] : []),

      // One logical transcription receipt for the attached recording. The
      // unique media_id makes a replayed acceptance a conflict, never a fork.
      ...(mediaContext ? [transcriptionIntentStatement(db, {
        id: `mtr_${crypto.randomUUID()}`,
        workspaceId: params.workspaceId,
        mediaId: mediaContext.mediaId,
        messageInId,
        runId,
        route: mediaContext.route,
        provider: mediaContext.route === 'groq_stt' ? 'groq' : null,
        model: mediaContext.sttModel,
        format: mediaContext.format,
        languageHint: null,
        nowIso: now,
      })] : []),

      ...(params.command?.presentation !== 'control' ? [db
        .prepare(
          `INSERT INTO chat_messages (id, workspace_id, chat_id, author_user_id, author_kind, channel, inbound_message_id, client_message_id, content_text, media_id, run_id, sequence, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'member', 'web', ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM chat_messages WHERE chat_id = ?), ?, ?)`
        )
        .bind(
          chatMessageId,
          params.workspaceId,
          params.chatId,
          params.userId,
          messageInId,
          params.clientMessageId,
          text,
          mediaId,
          runId,
          params.chatId,
          now,
          now,
        )] : []),

      // Durable image receipts: one guarded link row per attached image,
      // committed atomically with the message. Only the ordinary user
      // message path persists links (control commands persist no message,
      // and steering/answer images are refused above).
      ...(imageContext && params.command?.presentation !== 'control' ? imageContext.flatMap((attachment, position) => [
        imageAttachmentGuardStatement(db, {
          workspaceId: params.workspaceId,
          mediaId: attachment.mediaId,
          uploaderUserId: params.userId,
          nowIso: now,
        }),
        linkImageAttachmentStatement(db, {
          chatMessageId,
          workspaceId: params.workspaceId,
          mediaId: attachment.mediaId,
          position,
          nowIso: now,
        }),
      ]) : []),

      ...(documentContext && params.command?.presentation !== 'control' ? documentContext.flatMap((attachment, position) => [
        documentAttachmentGuardStatement(db, {
          workspaceId: params.workspaceId,
          mediaId: attachment.mediaId,
          uploaderUserId: params.userId,
          nowIso: now,
        }),
        linkDocumentAttachmentStatement(db, {
          chatMessageId,
          workspaceId: params.workspaceId,
          mediaId: attachment.mediaId,
          position,
          nowIso: now,
        }),
      ]) : []),

      ...(params.command?.presentation !== 'control' && text.trim().length > 0 && !text.trim().startsWith('/') ? [
        dirtyRetrievalSourceStatement(db, {
          workspaceId: params.workspaceId,
          sourceKind: 'message',
          sourceId: chatMessageId,
          ownerUserId: params.userId,
          chatId: params.chatId,
          sourceUpdatedAt: now,
        }),
      ] : []),

      db
        .prepare(
          `INSERT INTO run_activity (id, workspace_id, chat_id, run_id, cursor, type, payload_json, created_at)
           VALUES (?, ?, ?, ?, (SELECT activity_cursor FROM chats WHERE id = ?), 'message_accepted', ?, ?)`
        )
        .bind(
          activityId,
          params.workspaceId,
          params.chatId,
          runId,
          params.chatId,
          JSON.stringify({
            client_message_id: params.clientMessageId,
            text,
            media_id: mediaId,
            ...(imageContext ? { image_media_ids: imageContext.map((a) => a.mediaId) } : {}),
            ...(documentContext ? { document_media_ids: documentContext.map((d) => d.mediaId) } : {}),
            ...(params.isPastedText ? { is_pasted_text: true } : {}),
            ...(params.command?.presentation === 'control' ? { presentation: 'control' } : {}),
            ...(params.steerRunId ? { steering_message_id: chatMessageId } : {}),
          }),
          now,
        ),

      ...(!params.command && !params.answerRunId && !params.steerRunId ? [db
        .prepare(
          `INSERT INTO outbox (id, workspace_id, destination, topic, payload_json, status, created_at, updated_at)
           VALUES (?, ?, 'workspace_actor', 'execute_run', ?, 'pending', ?, ?)`
        )
        .bind(
          outboxId,
          params.workspaceId,
          JSON.stringify({
            run_id: runId,
            chat_id: params.chatId,
            message_id: chatMessageId,
            client_message_id: params.clientMessageId,
          }),
          now,
          now,
        )] : []),
      ...(params.steerRunId ? [db.prepare(`UPDATE messages_in SET status = 'processed' WHERE id = ?`).bind(messageInId)] : []),
      ...(params.command ? [
        db.prepare(`UPDATE messages_in SET status = 'processed' WHERE id = ?`).bind(messageInId),
        ...(params.command.presentation !== 'control' ? [db.prepare(`INSERT INTO chat_messages (id, workspace_id, chat_id, author_user_id, author_kind, channel,
          inbound_message_id, client_message_id, content_text, media_id, run_id, sequence, created_at, updated_at)
          VALUES (?, ?, ?, NULL, 'system', 'system', NULL, NULL, ?, NULL, ?, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM chat_messages WHERE chat_id = ?), ?, ?)`)
          .bind(`msg_${crypto.randomUUID()}`, params.workspaceId, params.chatId, params.command.reply, runId, params.chatId, now, now)] : []),
        db.prepare(`UPDATE chats SET activity_cursor = activity_cursor + 1 WHERE id = ?`).bind(params.chatId),
        db.prepare(`INSERT INTO run_activity (id, workspace_id, chat_id, run_id, cursor, type, payload_json, created_at)
          SELECT ?, ?, ?, ?, activity_cursor, 'answer_saved', ?, ? FROM chats WHERE id = ?`)
          .bind(`act_${crypto.randomUUID()}`, params.workspaceId, params.chatId, runId,
            JSON.stringify({ reply: params.command.reply, selected_workspace_id: params.command.selectedWorkspaceId ?? null, ...(params.command.presentation === 'control' ? { presentation: 'control', command_applied: params.command.applied ?? false } : {}) }), now, params.chatId),
      ] : []),
    ]);
  } catch (err) {
    // If the batch failed, check if membership or chat ownership was violated (late-write rejection)
    const isMember = await db
      .prepare(`SELECT 1 FROM workspace_users WHERE workspace_id = ? AND user_id = ?`)
      .bind(params.workspaceId, params.userId)
      .first();
    if (!isMember) {
      throw new ForbiddenError('User is no longer an active member of this workspace.');
    }

    const currentChat = await getChat(db, params.workspaceId, params.chatId);
    if (!currentChat || currentChat.author_user_id !== params.userId) {
      throw new ForbiddenError('Only the chat author can append messages to this conversation.');
    }

    // Concurrent delivery of an identical UUID can lose the unique-index race.
    // Replay through the same scoped fingerprint checks instead of reporting a
    // failure after another request already committed the accepted input.
    const racedInput = await db.prepare(`SELECT id FROM messages_in WHERE channel = 'web' AND external_id = ?`).bind(params.clientMessageId).first();
    if (racedInput) return acceptWebMessage(db, params);

    if (params.steerRunId) {
      const active = await db.prepare(`SELECT 1 FROM agent_runs WHERE id = ? AND workspace_id = ? AND chat_id = ? AND status IN ('queued', 'running') AND COALESCE(json_extract(agent_progress_json, '$.phase'), '') <> 'completed'`).bind(params.steerRunId, params.workspaceId, params.chatId).first();
      if (!active) throw new SteeringRunClosedError('The previous run finished before this message was accepted.');
      const size = await readSteeringSize();
      if ((size?.count ?? 0) >= STEERING_BOUNDS.MAX_MESSAGES_PER_RUN || (size?.chars ?? 0) + text.length > STEERING_BOUNDS.MAX_CHARS_PER_RUN) throw new ValidationError('This run has reached its additional-context limit. Let it finish, then continue in a new turn.');
    }

    throw err;
  }

  // Read acceptance_sequence directly from the RETURNING result in the commit
  // batch, avoiding an extra post-commit D1 roundtrip.
  let acceptanceSequence: number | null = null;
  for (const res of commitResults) {
    const first = (res.results ?? [])[0] as { acceptance_sequence?: number } | undefined;
    if (first && typeof first.acceptance_sequence === 'number') {
      acceptanceSequence = first.acceptance_sequence;
      break;
    }
  }
  if (acceptanceSequence === null) {
    const msgRow = await db
      .prepare(`SELECT acceptance_sequence FROM messages_in WHERE id = ?`)
      .bind(messageInId)
      .first<{ acceptance_sequence: number }>();
    acceptanceSequence = msgRow ? Number(msgRow.acceptance_sequence) : 1;
  }

  return {
    status: 'accepted',
    message_id: params.command?.presentation === 'control' ? messageInId : chatMessageId,
    run_id: runId,
    mode: params.steerRunId ? 'steer' : params.answerRunId ? 'clarification' : 'new_run',
    acceptance_sequence: acceptanceSequence,
  };
}
