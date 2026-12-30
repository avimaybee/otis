/**
 * Telegram durable outbound delivery (009A).
 *
 * Delivery rows are created atomically inside completion batches and sent by
 * this bounded worker — never inline during business commits, so no
 * transaction spans provider/Telegram I/O. One conditional claim per row
 * (pending -> sending) means overlapping consumers never double-send; the
 * server UUID-keyed rows plus same-answer reuse keep redelivery safe.
 *
 * Outcome policy: ok:true + recorded outcome -> delivered; explicit 400/403
 * -> failed_known (terminal); 429 -> pending with next_retry_at honoring
 * retry_after (minimum one second, bounded attempts); transport/timeout/5xx
 * without trustworthy rejection, malformed responses, crashes, or success
 * that cannot be recorded -> outcome_unknown (never automatic pending:
 * Telegram sendMessage has no idempotency key here). Stale sending rows
 * with no recorded result become outcome_unknown after 30 seconds; a late
 * original sender cannot overwrite that transition.
 */

import { replyMarkupForPart, splitTelegramText, splitTelegramMarkdown, type TelegramReplyMarkup, type TelegramTextEntity } from '@otis/channels';

export const TELEGRAM_API_BASE = 'https://api.telegram.org';
export const TELEGRAM_SEND_TIMEOUT_MS = 10_000;
export const TELEGRAM_STALE_SENDING_SECONDS = 30;
export const TELEGRAM_DELIVERY_BATCH = 5;
export const TELEGRAM_SEND_PACING_MS = 1000;
export const TELEGRAM_DELIVERY_TOPIC = 'send_message';
export const TELEGRAM_DELIVERY_PAYLOAD_VERSION = 1;

export type TelegramDeliveryKind = 'final' | 'question' | 'command' | 'failure' | 'admin' | 'brief' | 'reminder';

export interface TelegramDeliveryPayload {
  payload_version: 1;
  user_id: string;
  workspace_id: string;
  chat_id: string;
  bot_installation_id: string;
  telegram_user_id: string;
  telegram_chat_id: string;
  source_message_id: string;
  run_id: string | null;
  kind: TelegramDeliveryKind;
  /** Stable per-response key: run ID for finals, clarification ID for questions. */
  key: string;
  part_index: number;
  part_count: number;
  previous_part_id: string | null;
  clarification_id: string | null;
  text: string;
  /** Optional UTF-16 entities; older persisted plain-text rows remain valid. */
  entities?: TelegramTextEntity[];
  /** Rendered plaintext retry, including inline link destinations. */
  fallback_text?: string;
  /** Recorded Bot API message ID after a successful send (for reply routing). */
  telegram_message_id?: number | null;
  /**
   * Scheduled-brief reference (kind 'brief' only). The delivery row carries
   * no inbound source message, so the consumer revalidates against this
   * canonical brief row instead of a source update. Absent for reply kinds.
   */
  brief_id?: string | null;
  /**
   * One-off reminder reference (kind 'reminder' only). Same shape as the
   * brief reference: the consumer revalidates the canonical reminder row
   * (still pending, member intact) instead of a source update.
   */
  reminder_id?: string | null;
  /** Optional reply markup, such as inline keyboard buttons. */
  reply_markup?: TelegramReplyMarkup | null;
}

export interface TelegramDeliveryTarget {
  botInstallationId: string;
  telegramUserId: string;
  telegramChatId: string;
}

/**
 * One bounded reader for persisted Telegram source payloads: plain updates
 * are their own source; envelopes carry the redacted update beside
 * metadata (`telegram.reply`, `telegram.result`, `telegram.clarification_id`).
 * Returns null pieces instead of guessing when parsing fails.
 */
export function parseTelegramRawPayload(rawPayload: unknown): {
  update: Record<string, unknown> | null;
  telegram: Record<string, unknown> | null;
} {
  try {
    const parsed = JSON.parse(String(rawPayload ?? '{}')) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return { update: null, telegram: null };
    const telegram =
      parsed['telegram'] && typeof parsed['telegram'] === 'object'
        ? (parsed['telegram'] as Record<string, unknown>)
        : null;
    const inner =
      parsed['update'] && typeof parsed['update'] === 'object'
        ? (parsed['update'] as Record<string, unknown>)
        : null;
    return { update: inner ?? parsed, telegram };
  } catch {
    return { update: null, telegram: null };
  }
}

/**
 * Resolves the private-chat delivery target for a telegram source message.
 *
 * Exact source binding only: the Telegram sender ID comes from the stored
 * update itself, and the binding row must match BOTH that sender and the
 * source author user. A removed original binding can therefore never
 * receive data through a different surviving binding of the same user, and
 * legacy multiple bindings never retarget. The source row must be a
 * Telegram-channel message; anything else resolves to nothing.
 */
export async function resolveTelegramTarget(
  db: D1Database,
  sourceMessageId: string,
): Promise<TelegramDeliveryTarget | null> {
  const source = await db
    .prepare(`SELECT user_id, channel, external_id, raw_payload FROM messages_in WHERE id = ?`)
    .bind(sourceMessageId)
    .first<{ user_id: string | null; channel: string; external_id: string; raw_payload: string | null }>();
  if (!source || !source.user_id || source.channel !== 'telegram') return null;
  const installationId = String(source.external_id ?? '').split(':')[0] || '';
  if (!installationId) return null;
  const parsed = parseTelegramRawPayload(source.raw_payload);
  const message = parsed.update?.['message'] as
    | { from?: { id?: unknown }; chat?: { id?: unknown } }
    | undefined;
  const fromId = message?.from?.id;
  const chatRawId = message?.chat?.id;
  if (typeof fromId !== 'number' || !Number.isSafeInteger(fromId)) return null;
  if (typeof chatRawId !== 'number' || !Number.isSafeInteger(chatRawId)) return null;
  const senderId = String(fromId);
  // The binding must be the source sender's own current binding — never an
  // arbitrary first row for the user.
  const link = await db
    .prepare(`SELECT telegram_user_id FROM telegram_users WHERE telegram_user_id = ? AND user_id = ?`)
    .bind(senderId, String(source.user_id))
    .first<{ telegram_user_id: string }>();
  if (!link) return null;
  return { botInstallationId: installationId, telegramUserId: String(link.telegram_user_id), telegramChatId: String(chatRawId) };
}

/**
 * Revalidates a one-off reminder delivery row immediately before send.
 * Like briefs, reminders carry no inbound source message: the canonical
 * reminder row, current membership, the member's live Telegram binding and
 * the bot installation are all rechecked. A cancelled (or otherwise
 * non-sent) reminder, a removed member, or a changed binding cancels
 * instead of sending. Returns the verified target or a bounded safe reason.
 */
