/**
 * Chat detail and transcript routes.
 *
 * Every current workspace member may read every chat. Only the author may
 * append, which the 004A acceptance path enforces; nothing here grants write
 * authority to a reader.
 */

import type { ChatDetailResponse, ChatMessage, ChatSnapshotResponse, ClarificationSummary, MessageListResponse } from '@otis/contracts';
import { ACTIVITY_BOUNDS, DOMAIN_BOUNDS } from '@otis/contracts';
import type { Env } from '../index.js';
import { jsonError, jsonSuccess } from '../middleware/errors.js';
import { getChat, listChatMessages } from '../inbox/repository.js';
import { publicActivityFromRow } from '../chat/activity.js';
import { loadRunDetailsBatch } from './runs.js';
import { requireWorkspaceScope } from './scope.js';

/**
 * GET /api/workspaces/:workspaceId/chats/:chatId
 */
export async function handleGetChatDetail(
  request: Request,
  env: Env,
  workspaceId: string,
  chatId: string,
  requestId: string,
): Promise<Response> {
  const scope = await requireWorkspaceScope(request, env.DB, workspaceId, requestId);
  if (scope instanceof Response) return scope;

  const chat = await getChat(env.DB, workspaceId, chatId);
  if (!chat) {
    return jsonError(404, 'not_found', 'Chat not found in this workspace.', requestId);
  }

  const body: ChatDetailResponse = {
    chat: {
      id: chat.id,
      workspace_id: chat.workspace_id,
      author_user_id: chat.author_user_id,
      author_display_name: chat.author_display_name,
      title: chat.title,
      model_override: chat.model_override,
      thinking_override: chat.thinking_override,
      is_archived: chat.is_archived,
      last_activity_at: chat.last_activity_at,
      created_at: chat.created_at,
    },
    is_author: chat.author_user_id === scope.user.id,
  };

  return jsonSuccess(body, 200, { 'x-request-id': requestId });
}

/**
 * GET /api/workspaces/:workspaceId/chats/:chatId/messages
 *
 * Returns one page in ascending sequence order. `next_before_sequence` is the
 * cursor for older pages, and null when the page is not full.
 */
export async function handleGetMessages(
  request: Request,
  env: Env,
  workspaceId: string,
  chatId: string,
  requestId: string,
): Promise<Response> {
  const scope = await requireWorkspaceScope(request, env.DB, workspaceId, requestId);
  if (scope instanceof Response) return scope;

  const chat = await getChat(env.DB, workspaceId, chatId);
  if (!chat) {
    return jsonError(404, 'not_found', 'Chat not found in this workspace.', requestId);
  }

  const url = new URL(request.url);
  const beforeRaw = url.searchParams.get('before_sequence');
  const beforeSequence = beforeRaw === null ? undefined : Number(beforeRaw);
  if (beforeSequence !== undefined && (!Number.isSafeInteger(beforeSequence) || beforeSequence < 1 || !/^\d+$/.test(beforeRaw!))) {
    return jsonError(422, 'validation_error', 'before_sequence must be an integer.', requestId);
  }

  const limitRaw = url.searchParams.get('limit');
  const requestedLimit =
    limitRaw === null ? DOMAIN_BOUNDS.MAX_TRANSCRIPT_PAGE : Number(limitRaw);
  if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1 || (limitRaw !== null && !/^\d+$/.test(limitRaw))) {
    return jsonError(422, 'validation_error', 'limit must be a positive integer.', requestId);
  }
  const limit = Math.min(requestedLimit, DOMAIN_BOUNDS.MAX_TRANSCRIPT_PAGE);

  const messages = await listChatMessages(env.DB, workspaceId, chatId, {
    beforeSeq: beforeSequence,
    limit,
  });

  const body: MessageListResponse = {
    chat_id: chatId,
    messages,
    next_before_sequence:
      messages.length === limit && messages.length > 0 ? messages[0]!.sequence : null,
  };

  return jsonSuccess(body, 200, { 'x-request-id': requestId });
}

function parseClarArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

/**
 * GET /api/workspaces/:workspaceId/chats/:chatId/snapshot
 *
 * Returns chat detail, newest transcript page, activity log, pending
 * clarifications, and hydrated run details in ONE HTTP roundtrip behind a
 * single auth+membership check.
 */
