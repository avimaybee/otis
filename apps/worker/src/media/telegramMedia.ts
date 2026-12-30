/**
 * @otis/worker/media/telegramMedia
 * Native Telegram photo and supported document ingestion.
 *
 * Downloads through api.telegram.org with strict byte caps, validates container
 * magic bytes (JPEG/PNG/WebP images, %PDF- PDFs, or valid UTF-8 text files),
 * writes privately to R2, and commits durable acceptance atomically with
 * message_image_attachments / message_document_attachments.
 */

import type { TelegramDocumentObject, TelegramPhotoSize } from '@otis/channels';
import { DEFAULT_CHAT_MODEL, IMAGE_BOUNDS } from '@otis/contracts';
import { resolveThinkingSnapshot } from '../inbox/repository.js';
import { dirtyRetrievalSourceStatement } from '../retrieval/index.js';
import { resolveModelForChat, type PlatformKeys } from '../providers/service.js';
import { inspectImageBytes } from './container.js';
import {
  createValidatedMedia,
  linkDocumentAttachmentStatement,
  linkImageAttachmentStatement,
} from './repository.js';
import type { TelegramFileFetch } from './telegramVoice.js';

const TELEGRAM_API_ORIGIN = 'https://api.telegram.org';
const MAX_PDF_BYTES = 20 * 1024 * 1024;
const MAX_TEXT_DOC_BYTES = 2 * 1024 * 1024;

export type TelegramMediaErrorCode =
  | 'file_unavailable'
  | 'too_large'
  | 'invalid_media'
  | 'model_no_vision'
  | 'transport_failed';

export class TelegramMediaError extends Error {
  public readonly code: TelegramMediaErrorCode;

  constructor(code: TelegramMediaErrorCode, message: string) {
    super(message);
    this.name = 'TelegramMediaError';
    this.code = code;
  }
}