export async function resolveReminderDeliveryTarget(
  db: D1Database,
  payload: TelegramDeliveryPayload,
  installationId: string,
): Promise<{ target: TelegramDeliveryTarget } | { error: string }> {
  if (!payload.reminder_id) return { error: 'reminder reference missing' };
  const reminder = await db
    .prepare(`SELECT workspace_id, user_id, status FROM reminders WHERE id = ?`)
    .bind(payload.reminder_id)
    .first<{ workspace_id: string; user_id: string; status: string }>();
  if (!reminder || reminder.workspace_id !== payload.workspace_id || reminder.status !== 'sent') {
    return { error: 'reminder no longer available' };
  }
  // The delivery must name the reminder's own owner: a row retargeted to
  // another member in the same workspace cancels here.
  if (reminder.user_id !== payload.user_id) {
    return { error: 'reminder delivery identity mismatch' };
  }
  const member = await db
    .prepare(`SELECT 1 FROM workspace_users WHERE workspace_id = ? AND user_id = ?`)
    .bind(payload.workspace_id, payload.user_id)
    .first();
  if (!member) return { error: 'membership no longer valid' };
  const link = await db
    .prepare(
      `SELECT telegram_user_id FROM telegram_users
       WHERE telegram_user_id = ? AND user_id = ? AND selected_workspace_id = ?`,
    )
    .bind(payload.telegram_user_id, payload.user_id, payload.workspace_id)
    .first<{ telegram_user_id: string }>();
  if (!link) return { error: 'Telegram binding changed since this delivery was queued' };
  // Private-chat invariant: a reminder intent never addresses another chat.
  if (payload.telegram_chat_id !== payload.telegram_user_id) {
    return { error: 'reminder delivery target mismatch' };
  }
  if (payload.bot_installation_id !== installationId) {
    return { error: 'bot installation changed since this delivery was queued' };
  }
  return {
    target: {
      botInstallationId: installationId,
      telegramUserId: payload.telegram_user_id,
      telegramChatId: payload.telegram_chat_id,
    },
  };
}
/**
 * Revalidates a scheduled-brief delivery row immediately before send.
 * Briefs have no inbound source message, so there is no source update to
 * resolve: instead every persisted reference is rechecked — the canonical
 * brief row, current membership, the member's live Telegram binding, and
 * the still-selected telegram schedule channel. Any drift cancels instead
 * of sending. Returns the verified target or a bounded safe reason.
 */
export async function resolveBriefDeliveryTarget(
  db: D1Database,
  payload: TelegramDeliveryPayload,
  installationId: string,
): Promise<{ target: TelegramDeliveryTarget } | { error: string }> {
  if (!payload.brief_id) return { error: 'brief reference missing' };
  const brief = await db
    .prepare(`SELECT workspace_id, user_id, chat_id, status FROM briefs WHERE id = ?`)
    .bind(payload.brief_id)
    .first<{ workspace_id: string; user_id: string; chat_id: string | null; status: string }>();
  if (!brief || brief.workspace_id !== payload.workspace_id || brief.status !== 'ready') {
    return { error: 'brief no longer available' };
  }
  // The delivery must name the brief's own owner and chat: a row retargeted
  // to another member (or another chat) in the same workspace cancels here,
  // before any binding or schedule check could pass it.
  if (brief.user_id !== payload.user_id || brief.chat_id !== payload.chat_id) {
    return { error: 'brief delivery identity mismatch' };
  }
  const member = await db
    .prepare(`SELECT 1 FROM workspace_users WHERE workspace_id = ? AND user_id = ?`)
    .bind(payload.workspace_id, payload.user_id)
    .first();
  if (!member) return { error: 'membership no longer valid' };
  const link = await db
    .prepare(
      `SELECT telegram_user_id FROM telegram_users
       WHERE telegram_user_id = ? AND user_id = ? AND selected_workspace_id = ?`,
    )
    .bind(payload.telegram_user_id, payload.user_id, payload.workspace_id)
    .first<{ telegram_user_id: string }>();
  if (!link) return { error: 'Telegram binding changed since this delivery was queued' };
  // Private-chat invariant: a brief intent never addresses another chat.
  if (payload.telegram_chat_id !== payload.telegram_user_id) {
    return { error: 'brief delivery target mismatch' };
  }
  const settings = await db
    .prepare(`SELECT brief_channel FROM member_settings WHERE workspace_id = ? AND user_id = ?`)
    .bind(payload.workspace_id, payload.user_id)
    .first<{ brief_channel: string }>();
  if (!settings || settings.brief_channel !== 'telegram') {
    return { error: 'telegram brief channel no longer selected' };
  }
  if (payload.bot_installation_id !== installationId) {
    return { error: 'bot installation changed since this delivery was queued' };
  }
  return {
    target: {
      botInstallationId: installationId,
      telegramUserId: payload.telegram_user_id,
      telegramChatId: payload.telegram_chat_id,
    },
  };
}

export interface TelegramDeliveryInput {
  workspaceId: string;
  userId: string;
  chatId: string;
  sourceMessageId: string;
  runId: string | null;
  kind: TelegramDeliveryKind;
  key: string;
  text: string;
  clarificationId?: string | null;
  /**
   * Canonical brief reference (kind 'brief' only): the consumer revalidates
   * scheduled delivery against this row instead of a source update.
   */
  briefId?: string | null;
  /**
   * Canonical reminder reference (kind 'reminder' only): the consumer
   * revalidates one-off delivery against this row instead of a source
   * update. A reminded member who left, or a cancelled reminder, cancels
   * the send instead of leaking it.
   */
  reminderId?: string | null;
  /**
   * Explicit routing target, for rows created in the same batch (link
   * redemption confirmation): resolution reads would not see uncommitted
   * rows, so the caller — which already verified everything — supplies it.
   */
  target?: TelegramDeliveryTarget;
  /** Optional reply markup, such as inline keyboard buttons. Attached to the final part. */
  replyMarkup?: TelegramReplyMarkup | null;
}

/**
 * Builds deterministic delivery-row INSERTs (OR IGNORE on the immutable
 * identical key only) for one logical response, split into ordered parts.
 * Synchronous variant for callers that already hold a verified target and
 * run inside a synchronous composition callback (ledger extra statements).
 * Each part carries its own key plus the previous-part dependency; later
 * parts are never sent while an earlier part is unknown/failed.
 */
export function buildTelegramDeliveryStatements(
  db: D1Database,
  input: TelegramDeliveryInput & { target: TelegramDeliveryTarget },
): D1PreparedStatement[] {
  // Commands, delivery notices and admin text may contain literal symbols.
  // Render assistant-generated conversational answers, questions and briefs.
  const rich = input.kind === 'final' || input.kind === 'question' || input.kind === 'brief';
  const parts = rich ? splitTelegramMarkdown(input.text) : splitTelegramText(input.text).map(text => ({ text, entities: [], fallbackText: undefined }));
  const now = new Date().toISOString();
  return parts.map(({ text, entities, fallbackText }, partIndex) => {
    const id = `tgdl_${input.sourceMessageId}_${input.kind}_${input.key}_${partIndex}`;
    const previousPartId = partIndex === 0 ? null : `tgdl_${input.sourceMessageId}_${input.kind}_${input.key}_${partIndex - 1}`;
    const isFinalPart = partIndex === parts.length - 1;
    const payload: TelegramDeliveryPayload = {
      payload_version: TELEGRAM_DELIVERY_PAYLOAD_VERSION,
      user_id: input.userId,
      workspace_id: input.workspaceId,
      chat_id: input.chatId,
      bot_installation_id: input.target.botInstallationId,
      telegram_user_id: input.target.telegramUserId,
      telegram_chat_id: input.target.telegramChatId,
      source_message_id: input.sourceMessageId,
      run_id: input.runId,
      kind: input.kind,
      key: input.key,
      part_index: partIndex,
      part_count: parts.length,
      previous_part_id: previousPartId,
      clarification_id: input.clarificationId ?? null,
      brief_id: input.briefId ?? null,
      reminder_id: input.reminderId ?? null,
      text,
      ...(entities.length ? { entities } : {}),
      ...(fallbackText ? { fallback_text: fallbackText } : {}),
      telegram_message_id: null,
      reply_markup: isFinalPart && input.replyMarkup ? input.replyMarkup : null,
    };
    return db.prepare(
      `INSERT OR IGNORE INTO outbox (id, workspace_id, destination, topic, payload_json, status, created_at, updated_at)
       VALUES (?, ?, 'telegram', ?, ?, 'pending', ?, ?)`,
    ).bind(id, input.workspaceId, TELEGRAM_DELIVERY_TOPIC, JSON.stringify(payload), now, now);
  });
}