export async function handleGetChatSnapshot(
  request: Request,
  env: Env,
  workspaceId: string,
  chatId: string,
  requestId: string,
): Promise<Response> {
  const scope = await requireWorkspaceScope(request, env.DB, workspaceId, requestId);
  if (scope instanceof Response) return scope;

  const limit = DOMAIN_BOUNDS.MAX_TRANSCRIPT_PAGE;
  const wave1 = await env.DB.batch([
    env.DB
      .prepare(
        `SELECT id, workspace_id, author_user_id,
                (SELECT display_name FROM users WHERE users.id = chats.author_user_id) AS author_display_name,
                title, model_override, thinking_override_json, is_archived, activity_cursor, created_at, updated_at, last_activity_at
         FROM chats WHERE id = ? AND workspace_id = ?`,
      )
      .bind(chatId, workspaceId),
    env.DB
      .prepare(
        `SELECT id, workspace_id, chat_id, author_user_id,
                (SELECT display_name FROM users WHERE users.id = chat_messages.author_user_id) AS author_display_name,
                author_kind, channel, inbound_message_id, client_message_id, content_text, media_id, run_id, sequence, created_at, updated_at
         FROM chat_messages WHERE workspace_id = ? AND chat_id = ?
         ORDER BY sequence DESC LIMIT ?`,
      )
      .bind(workspaceId, chatId, limit),
    env.DB
      .prepare(
        `SELECT id, workspace_id, chat_id, run_id, cursor, type, payload_json, created_at
         FROM run_activity
         WHERE workspace_id = ? AND chat_id = ? AND cursor > 0
         ORDER BY cursor ASC LIMIT ?`,
      )
      .bind(workspaceId, chatId, ACTIVITY_BOUNDS.MAX_CATCHUP_PAGE),
    env.DB
      .prepare(
        `SELECT id, chat_id, run_id, requester_user_id, question, intended_operation,
                missing_fields, candidates_json, status, created_at
         FROM pending_clarifications WHERE workspace_id = ? AND chat_id = ? AND status = 'pending'
         ORDER BY created_at DESC LIMIT 50`,
      )
      .bind(workspaceId, chatId),
  ]);

  const chatRow = ((wave1[0]?.results ?? [])[0] as Record<string, unknown> | undefined) ?? null;
  if (!chatRow) {
    return jsonError(404, 'not_found', 'Chat not found in this workspace.', requestId);
  }

  let thinkingOverride: { model_key: string; choice_id: string } | null = null;
  if (chatRow['thinking_override_json']) {
    try {
      thinkingOverride = JSON.parse(String(chatRow['thinking_override_json'])) as { model_key: string; choice_id: string };
    } catch {
      thinkingOverride = null;
    }
  }

  const detail: ChatDetailResponse = {
    chat: {
      id: String(chatRow['id']),
      workspace_id: String(chatRow['workspace_id']),
      author_user_id: String(chatRow['author_user_id']),
      author_display_name: chatRow['author_display_name'] ? String(chatRow['author_display_name']) : null,
      title: String(chatRow['title']),
      model_override: chatRow['model_override'] ? String(chatRow['model_override']) : null,
      thinking_override: thinkingOverride,
      is_archived: Boolean(chatRow['is_archived']),
      last_activity_at: String(chatRow['last_activity_at']),
      created_at: String(chatRow['created_at']),
    },
    is_author: String(chatRow['author_user_id']) === scope.user.id,
  };

  const msgRows = ((wave1[1]?.results ?? []) as Record<string, unknown>[]).reverse();
  const msgIds = msgRows.map((r) => String(r['id']));
  const runIds = [...new Set(msgRows.map((r) => (r['run_id'] ? String(r['run_id']) : null)).filter((id): id is string => Boolean(id)))];

  const loadAttachments = async (): Promise<{ img: Map<string, string[]>; doc: Map<string, string[]> }> => {
    const img = new Map<string, string[]>();
    const doc = new Map<string, string[]>();
    if (msgIds.length === 0) return { img, doc };
    const placeholders = msgIds.map(() => '?').join(',');
    try {
      const [imgRes, docRes] = await env.DB.batch([
        env.DB
          .prepare(
            `SELECT chat_message_id, media_id FROM message_image_attachments
             WHERE workspace_id = ? AND chat_message_id IN (${placeholders}) ORDER BY position ASC`,
          )
          .bind(workspaceId, ...msgIds),
        env.DB
          .prepare(
            `SELECT chat_message_id, media_id FROM message_document_attachments
             WHERE workspace_id = ? AND chat_message_id IN (${placeholders}) ORDER BY position ASC`,
          )
          .bind(workspaceId, ...msgIds),
      ]);
      for (const link of ((imgRes?.results ?? []) as Array<{ chat_message_id: string; media_id: string }>)) {
        const list = img.get(link.chat_message_id) ?? [];
        list.push(link.media_id);
        img.set(link.chat_message_id, list);
      }
      for (const link of ((docRes?.results ?? []) as Array<{ chat_message_id: string; media_id: string }>)) {
        const list = doc.get(link.chat_message_id) ?? [];
        list.push(link.media_id);
        doc.set(link.chat_message_id, list);
      }
    } catch {
      // Degrade gracefully on attachment table errors.
    }
    return { img, doc };
  };

  const [attachments, runs] = await Promise.all([
    loadAttachments(),
    runIds.length > 0 ? loadRunDetailsBatch(env.DB, workspaceId, runIds) : Promise.resolve([]),
  ]);

  const messages: ChatMessage[] = msgRows.map((r) => ({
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
    image_media_ids: attachments.img.get(String(r['id'])) ?? null,
    document_media_ids: attachments.doc.get(String(r['id'])) ?? null,
    run_id: r['run_id'] ? String(r['run_id']) : null,
    sequence: Number(r['sequence']),
    created_at: String(r['created_at']),
    updated_at: String(r['updated_at']),
  }));

  const activities = ((wave1[2]?.results ?? []) as Record<string, unknown>[]).map(publicActivityFromRow);
  const clarifications: ClarificationSummary[] = ((wave1[3]?.results ?? []) as Record<string, unknown>[]).map((row) => ({
    id: String(row['id']),
    chat_id: String(row['chat_id']),
    run_id: row['run_id'] ? String(row['run_id']) : null,
    question: String(row['question']),
    intended_operation: String(row['intended_operation']),
    missing_fields: parseClarArray(row['missing_fields']),
    candidates: row['candidates_json'] ? parseClarArray(row['candidates_json']) : null,
    status: String(row['status']) as ClarificationSummary['status'],
    created_at: String(row['created_at']),
    answerable_by_caller: String(row['requester_user_id']) === scope.user.id && row['status'] === 'pending',
  }));

  const payload: ChatSnapshotResponse = {
    detail,
    messages,
    next_before_sequence:
      messages.length === limit && messages.length > 0 ? messages[0]!.sequence : null,
    runs,
    activities,
    latest_cursor: Number(chatRow['activity_cursor'] ?? 0),
    clarifications,
  };
  return jsonSuccess(payload, 200, { 'x-request-id': requestId });
}