async function readBounded(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function downloadTelegramFile(
  botToken: string,
  fileId: string,
  maxBytes: number,
  fetchFn: TelegramFileFetch,
): Promise<Uint8Array> {
  let filePath = '';
  try {
    const infoRes = await fetchFn(
      `${TELEGRAM_API_ORIGIN}/bot${botToken}/getFile?file_id=${encodeURIComponent(fileId)}`,
      { method: 'GET' },
    );
    if (!infoRes.ok) {
      throw new TelegramMediaError('file_unavailable', 'Telegram could not find that file.');
    }
    const info = (await infoRes.json()) as { ok?: boolean; result?: { file_path?: string; file_size?: number } };
    if (!info.ok || typeof info.result?.file_path !== 'string' || !info.result.file_path) {
      throw new TelegramMediaError('file_unavailable', 'Telegram did not return a downloadable file path.');
    }
    if (typeof info.result.file_size === 'number' && info.result.file_size > maxBytes) {
      throw new TelegramMediaError('too_large', `This file exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit.`);
    }
    filePath = info.result.file_path;
  } catch (err) {
    if (err instanceof TelegramMediaError) throw err;
    throw new TelegramMediaError('transport_failed', 'Failed to reach Telegram file info.');
  }

  try {
    const res = await fetchFn(`${TELEGRAM_API_ORIGIN}/file/bot${botToken}/${filePath}`, { method: 'GET' });
    if (!res.ok) {
      throw new TelegramMediaError('file_unavailable', 'Telegram did not return the file bytes.');
    }
    const bytes = await readBounded(res, maxBytes);
    if (!bytes) {
      throw new TelegramMediaError('too_large', `This file exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit.`);
    }
    return bytes;
  } catch (err) {
    if (err instanceof TelegramMediaError) throw err;
    throw new TelegramMediaError('transport_failed', 'Telegram file download failed.');
  }
}

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function sanitizeFilename(raw: string | undefined, fallback: string): string {
  const base = (raw || fallback).split(/[\\/]/).at(-1) || fallback;
  const cleaned = [...base].filter((c) => c.charCodeAt(0) >= 32).join('').trim().slice(0, 200);
  return cleaned || fallback;
}

export interface TelegramMediaAcceptResult {
  messageInId: string;
  chatMessageId: string;
  runId: string;
  mediaId: string;
}

export async function acceptTelegramPhotoMessage(params: {
  db: D1Database;
  storage: R2Bucket;
  workspaceId: string;
  userId: string;
  chatId: string;
  botToken: string;
  externalId: string;
  fingerprint: string;
  persistedPayload: string;
  photo: TelegramPhotoSize;
  caption?: string;
  nowIso: string;
  fetchFn: TelegramFileFetch;
  platformKeys?: PlatformKeys;
}): Promise<TelegramMediaAcceptResult> {
  const maxBytes = IMAGE_BOUNDS.MAX_BYTES;
  if (typeof params.photo.file_size === 'number' && params.photo.file_size > maxBytes) {
    throw new TelegramMediaError('too_large', `Images must be at most ${Math.round(maxBytes / (1024 * 1024))} MB.`);
  }

  const resolvedModel = await resolveModelForChat(params.db, {
    workspaceId: params.workspaceId,
    actorUserId: params.userId,
    chatId: params.chatId,
    platformKeys: params.platformKeys,
  });
  if (resolvedModel.available && resolvedModel.entry.capabilities.vision === 'unsupported') {
    throw new TelegramMediaError(
      'model_no_vision',
      `Your current model (${resolvedModel.entry.displayName}) does not support images. Use /model to switch first.`,
    );
  }

  const bytes = await downloadTelegramFile(params.botToken, params.photo.file_id, maxBytes, params.fetchFn);
  const inspection = inspectImageBytes(bytes);
  if (!inspection.format) {
    throw new TelegramMediaError('invalid_media', 'Unsupported or corrupted image file. Supported: JPEG, PNG, WebP.');
  }
  const imageFormat = inspection.format;

  const mediaId = `med_${crypto.randomUUID()}`;
  const objectKey = `workspace/${params.workspaceId}/media/${mediaId}`;
  await params.storage.put(objectKey, bytes, { httpMetadata: { contentType: imageFormat } });

  try {
    await createValidatedMedia(params.db, {
      mediaId,
      workspaceId: params.workspaceId,
      chatId: params.chatId,
      uploaderUserId: params.userId,
      format: imageFormat,
      contentType: imageFormat,
      byteSize: bytes.byteLength,
      durationMs: 0,
      objectKey,
      nowIso: params.nowIso,
    });

    const messageInId = `min_${crypto.randomUUID()}`;
    const chatMessageId = `msg_${crypto.randomUUID()}`;
    const runId = `run_${crypto.randomUUID()}`;
    const outboxId = `out_${crypto.randomUUID()}`;
    const activityId = `act_${crypto.randomUUID()}`;
    const text = params.caption?.trim() || 'Sent an image.';
    const { thinkingSnapshotJson } = await resolveThinkingSnapshot(params.db, {
      workspaceId: params.workspaceId,
      chatId: params.chatId,
    });

    await params.db.batch([
      params.db
        .prepare(
          `INSERT INTO acceptance_guards (id, guard_ok)
           VALUES (
             ?,
             (SELECT 1 FROM workspace_users wu
              JOIN chats c ON c.id = ? AND c.workspace_id = wu.workspace_id AND c.author_user_id = wu.user_id
              WHERE wu.workspace_id = ? AND wu.user_id = ?)
           )
           ON CONFLICT(id) DO UPDATE SET guard_ok = excluded.guard_ok`,
        )
        .bind(`guard_tg_accept_${params.workspaceId}`, params.chatId, params.workspaceId, params.userId),
      params.db
        .prepare(`UPDATE workspaces SET last_acceptance_sequence = last_acceptance_sequence + 1, updated_at = ? WHERE id = ?`)
        .bind(params.nowIso, params.workspaceId),
      params.db
        .prepare(`UPDATE chats SET activity_cursor = activity_cursor + 1, last_activity_at = ?, updated_at = ? WHERE id = ?`)
        .bind(params.nowIso, params.nowIso, params.chatId),
      params.db
        .prepare(
          `INSERT INTO messages_in (id, workspace_id, user_id, channel, external_id, payload_fingerprint, raw_payload, status, acceptance_sequence, chat_id, created_at, updated_at)
           VALUES (?, ?, ?, 'telegram', ?, ?, ?, 'queued', (SELECT last_acceptance_sequence FROM workspaces WHERE id = ?), ?, ?, ?)`,
        )
        .bind(messageInId, params.workspaceId, params.userId, params.externalId, params.fingerprint, params.persistedPayload, params.workspaceId, params.chatId, params.nowIso, params.nowIso),
      params.db
        .prepare(
          `INSERT INTO agent_runs (id, workspace_id, chat_id, source_message_id, source_job_id, executor_kind, status, model_key, thinking_snapshot_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, NULL, 'agent', 'queued',
             (SELECT COALESCE(c.model_override, s.default_model, '${DEFAULT_CHAT_MODEL}') FROM chats c LEFT JOIN workspace_settings s ON s.workspace_id = c.workspace_id WHERE c.id = ?), ?, ?, ?)`,
        )
        .bind(runId, params.workspaceId, params.chatId, messageInId, params.chatId, thinkingSnapshotJson, params.nowIso, params.nowIso),
      params.db
        .prepare(
          `INSERT INTO chat_messages (id, workspace_id, chat_id, author_user_id, author_kind, channel, inbound_message_id, client_message_id, content_text, media_id, run_id, sequence, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'member', 'telegram', ?, ?, ?, NULL, ?, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM chat_messages WHERE chat_id = ?), ?, ?)`,
        )
        .bind(chatMessageId, params.workspaceId, params.chatId, params.userId, messageInId, params.externalId, text, runId, params.chatId, params.nowIso, params.nowIso),
      linkImageAttachmentStatement(params.db, {
        chatMessageId,
        workspaceId: params.workspaceId,
        mediaId,
        position: 0,
        nowIso: params.nowIso,
      }),
      ...(params.caption?.trim()
        ? [
            dirtyRetrievalSourceStatement(params.db, {
              workspaceId: params.workspaceId,
              sourceKind: 'message',
              sourceId: chatMessageId,
              ownerUserId: params.userId,
              chatId: params.chatId,
              sourceUpdatedAt: params.nowIso,
            }),
          ]
        : []),
      params.db
        .prepare(
          `INSERT INTO run_activity (id, workspace_id, chat_id, run_id, cursor, type, payload_json, created_at)
           VALUES (?, ?, ?, ?, (SELECT activity_cursor FROM chats WHERE id = ?), 'message_accepted', ?, ?)`,
        )
        .bind(activityId, params.workspaceId, params.chatId, runId, params.chatId, JSON.stringify({ text, channel: 'telegram', image_media_ids: [mediaId] }), params.nowIso),
      params.db
        .prepare(
          `INSERT INTO outbox (id, workspace_id, destination, topic, payload_json, status, created_at, updated_at)
           VALUES (?, ?, 'workspace_actor', 'execute_run', ?, 'pending', ?, ?)`,
        )
        .bind(outboxId, params.workspaceId, JSON.stringify({ run_id: runId, chat_id: params.chatId, message_id: chatMessageId, client_message_id: params.externalId }), params.nowIso, params.nowIso),
    ]);

    return { messageInId, chatMessageId, runId, mediaId };
  } catch (err) {
    await params.storage.delete(objectKey).catch(() => undefined);
    throw err;
  }
}

export async function acceptTelegramDocumentMessage(params: {
  db: D1Database;
  storage: R2Bucket;
  dispatchQueue?: Queue;
  workspaceId: string;
  userId: string;
  chatId: string;
  botToken: string;
  externalId: string;
  fingerprint: string;
  persistedPayload: string;
  document: TelegramDocumentObject;
  caption?: string;
  nowIso: string;
  fetchFn: TelegramFileFetch;
}): Promise<TelegramMediaAcceptResult> {
  const filename = sanitizeFilename(params.document.file_name, 'document.txt');
  const mime = (params.document.mime_type || '').toLowerCase();
  const isPdf = /\.pdf$/i.test(filename) || mime === 'application/pdf';
  const isMd = /\.(md|markdown)$/i.test(filename) || mime === 'text/markdown';
  const isText = !isPdf && (/\.(txt|text|csv|tsv|vcf)$/i.test(filename) || isMd || mime.startsWith('text/'));

  if (!isPdf && !isText) {
    throw new TelegramMediaError('invalid_media', 'Supported documents are PDF, TXT, Markdown, CSV, TSV, and vCard.');
  }

  const maxBytes = isPdf ? MAX_PDF_BYTES : MAX_TEXT_DOC_BYTES;
  if (typeof params.document.file_size === 'number' && params.document.file_size > maxBytes) {
    throw new TelegramMediaError('too_large', isPdf ? 'PDFs can be up to 20 MB.' : 'Text files can be up to 2 MB.');
  }

  const bytes = await downloadTelegramFile(params.botToken, params.document.file_id, maxBytes, params.fetchFn);
  if (bytes.byteLength === 0) {
    throw new TelegramMediaError('invalid_media', 'The document is empty.');
  }

  let contentType = 'application/pdf';
  let ext = 'pdf';
  let extractedText: string | null = null;
  if (isPdf) {
    if (bytes.byteLength < 8 || new TextDecoder().decode(bytes.subarray(0, 5)) !== '%PDF-') {
      throw new TelegramMediaError('invalid_media', 'That file is not a valid PDF.');
    }
  } else {
    try {
      extractedText = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new TelegramMediaError('invalid_media', 'Text files must be valid UTF-8.');
    }
    if (extractedText.charCodeAt(0) === 0xfeff) extractedText = extractedText.slice(1);
    if (extractedText.includes('\0')) {
      throw new TelegramMediaError('invalid_media', 'Binary files are not accepted as text documents.');
    }
    contentType = isMd ? 'text/markdown' : 'text/plain';
    ext = isMd ? 'md' : 'txt';
  }

  const mediaId = `med_${crypto.randomUUID()}`;
  const hash = await sha256Hex(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  const objectKey = `${params.workspaceId}/documents/${mediaId}/original.${ext}`;
  const expiresAt = new Date(new Date(params.nowIso).getTime() + 14 * 86400000).toISOString();
  const tokenExpiresAt = new Date(new Date(params.nowIso).getTime() + 7200000).toISOString();

  await params.storage.put(objectKey, bytes, { httpMetadata: { contentType } });

  let textResultKey: string | null = null;
  let textChunksJson: string | null = null;
  let extractionState = 'pending';

  if (extractedText !== null) {
    const chunks: string[] = [];
    for (let at = 0; at < extractedText.length; ) {
      let end = Math.min(at + 6000, extractedText.length);
      if (end < extractedText.length) {
        const paragraph = extractedText.lastIndexOf('\n', end);
        if (paragraph > at + 3000) end = paragraph + 1;
      }
      chunks.push(extractedText.slice(at, end));
      at = end;
    }
    textResultKey = `${params.workspaceId}/documents/${mediaId}/text-direct.json`;
    await params.storage.put(textResultKey, JSON.stringify(chunks), {
      httpMetadata: { contentType: 'application/json' },
    });
    textChunksJson = JSON.stringify(chunks.map((c, n) => ({ index: n, characters: c.length })));
    extractionState = extractedText.length >= 20 ? 'ready' : 'needs_visual';
  }

  try {
    const messageInId = `min_${crypto.randomUUID()}`;
    const chatMessageId = `msg_${crypto.randomUUID()}`;
    const runId = `run_${crypto.randomUUID()}`;
    const outboxId = `out_${crypto.randomUUID()}`;
    const activityId = `act_${crypto.randomUUID()}`;
    const text = params.caption?.trim() || `Attached ${filename}.`;
    const { thinkingSnapshotJson } = await resolveThinkingSnapshot(params.db, {
      workspaceId: params.workspaceId,
      chatId: params.chatId,
    });

    await params.db.batch([
      params.db
        .prepare(
          `INSERT INTO acceptance_guards (id, guard_ok)
           VALUES (
             ?,
             (SELECT 1 FROM workspace_users wu
              JOIN chats c ON c.id = ? AND c.workspace_id = wu.workspace_id AND c.author_user_id = wu.user_id
              WHERE wu.workspace_id = ? AND wu.user_id = ?)
           )
           ON CONFLICT(id) DO UPDATE SET guard_ok = excluded.guard_ok`,
        )
        .bind(`guard_tg_accept_${params.workspaceId}`, params.chatId, params.workspaceId, params.userId),
      params.db
        .prepare(
          `INSERT INTO media_objects
             (id, workspace_id, chat_id, uploader_user_id, state, object_key, content_type, byte_size, filename,
              upload_token_hash, upload_token_expires_at, validated_at, upload_completed_at, expires_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'ready', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(mediaId, params.workspaceId, params.chatId, params.userId, objectKey, contentType, bytes.byteLength, filename, hash, tokenExpiresAt, params.nowIso, params.nowIso, expiresAt, params.nowIso, params.nowIso),
      params.db
        .prepare(
          `INSERT INTO document_extractions(media_id, workspace_id, checksum, state, result_key, chunks_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(mediaId, params.workspaceId, hash, extractionState, textResultKey, textChunksJson, params.nowIso),
      params.db
        .prepare(`UPDATE workspaces SET last_acceptance_sequence = last_acceptance_sequence + 1, updated_at = ? WHERE id = ?`)
        .bind(params.nowIso, params.workspaceId),
      params.db
        .prepare(`UPDATE chats SET activity_cursor = activity_cursor + 1, last_activity_at = ?, updated_at = ? WHERE id = ?`)
        .bind(params.nowIso, params.nowIso, params.chatId),
      params.db
        .prepare(
          `INSERT INTO messages_in (id, workspace_id, user_id, channel, external_id, payload_fingerprint, raw_payload, status, acceptance_sequence, chat_id, created_at, updated_at)
           VALUES (?, ?, ?, 'telegram', ?, ?, ?, 'queued', (SELECT last_acceptance_sequence FROM workspaces WHERE id = ?), ?, ?, ?)`,
        )
        .bind(messageInId, params.workspaceId, params.userId, params.externalId, params.fingerprint, params.persistedPayload, params.workspaceId, params.chatId, params.nowIso, params.nowIso),
      params.db
        .prepare(
          `INSERT INTO agent_runs (id, workspace_id, chat_id, source_message_id, source_job_id, executor_kind, status, model_key, thinking_snapshot_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, NULL, 'agent', 'queued',
             (SELECT COALESCE(c.model_override, s.default_model, '${DEFAULT_CHAT_MODEL}') FROM chats c LEFT JOIN workspace_settings s ON s.workspace_id = c.workspace_id WHERE c.id = ?), ?, ?, ?)`,
        )
        .bind(runId, params.workspaceId, params.chatId, messageInId, params.chatId, thinkingSnapshotJson, params.nowIso, params.nowIso),
      params.db
        .prepare(
          `INSERT INTO chat_messages (id, workspace_id, chat_id, author_user_id, author_kind, channel, inbound_message_id, client_message_id, content_text, media_id, run_id, sequence, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'member', 'telegram', ?, ?, ?, NULL, ?, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM chat_messages WHERE chat_id = ?), ?, ?)`,
        )
        .bind(chatMessageId, params.workspaceId, params.chatId, params.userId, messageInId, params.externalId, text, runId, params.chatId, params.nowIso, params.nowIso),
      linkDocumentAttachmentStatement(params.db, {
        chatMessageId,
        workspaceId: params.workspaceId,
        mediaId,
        position: 0,
        nowIso: params.nowIso,
      }),
      dirtyRetrievalSourceStatement(params.db, {
        workspaceId: params.workspaceId,
        sourceKind: 'message',
        sourceId: chatMessageId,
        ownerUserId: params.userId,
        chatId: params.chatId,
        sourceUpdatedAt: params.nowIso,
      }),
      params.db
        .prepare(
          `INSERT INTO run_activity (id, workspace_id, chat_id, run_id, cursor, type, payload_json, created_at)
           VALUES (?, ?, ?, ?, (SELECT activity_cursor FROM chats WHERE id = ?), 'message_accepted', ?, ?)`,
        )
        .bind(activityId, params.workspaceId, params.chatId, runId, params.chatId, JSON.stringify({ text, channel: 'telegram', document_media_ids: [mediaId] }), params.nowIso),
      params.db
        .prepare(
          `INSERT INTO outbox (id, workspace_id, destination, topic, payload_json, status, created_at, updated_at)
           VALUES (?, ?, 'workspace_actor', 'execute_run', ?, 'pending', ?, ?)`,
        )
        .bind(outboxId, params.workspaceId, JSON.stringify({ run_id: runId, chat_id: params.chatId, message_id: chatMessageId, client_message_id: params.externalId }), params.nowIso, params.nowIso),
    ]);

    if (isPdf && params.dispatchQueue) {
      await params.dispatchQueue
        .send({ kind: 'document_extract', workspace_id: params.workspaceId, job_id: mediaId })
        .catch(() => undefined);
    }

    return { messageInId, chatMessageId, runId, mediaId };
  } catch (err) {
    await params.storage.delete(objectKey).catch(() => undefined);
    if (textResultKey) await params.storage.delete(textResultKey).catch(() => undefined);
    throw err;
  }
}