/**
 * Resolves the target (or accepts an explicit one) and returns the ordered
 * delivery statements; no statements when the target cannot be proven.
 */
export async function buildTelegramDeliveryInserts(
  db: D1Database,
  input: TelegramDeliveryInput,
): Promise<D1PreparedStatement[]> {
  const target = input.target ?? (await resolveTelegramTarget(db, input.sourceMessageId));
  if (!target) return [];
  return buildTelegramDeliveryStatements(db, { ...input, target });
}

export type TelegramSendFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface TelegramSendResult {
  ok: boolean;
  chatId?: number;
  messageId?: number;
  retryable?: boolean;
  retryAfterSeconds?: number;
  terminal?: boolean;
  formatRejected?: boolean;
  reason?: string;
}

/**
 * One bounded sendMessage POST. Production base URL is pinned; tests inject
 * fetchFn. The token-bearing URL is never logged — only the chat ID and a
 * sanitized reason.
 */
export async function sendTelegramText(
  botToken: string,
  telegramChatId: string,
  text: string,
  replyMarkup: TelegramReplyMarkup | undefined,
  fetchFn: TelegramSendFetch = fetch,
  timeoutMs = TELEGRAM_SEND_TIMEOUT_MS,
  entities?: TelegramTextEntity[],
): Promise<TelegramSendResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(`${TELEGRAM_API_BASE}/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        chat_id: telegramChatId,
        text,
        ...(entities?.length ? { entities } : {}),
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      }),
    });
    // Parse the body regardless of HTTP status: Telegram reports real 429
    // and 403 responses with a JSON envelope, so classification must not be
    // shadowed by a non-2xx status. A 2xx carrying ok:true still requires
    // matching positive IDs; a non-2xx carrying ok:true (e.g. 5xx) proves
    // nothing and stays unknown.
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    const parsed = (body ?? {}) as {
      ok?: unknown;
      result?: { message_id?: unknown; chat?: { id?: unknown } };
      error_code?: unknown;
      description?: unknown;
      parameters?: { retry_after?: unknown };
    };
    if (response.ok && parsed.ok === true) {
      const messageId = parsed.result?.message_id;
      const chatId = parsed.result?.chat?.id;
      if (
        typeof messageId === 'number' && Number.isSafeInteger(messageId) && messageId > 0 &&
        String(chatId) === String(telegramChatId)
      ) {
        return { ok: true, chatId: Number(chatId), messageId };
      }
      return { ok: false, reason: `Telegram response mismatch for chat ${telegramChatId}` };
    }
    if (response.ok) {
      return { ok: false, reason: `malformed Telegram response for chat ${telegramChatId}` };
    }
    // Non-2xx: only a matching explicit rejection envelope classifies the
    // failure — the HTTP status must equal a numeric ok:false error_code.
    // 5xx, inconsistent (e.g. HTTP 429 + ok:true, HTTP 500 + error_code
    // 429) and malformed envelopes stay unknown, never delivered/retried.
    const explicitRejection =
      parsed.ok === false &&
      typeof parsed.error_code === 'number' &&
      parsed.error_code === response.status;
    if (!explicitRejection) {
      return { ok: false, reason: sanitizeReason(`Telegram error ${response.status} for chat ${telegramChatId}`) };
    }
    const errorCode = response.status;
    const description = typeof parsed.description === 'string' ? parsed.description : 'rejected';
    if (errorCode === 429) {
      const retryAfter = parsed.parameters && typeof parsed.parameters.retry_after === 'number'
        ? Math.max(1, Math.floor(parsed.parameters.retry_after))
        : 1;
      return { ok: false, retryable: true, retryAfterSeconds: retryAfter, reason: sanitizeReason(`Telegram flood control (${description})`) };
    }
    // An explicit 400 entity error proves that *nothing* was sent. Only
    // that rejection may enqueue a plaintext retry (never an unknown result).
    if (errorCode === 400 && entities?.length && /can't parse entities|cannot parse entities|could not parse entities|entity[_ ]bounds|entity (?:offset|length)|invalid (?:message )?entities/i.test(description)) {
      return { ok: false, formatRejected: true, reason: 'Telegram rejected message entities' };
    }
    if (errorCode === 400 || errorCode === 403) {
      return { ok: false, terminal: true, reason: sanitizeReason(`Telegram rejected (${errorCode}): ${description}`) };
    }
    return { ok: false, reason: sanitizeReason(`Telegram error ${errorCode} for chat ${telegramChatId}`) };
  } catch (err) {
    const reason = err instanceof Error ? err.name : String(err);
    return { ok: false, reason: sanitizeReason(`Telegram transport failure for chat ${telegramChatId}: ${reason}`) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sends a chat action (e.g. 'typing') to Telegram so users see the bot working.
 */
export async function sendTelegramChatAction(
  botToken: string,
  telegramChatId: string | number,
  action: 'typing' | 'record_voice' | 'upload_voice' = 'typing',
  fetchFn: TelegramSendFetch = fetch,
  timeoutMs = 5000,
): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(`${TELEGRAM_API_BASE}/bot${botToken}/sendChatAction`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        chat_id: telegramChatId,
        action,
      }),
    });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Answers a Telegram callback query to dismiss the client loading indicator.
 * Optionally displays an in-app toast notification or modal alert.
 */
export async function answerCallbackQuery(
  botToken: string,
  callbackQueryId: string,
  text?: string,
  showAlert = false,
  fetchFn: TelegramSendFetch = fetch,
  timeoutMs = TELEGRAM_SEND_TIMEOUT_MS,
): Promise<{ ok: boolean; reason?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(`${TELEGRAM_API_BASE}/bot${botToken}/answerCallbackQuery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        callback_query_id: callbackQueryId,
        ...(text ? { text } : {}),
        ...(showAlert ? { show_alert: true } : {}),
      }),
    });
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    const parsed = (body ?? {}) as { ok?: unknown; description?: unknown };
    if (response.ok && parsed.ok === true) {
      return { ok: true };
    }
    const reason = typeof parsed.description === 'string' ? parsed.description : `HTTP ${response.status}`;
    return { ok: false, reason: sanitizeReason(`answerCallbackQuery failed: ${reason}`) };
  } catch (err) {
    const reason = err instanceof Error ? err.name : String(err);
    return { ok: false, reason: sanitizeReason(`answerCallbackQuery transport failure: ${reason}`) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reacts to a user's message with a native emoji reaction (Telegram Bot API 7.0+).
 * Delivers immediate tactile feedback on message arrival.
 */
export async function sendTelegramReaction(
  botToken: string,
  telegramChatId: string | number,
  telegramMessageId: string | number,
  emoji = '✍️',
  fetchFn: TelegramSendFetch = fetch,
  timeoutMs = TELEGRAM_SEND_TIMEOUT_MS,
): Promise<{ ok: boolean; reason?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(`${TELEGRAM_API_BASE}/bot${botToken}/setMessageReaction`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        chat_id: telegramChatId,
        message_id: Number(telegramMessageId),
        reaction: [{ type: 'emoji', emoji }],
      }),
    });
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    const parsed = (body ?? {}) as { ok?: unknown; description?: unknown };
    if (response.ok && parsed.ok === true) {
      return { ok: true };
    }
    const reason = typeof parsed.description === 'string' ? parsed.description : `HTTP ${response.status}`;
    return { ok: false, reason: sanitizeReason(`setMessageReaction failed: ${reason}`) };
  } catch (err) {
    const reason = err instanceof Error ? err.name : String(err);
    return { ok: false, reason: sanitizeReason(`setMessageReaction transport failure: ${reason}`) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Updates an existing Telegram message's inline keyboard markup in place,
 * e.g. dismissing buttons once an option or action has been selected.
 */
export async function editTelegramMessageReplyMarkup(
  botToken: string,
  telegramChatId: string | number,
  telegramMessageId: string | number,
  replyMarkup?: TelegramReplyMarkup | null,
  fetchFn: TelegramSendFetch = fetch,
  timeoutMs = TELEGRAM_SEND_TIMEOUT_MS,
): Promise<{ ok: boolean; reason?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(`${TELEGRAM_API_BASE}/bot${botToken}/editMessageReplyMarkup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        chat_id: telegramChatId,
        message_id: Number(telegramMessageId),
        reply_markup: replyMarkup ?? { inline_keyboard: [] },
      }),
    });
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    const parsed = (body ?? {}) as { ok?: unknown; description?: unknown };
    if (response.ok && parsed.ok === true) {
      return { ok: true };
    }
    const reason = typeof parsed.description === 'string' ? parsed.description : `HTTP ${response.status}`;
    return { ok: false, reason: sanitizeReason(`editMessageReplyMarkup failed: ${reason}`) };
  } catch (err) {
    const reason = err instanceof Error ? err.name : String(err);
    return { ok: false, reason: sanitizeReason(`editMessageReplyMarkup transport failure: ${reason}`) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Edits the text and optional markup of an existing Telegram message in place.
 */
export async function editTelegramMessageText(
  botToken: string,
  telegramChatId: string | number,
  telegramMessageId: string | number,
  text: string,
  replyMarkup?: TelegramReplyMarkup | null,
  fetchFn: TelegramSendFetch = fetch,
  timeoutMs = TELEGRAM_SEND_TIMEOUT_MS,
): Promise<{ ok: boolean; reason?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(`${TELEGRAM_API_BASE}/bot${botToken}/editMessageText`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        chat_id: telegramChatId,
        message_id: Number(telegramMessageId),
        text,
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      }),
    });
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    const parsed = (body ?? {}) as { ok?: unknown; description?: unknown };
    if (response.ok && parsed.ok === true) {
      return { ok: true };
    }
    const reason = typeof parsed.description === 'string' ? parsed.description : `HTTP ${response.status}`;
    return { ok: false, reason: sanitizeReason(`editMessageText failed: ${reason}`) };
  } catch (err) {
    const reason = err instanceof Error ? err.name : String(err);
    return { ok: false, reason: sanitizeReason(`editMessageText transport failure: ${reason}`) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sends a native file document (.xlsx workbook, .json export) directly to the Telegram chat.
 * Uses standard multipart/form-data upload.
 */
export async function sendTelegramDocument(
  botToken: string,
  telegramChatId: string | number,
  documentBytes: Uint8Array | ArrayBuffer,
  filename: string,
  contentType: string,
  caption?: string,
  replyMarkup?: TelegramReplyMarkup | null,
  fetchFn: TelegramSendFetch = fetch,
  timeoutMs = 15000,
): Promise<TelegramSendResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const form = new FormData();
    form.append('chat_id', String(telegramChatId));
    form.append('document', new Blob([documentBytes as unknown as BlobPart], { type: contentType }), filename);
    if (caption) {
      form.append('caption', caption);
    }
    if (replyMarkup) {
      form.append('reply_markup', JSON.stringify(replyMarkup));
    }

    const response = await fetchFn(`${TELEGRAM_API_BASE}/bot${botToken}/sendDocument`, {
      method: 'POST',
      signal: controller.signal,
      body: form,
    });

    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    const parsed = (body ?? {}) as {
      ok?: unknown;
      result?: { message_id?: unknown; chat?: { id?: unknown } };
      error_code?: unknown;
      description?: unknown;
    };
    if (response.ok && parsed.ok === true) {
      const messageId = parsed.result?.message_id;
      const chatId = parsed.result?.chat?.id;
      if (
        typeof messageId === 'number' && Number.isSafeInteger(messageId) && messageId > 0 &&
        String(chatId) === String(telegramChatId)
      ) {
        return { ok: true, chatId: Number(chatId), messageId };
      }
      return { ok: true };
    }
    const description = typeof parsed.description === 'string' ? parsed.description : `HTTP ${response.status}`;
    return { ok: false, reason: sanitizeReason(`sendDocument rejected: ${description}`) };
  } catch (err) {
    const reason = err instanceof Error ? err.name : String(err);
    return { ok: false, reason: sanitizeReason(`sendDocument transport failure: ${reason}`) };
  } finally {
    clearTimeout(timer);
  }
}

export interface TelegramBotCommand {
  command: string;
  description: string;
}

export const OTIS_TELEGRAM_COMMANDS: TelegramBotCommand[] = [
  { command: 'today', description: 'Show your due work' },
  { command: 'new', description: 'Start a new conversation' },
  { command: 'model', description: 'View or switch model' },
  { command: 'thinking', description: 'View or set thinking level' },
  { command: 'undo', description: 'Undo the latest change' },
  { command: 'workspace', description: 'Switch active workspace' },
  { command: 'export', description: 'Download spreadsheet snapshot' },
  { command: 'status', description: 'Check assistant status' },
  { command: 'help', description: 'View available commands' },
];

/**
 * Configures the native Telegram chat Menu button to open the command menu.
 */
export async function setTelegramMenuButton(
  botToken: string,
  fetchFn: TelegramSendFetch = fetch,
  timeoutMs = TELEGRAM_SEND_TIMEOUT_MS,
): Promise<{ ok: boolean; reason?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(`${TELEGRAM_API_BASE}/bot${botToken}/setChatMenuButton`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        menu_button: { type: 'commands' },
      }),
    });
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    const parsed = (body ?? {}) as { ok?: unknown; description?: unknown };
    if (response.ok && parsed.ok === true) {
      return { ok: true };
    }
    const reason = typeof parsed.description === 'string' ? parsed.description : `HTTP ${response.status}`;
    return { ok: false, reason: sanitizeReason(`setChatMenuButton failed: ${reason}`) };
  } catch (err) {
    const reason = err instanceof Error ? err.name : String(err);
    return { ok: false, reason: sanitizeReason(`setChatMenuButton transport failure: ${reason}`) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Registers native bot commands in Telegram via setMyCommands, and configures the Menu button.
 */
export async function setTelegramCommands(
  botToken: string,
  commands: TelegramBotCommand[] = OTIS_TELEGRAM_COMMANDS,
  fetchFn: TelegramSendFetch = fetch,
  timeoutMs = TELEGRAM_SEND_TIMEOUT_MS,
): Promise<{ ok: boolean; reason?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(`${TELEGRAM_API_BASE}/bot${botToken}/setMyCommands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({ commands }),
    });
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    const parsed = (body ?? {}) as { ok?: unknown; description?: unknown };
    if (response.ok && parsed.ok === true) {
      // Best-effort also configure the Menu button pill to open commands
      await setTelegramMenuButton(botToken, fetchFn, timeoutMs).catch(() => null);
      return { ok: true };
    }
    const reason = typeof parsed.description === 'string' ? parsed.description : `HTTP ${response.status}`;
    return { ok: false, reason: sanitizeReason(`setMyCommands failed: ${reason}`) };
  } catch (err) {
    const reason = err instanceof Error ? err.name : String(err);
    return { ok: false, reason: sanitizeReason(`setMyCommands transport failure: ${reason}`) };
  } finally {
    clearTimeout(timer);
  }
}

/** Telegram message-length ceiling, applied defensively to draft previews. */
export const TELEGRAM_DRAFT_TEXT_LIMIT = 4096;

/**
 * Derives a stable int32 draft ID from a run ID so every preview update for
 * one run revises the same private-chat draft. FNV-1a, forced positive.
 */
export function draftIdForRun(runId: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < runId.length; i++) {
    hash ^= runId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 1) % 0x7fffffff || 1;
}

/**
 * Best-effort private-chat draft preview via sendMessageDraft. Never throws
 * and never affects durable delivery: a failed draft is simply absent, which
 * is today's behavior. The bounded draft uses native entities, never parse_mode.
 */
export async function sendTelegramMessageDraft(
  botToken: string,
  telegramChatId: string | number,
  draftId: number,
  text: string,
  fetchFn: TelegramSendFetch = fetch,
  timeoutMs = 5000,
  signal?: AbortSignal,
): Promise<boolean> {
  // Telegram interprets empty text as a new Thinking placeholder, not clear.
  if (!text.trim() || signal?.aborted) return false;
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, timeoutMs);
  try {
    // Bound incoming preview work before parsing (don't split the entire
    // streamed answer repeatedly). Never cut a surrogate pair.
    const boundary = text.charCodeAt(TELEGRAM_DRAFT_TEXT_LIMIT - 1);
    const end = text.length > TELEGRAM_DRAFT_TEXT_LIMIT && boundary >= 0xd800 && boundary <= 0xdbff
      ? TELEGRAM_DRAFT_TEXT_LIMIT - 1 : TELEGRAM_DRAFT_TEXT_LIMIT;
    const bounded = text.slice(0,end);
    const part = splitTelegramMarkdown(bounded, TELEGRAM_DRAFT_TEXT_LIMIT)[0]!;
    if (!part.text.trim()) return false;
    const response = await fetchFn(`${TELEGRAM_API_BASE}/bot${botToken}/sendMessageDraft`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        chat_id: telegramChatId,
        draft_id: draftId,
        text: part.text,
        ...(part.entities.length ? { entities: part.entities } : {}),
      }),
    });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

export interface TelegramDraftPreview {
  /** Feeds full round text; internally coalesced to at most one send per window. */
  update: (roundIndex: number, roundText: string) => void;
  /** Optional humanized live status while tools run before any answer text arrives. */
  updateStatus: (label: string) => void;
  /** Stop publishing; do not create a new empty Thinking placeholder. */
  stop: () => Promise<void>;
}

function isPrivateTelegramChatId(telegramChatId: string): boolean {
  const numeric = Number(telegramChatId);
  return Number.isSafeInteger(numeric) && numeric > 0;
}

/**
 * Turn-scoped coalesced draft preview for one Telegram run. Collects
 * per-round full texts (cumulative across rounds like the client preview),
 * sends at most one draft per window and only when the joined text changed.
 * All network use is best-effort; stop() never throws. Private chats only:
 * group/supergroup chat IDs are negative and never receive drafts.
 */
export function createTelegramDraftPreview(params: {
  botToken: string;
  telegramChatId: string;
  runId: string;
  fetchFn?: TelegramSendFetch;
  now?: () => number;
  windowMs?: number;
}): TelegramDraftPreview | null {
  if (!isPrivateTelegramChatId(params.telegramChatId)) return null;
  const fetchFn = params.fetchFn ?? fetch;
  const now = params.now ?? (() => Date.now());
  const windowMs = params.windowMs ?? 700;
  const draftId = draftIdForRun(params.runId);
  const rounds = new Map<number, string>();
  let lastSentAt = 0;
  let lastSentText: string | null = null;
  let showingStatus = false;
  let stopped = false;
  let inFlight: AbortController | null = null;
  let trailingTimer: ReturnType<typeof setTimeout> | null = null;

  const joined = (): string =>
    [...rounds.keys()].sort((left, right) => left - right).map((round) => rounds.get(round) ?? '').join('');

  const clearTrailing = (): void => {
    if (trailingTimer !== null) {
      clearTimeout(trailingTimer);
      trailingTimer = null;
    }
  };

  const dispatchDraft = (text: string, isStatus: boolean): void => {
    clearTrailing();
    lastSentAt = now();
    lastSentText = text;
    showingStatus = isStatus;
    inFlight?.abort();
    inFlight = new AbortController();
    void sendTelegramMessageDraft(params.botToken, params.telegramChatId, draftId, text, fetchFn, 5000, inFlight.signal);
  };

  const scheduleTrailingText = (delayMs: number): void => {
    if (trailingTimer !== null || stopped) return;
    trailingTimer = setTimeout(() => {
      trailingTimer = null;
      if (stopped) return;
      const full = joined();
      if (!full.trim() || full === lastSentText) return;
      dispatchDraft(full, false);
    }, Math.max(10, delayMs));
  };

  return {
    update: (roundIndex, roundText) => {
      if (stopped) return;
      rounds.set(roundIndex, roundText);
      const full = joined();
      if (!full.trim() || full === lastSentText) return;
      const elapsed = now() - lastSentAt;
      // Bypass cooldown when transitioning from a tool status label to real answer text.
      if (showingStatus || elapsed >= windowMs) {
        dispatchDraft(full, false);
      } else {
        scheduleTrailingText(windowMs - elapsed);
      }
    },
    updateStatus: (label) => {
      if (stopped) return;
      if (joined().trim()) return;
      const clean = label.trim().slice(0, 120);
      if (!clean || clean === lastSentText) return;
      if (now() - lastSentAt < windowMs) return;
      dispatchDraft(clean, true);
    },
    stop: async () => {
      stopped = true;
      clearTrailing();
      rounds.clear();
      // Telegram expires drafts itself and the committed final is sent by
      // the durable outbox. Empty text would instead start a fresh Thinking
      // placeholder, including on each slice exit.
      inFlight?.abort();
      inFlight = null;
    },
  };
}

/**
 * Reasons are persisted and may surface in logs/diagnostics: strip anything
 * shaped like a bot token so a token can never leak through an error string.
 */
function sanitizeReason(reason: string): string {
  return reason.replace(/bot\d+:[\w-]+/g, 'bot[redacted]');
}

export interface TelegramDeliverySummary {
  attempted: number;
  delivered: number;
  held: number;
  /**
   * Bounded delay until the next eligible delivery could succeed (multipart
   * continuation, retry deadline, per-chat pacing or batch-limit remainder),
   * or null when only unknown/failed/blocked/attempt-exhausted rows remain.
   * Production entrypoints publish one delayed queue hint with this delay;
   * blocked parts never qualify.
   */
  continuation_delay_seconds: number | null;
}

/**
 * Earliest safe wake for still-eligible Telegram work in scope, as a bounded
 * delay in seconds. Null when nothing can ever become eligible (blocked by
 * an unknown/failed predecessor, attempts exhausted, or no rows at all).
 */
export async function nextTelegramDeliveryWake(
  db: D1Database,
  options: { workspaceId?: string; nowIso?: string } = {},
): Promise<number | null> {
  const now = options.nowIso ?? new Date().toISOString();
  const scopeClause = options.workspaceId ? 'AND o.workspace_id = ?' : '';
  const scopeBinds = options.workspaceId ? [options.workspaceId] : [];
  const rows = (
    await db
      .prepare(
        `SELECT o.id, o.next_retry_at,
                (SELECT r.last_attempt_at FROM outbox r
                 WHERE r.destination = 'telegram'
                   AND json_extract(r.payload_json, '$.telegram_chat_id')
                     = json_extract(o.payload_json, '$.telegram_chat_id')
                   AND r.last_attempt_at IS NOT NULL
                 ORDER BY r.last_attempt_at DESC LIMIT 1) AS last_chat_attempt
         FROM outbox o
         WHERE o.destination = 'telegram' AND o.status = 'pending'
           AND o.attempt_count < o.max_attempts
           AND (
             json_extract(o.payload_json, '$.previous_part_id') IS NULL
             OR EXISTS (
               SELECT 1 FROM outbox prev
               WHERE prev.id = json_extract(o.payload_json, '$.previous_part_id')
                 AND prev.status = 'delivered'
             )
           ) ${scopeClause}
         ORDER BY o.created_at ASC LIMIT 50`,
      )
      .bind(...scopeBinds)
      .all<{ id: string; next_retry_at: string | null; last_chat_attempt: string | null }>()
  ).results ?? [];
  if (rows.length === 0) return null;

  const nowMs = Date.parse(now);
  let earliestMs: number | null = null;
  for (const row of rows) {
    let candidateMs = nowMs;
    if (row.next_retry_at) {
      const retryMs = Date.parse(row.next_retry_at);
      if (Number.isFinite(retryMs) && retryMs > candidateMs) candidateMs = retryMs;
    }
    if (row.last_chat_attempt) {
      const lastMs = Date.parse(row.last_chat_attempt);
      if (Number.isFinite(lastMs)) candidateMs = Math.max(candidateMs, lastMs + TELEGRAM_SEND_PACING_MS);
    }
    // Eligible right now means the batch limit (or a race) held it back:
    // continue shortly rather than waiting for the cron backstop.
    if (candidateMs <= nowMs) candidateMs = nowMs + 1_000;
    earliestMs = earliestMs === null ? candidateMs : Math.min(earliestMs, candidateMs);
  }
  if (earliestMs === null) return null;
  return Math.min(300, Math.max(1, Math.ceil((earliestMs - nowMs) / 1000)));
}

/**
 * Delivers due Telegram rows for one workspace (or all when omitted),
 * bounded to TELEGRAM_DELIVERY_BATCH items per invocation with one-second
 * pacing between sends. Stale sending rows with no recorded result become
 * outcome_unknown first; a late original sender cannot overwrite that
 * transition (claim-scoped updates everywhere).
 */
export async function deliverTelegramOutbox(
  db: D1Database,
  env: { TELEGRAM_BOT_TOKEN?: string; TELEGRAM_BOT_INSTALLATION_ID?: string },
  options: {
    workspaceId?: string;
    limit?: number;
    fetchFn?: TelegramSendFetch;
    /** Fixed instant (tests) or omit for the live clock. */
    clock?: () => string;
  } = {},
): Promise<TelegramDeliverySummary> {
  // Fresh clock per operation: claims, retry deadlines and result
  // timestamps always reflect the actual moment, never invocation start.
  const clock = options.clock ?? (() => new Date().toISOString());
  const limit = Math.min(options.limit ?? TELEGRAM_DELIVERY_BATCH, TELEGRAM_DELIVERY_BATCH);
  const summary: TelegramDeliverySummary = { attempted: 0, delivered: 0, held: 0, continuation_delay_seconds: null };
  const scopeClause = options.workspaceId ? 'AND workspace_id = ?' : '';
  const scopeBinds = options.workspaceId ? [options.workspaceId] : [];

  // O(1) indexed early-exit for scoped workspace calls (e.g. web turns that
  // never enqueue Telegram deliveries): avoids stale UPDATE + correlated
  // subqueries + wake scan when nothing is pending or sending.
  if (options.workspaceId) {
    const anyRow = await db
      .prepare(
        `SELECT 1 AS has_row FROM outbox
         WHERE destination = 'telegram' AND status IN ('pending', 'sending') AND workspace_id = ?
         LIMIT 1`,
      )
      .bind(options.workspaceId)
      .first();
    if (!anyRow) return summary;
  }

  // Stale sending rows with no recorded result: outcome_unknown, never resend.
  const staleCutoff = new Date(new Date(clock()).getTime() - TELEGRAM_STALE_SENDING_SECONDS * 1000).toISOString();
  await db
    .prepare(
      `UPDATE outbox SET status = 'outcome_unknown', last_error = ?, updated_at = ?
       WHERE destination = 'telegram' AND status = 'sending' AND last_attempt_at <= ? ${scopeClause}`,
    )
    .bind('send result never recorded', clock(), staleCutoff, ...scopeBinds)
    .run();

  // Due selection excludes stuck shapes BEFORE the limit so held rows cannot
  // starve ready ones: chats with an in-flight send or a send that finished
  // inside the pacing second (per-chat one-per-second across consumers
  // without a lock service), later parts whose predecessor is not delivered,
  // and rows past their attempt bound.
  const pacingCutoff = new Date(new Date(clock()).getTime() - TELEGRAM_SEND_PACING_MS).toISOString();
  const due = (
    await db
      .prepare(
        `SELECT o.id, o.workspace_id, o.payload_json, o.attempt_count, o.max_attempts FROM outbox o
         WHERE o.destination = 'telegram' AND o.status = 'pending'
           AND (o.next_retry_at IS NULL OR o.next_retry_at <= ?) ${scopeClause}
           AND o.attempt_count < o.max_attempts
           AND NOT EXISTS (
             SELECT 1 FROM outbox busy
             WHERE busy.destination = 'telegram' AND busy.status = 'sending'
               AND json_extract(busy.payload_json, '$.telegram_chat_id')
                 = json_extract(o.payload_json, '$.telegram_chat_id')
           )
           AND NOT EXISTS (
             SELECT 1 FROM outbox recent
             WHERE recent.destination = 'telegram'
               AND recent.last_attempt_at IS NOT NULL
               AND recent.last_attempt_at > ?
               AND json_extract(recent.payload_json, '$.telegram_chat_id')
                 = json_extract(o.payload_json, '$.telegram_chat_id')
           )
           AND (
             json_extract(o.payload_json, '$.previous_part_id') IS NULL
             OR EXISTS (
               SELECT 1 FROM outbox prev
               WHERE prev.id = json_extract(o.payload_json, '$.previous_part_id')
                 AND prev.status = 'delivered'
             )
           )
         ORDER BY o.created_at ASC, o.id ASC LIMIT ?`,
      )
      .bind(clock(), ...scopeBinds, pacingCutoff, limit)
      .all<Record<string, unknown>>()
  ).results ?? [];

  let sendsDone = 0;
  for (const row of due) {
    const id = String(row['id']);
    let payload: TelegramDeliveryPayload;
    try {
      payload = JSON.parse(String(row['payload_json'] ?? '')) as TelegramDeliveryPayload;
      if (!payload || payload.payload_version !== TELEGRAM_DELIVERY_PAYLOAD_VERSION || !payload.text) throw new Error('bad payload');
    } catch {
      await db
        .prepare(`UPDATE outbox SET status = 'failed_known', last_error = ?, updated_at = ? WHERE id = ?`)
        .bind('invalid persisted delivery payload', clock(), id)
        .run();
      continue;
    }
    summary.attempted += 1;
    const claimId = `dlv_${crypto.randomUUID()}`;
    // The claim rechecks retry eligibility, the attempt bound AND the
    // per-chat exclusivity/pacing at claim time: two overlapping consumers
    // cannot both claim rows for the same private chat even though both saw
    // them eligible in their pre-claim SELECT.
    const claimedAt = clock();
    const claimPacingCutoff = new Date(new Date(claimedAt).getTime() - TELEGRAM_SEND_PACING_MS).toISOString();
    const claimedBatch = await db.batch([
      db
        .prepare(
          `UPDATE outbox SET status = 'sending', claimed_by = ?, last_attempt_at = ?, attempt_count = attempt_count + 1, updated_at = ?
           WHERE id = ? AND status = 'pending'
             AND (next_retry_at IS NULL OR next_retry_at <= ?)
             AND attempt_count < max_attempts
             AND NOT EXISTS (
               SELECT 1 FROM outbox busy
               WHERE busy.destination = 'telegram' AND busy.status = 'sending'
                 AND busy.id <> outbox.id
                 AND json_extract(busy.payload_json, '$.telegram_chat_id')
                   = json_extract(outbox.payload_json, '$.telegram_chat_id')
             )
             AND NOT EXISTS (
               SELECT 1 FROM outbox recent
               WHERE recent.destination = 'telegram'
                 AND recent.id <> outbox.id
                 AND recent.last_attempt_at IS NOT NULL
                 AND recent.last_attempt_at > ?
                 AND json_extract(recent.payload_json, '$.telegram_chat_id')
                   = json_extract(outbox.payload_json, '$.telegram_chat_id')
             )
           RETURNING attempt_count`,
        )
        .bind(claimId, claimedAt, claimedAt, id, claimedAt, claimPacingCutoff),
    ]);
    const claimedRow = ((claimedBatch[0]?.results ?? [])[0] as { attempt_count?: number } | undefined) ?? null;
    if (!claimedRow && (claimedBatch[0]?.meta?.changes ?? 0) !== 1) continue;
    const attempts = Number(claimedRow?.attempt_count ?? 1);
    const maxAttempts = Number(row['max_attempts'] ?? 3);

    // Re-resolve identity, membership, chat and destination right before
    // exposing business content. Never retarget from current selections.
    // Context-free administrative replies (empty workspace/user: generic
    // guidance with no business data) skip these checks — there is no
    // binding that could have gone stale, and the destination below is
    // still revalidated against the original source.
    if (payload.workspace_id && payload.user_id) {
      const checkStmts: D1PreparedStatement[] = [
        db
          .prepare(`SELECT 1 AS ok FROM workspace_users WHERE workspace_id = ? AND user_id = ?`)
          .bind(payload.workspace_id, payload.user_id),
        payload.chat_id
          ? db
              .prepare(`SELECT 1 AS ok FROM chats WHERE id = ? AND workspace_id = ? AND author_user_id = ?`)
              .bind(payload.chat_id, payload.workspace_id, payload.user_id)
          : db.prepare(`SELECT 1 AS ok`),
      ];
      const checkResults = await db.batch(checkStmts);
      const member = (checkResults[0]?.results ?? [])[0] ?? null;
      const chatOk = (checkResults[1]?.results ?? [])[0] ?? null;
      if (!member || (payload.chat_id && !chatOk)) {
        await db
          .prepare(`UPDATE outbox SET status = 'cancelled', last_error = ?, updated_at = ? WHERE id = ? AND status = 'sending' AND claimed_by = ?`)
          .bind('identity, membership, or chat no longer valid', clock(), id, claimId)
          .run();
        continue;
      }
    }
    // Destination revalidation against the original source (not the mutable
    // payload): a removed or replaced binding cancels instead of leaking.
    // Context-free administrative replies carry no workspace/user binding;
    // their destination is verified against the source update itself.
    let sendChatId = payload.telegram_chat_id;
    if (payload.kind === 'brief') {
      // Scheduled briefs carry no inbound source message: revalidate the
      // canonical brief row, membership, live binding and chosen channel.
      const installationId = env.TELEGRAM_BOT_INSTALLATION_ID ?? 'otis_bot';
      const resolved = await resolveBriefDeliveryTarget(db, payload, installationId);
      if ('error' in resolved) {
        await db
          .prepare(`UPDATE outbox SET status = 'cancelled', last_error = ?, updated_at = ? WHERE id = ? AND status = 'sending' AND claimed_by = ?`)
          .bind(`Brief delivery no longer valid: ${resolved.error}`, clock(), id, claimId)
          .run();
        continue;
      }
      sendChatId = resolved.target.telegramChatId;
    } else if (payload.kind === 'reminder') {
      // One-off reminders revalidate the canonical reminder row the same
      // way: a cancelled reminder, removed member or changed binding
      // cancels the send instead of leaking it.
      const installationId = env.TELEGRAM_BOT_INSTALLATION_ID ?? 'otis_bot';
      const resolved = await resolveReminderDeliveryTarget(db, payload, installationId);
      if ('error' in resolved) {
        await db
          .prepare(`UPDATE outbox SET status = 'cancelled', last_error = ?, updated_at = ? WHERE id = ? AND status = 'sending' AND claimed_by = ?`)
          .bind(`Reminder delivery no longer valid: ${resolved.error}`, clock(), id, claimId)
          .run();
        continue;
      }
      sendChatId = resolved.target.telegramChatId;
    } else if (payload.workspace_id && payload.user_id) {
      const target = await resolveTelegramTarget(db, payload.source_message_id);
      if (
        !target ||
        target.telegramUserId !== payload.telegram_user_id ||
        target.telegramChatId !== payload.telegram_chat_id ||
        target.botInstallationId !== payload.bot_installation_id
      ) {
        await db
          .prepare(`UPDATE outbox SET status = 'cancelled', last_error = ?, updated_at = ? WHERE id = ? AND status = 'sending' AND claimed_by = ?`)
          .bind('Telegram binding changed since this delivery was queued', clock(), id, claimId)
          .run();
        continue;
      }
      sendChatId = target.telegramChatId;
    } else {
      const source = await db
        .prepare(`SELECT raw_payload FROM messages_in WHERE id = ?`)
        .bind(payload.source_message_id)
        .first<{ raw_payload: string | null }>();
      const parsedSource = parseTelegramRawPayload(source?.raw_payload);
      const sourceMessage = parsedSource.update?.['message'] as { chat?: { id?: unknown } } | undefined;
      const sourceChatRaw = sourceMessage?.chat?.id;
      const sourceChatId = typeof sourceChatRaw === 'number' && Number.isSafeInteger(sourceChatRaw)
        ? String(sourceChatRaw)
        : '';
      if (!sourceChatId || sourceChatId !== payload.telegram_chat_id) {
        await db
          .prepare(`UPDATE outbox SET status = 'cancelled', last_error = ?, updated_at = ? WHERE id = ? AND status = 'sending' AND claimed_by = ?`)
          .bind('Telegram destination no longer matches its source update', clock(), id, claimId)
          .run();
        continue;
      }
    }

    const botToken = env.TELEGRAM_BOT_TOKEN;
    if (!botToken) {
      await db
        .prepare(`UPDATE outbox SET status = 'failed_known', last_error = ?, updated_at = ? WHERE id = ? AND status = 'sending' AND claimed_by = ?`)
        .bind('Telegram bot token not configured', clock(), id, claimId)
        .run();
      continue;
    }

    // One private-chat send per second between consecutive HTTP attempts.
    if (sendsDone > 0) await new Promise((resolve) => setTimeout(resolve, TELEGRAM_SEND_PACING_MS));
    const sent = await sendTelegramText(
      botToken,
      sendChatId,
      payload.text,
      payload.reply_markup ?? replyMarkupForPart(payload.kind === 'question', payload.part_index === payload.part_count - 1),
      options.fetchFn,
      TELEGRAM_SEND_TIMEOUT_MS,
      payload.entities,
    );
    // Result timestamps come from AFTER the send returned: a slow request
    // must never backdate its own retry deadline or recorded outcome.
    const resultAt = clock();
    sendsDone += 1;
    if (sent.ok) {
      const recorded = await db
        .prepare(
          `UPDATE outbox SET status = 'delivered', last_attempt_at = ?, updated_at = ?, payload_json = ? WHERE id = ?
           AND status = 'sending' AND claimed_by = ?`,
        )
        .bind(
          resultAt,
          resultAt,
          JSON.stringify({ ...payload, telegram_message_id: sent.messageId ?? null }),
          id,
          claimId,
        )
        .run();
      if ((recorded.meta.changes ?? 0) === 1) {
        summary.delivered += 1;
      }
      // changes === 0 means recovery already transitioned this row (e.g. to
      // outcome_unknown): the send happened but is honestly left unrecorded
      // rather than resurrecting a settled row.
      continue;
    }
    if (sent.formatRejected && payload.entities?.length && attempts < maxAttempts) {
      // A verified explicit entity rejection, unlike a timeout, can safely
      // retry using the same rendered text without entities.
      // Keep flood pacing and the existing durable claim/attempt budget.
      const retryAt = new Date(new Date(resultAt).getTime() + TELEGRAM_SEND_PACING_MS).toISOString();
      const fallback = { ...payload, text: payload.fallback_text ?? payload.text, entities: undefined, fallback_text: undefined };
      await db.prepare(`UPDATE outbox SET status = 'pending', payload_json = ?, last_error = ?, next_retry_at = ?, updated_at = ? WHERE id = ? AND status = 'sending' AND claimed_by = ?`)
        .bind(JSON.stringify(fallback), sent.reason ?? 'Formatting rejected', retryAt, resultAt, id, claimId).run();
      continue;
    }
    if (sent.terminal || sent.formatRejected) {
      await db
        .prepare(`UPDATE outbox SET status = 'failed_known', last_error = ?, updated_at = ? WHERE id = ? AND status = 'sending' AND claimed_by = ?`)
        .bind(sent.reason ?? 'rejected', clock(), id, claimId)
        .run();
      continue;
    }
    if (sent.retryable) {
      if (attempts >= maxAttempts) {
        await db
          .prepare(`UPDATE outbox SET status = 'failed_known', last_error = ?, updated_at = ? WHERE id = ? AND status = 'sending' AND claimed_by = ?`)
          .bind(sent.reason ?? 'retry budget exhausted', clock(), id, claimId)
          .run();
        continue;
      }
      // Retry deadline from the actual response time, not invocation start.
      const retryAt = new Date(new Date(resultAt).getTime() + (sent.retryAfterSeconds ?? 1) * 1000).toISOString();
      await db
        .prepare(`UPDATE outbox SET status = 'pending', last_error = ?, next_retry_at = ?, updated_at = ? WHERE id = ? AND status = 'sending' AND claimed_by = ?`)
        .bind(sent.reason ?? 'retrying', retryAt, clock(), id, claimId)
        .run();
      continue;
    }
    await db
      .prepare(`UPDATE outbox SET status = 'outcome_unknown', last_error = ?, updated_at = ? WHERE id = ? AND status = 'sending' AND claimed_by = ?`)
      .bind(sent.reason ?? 'unknown outcome', clock(), id, claimId)
      .run();
  }
  summary.continuation_delay_seconds = await nextTelegramDeliveryWake(db, {
    ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
    nowIso: clock(),
  }).catch(() => null);
  return summary;
}

/**
 * Bounded scan for workspaces with due Telegram deliveries: pending rows
 * past their retry time AND stale sending rows a terminal run left behind
 * (a run that already finished will never invoke stale cleanup itself, so
 * cron must discover them). Agent dispatch rows are discovered separately.
 */
export async function scanTelegramDue(db: D1Database, limit = 25): Promise<string[]> {
  const now = new Date().toISOString();
  const staleCutoff = new Date(new Date(now).getTime() - TELEGRAM_STALE_SENDING_SECONDS * 1000).toISOString();
  const rows = (
    await db
      .prepare(
        `SELECT DISTINCT workspace_id FROM outbox
         WHERE destination = 'telegram'
           AND (
             (status = 'pending' AND (next_retry_at IS NULL OR next_retry_at <= ?))
             OR (status = 'sending' AND last_attempt_at <= ?)
           )
         ORDER BY workspace_id ASC LIMIT ?`,
      )
      .bind(now, staleCutoff, limit)
      .all<{ workspace_id: string }>()
  ).results ?? [];
  return rows.map((row) => String(row['workspace_id']));
}
