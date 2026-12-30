/**
 * Telegram callback query handling (R15 interactive buttons).
 *
 * Dispatches inline button taps:
 * - cb:undo -> executes /undo
 * - cb:model:list -> shows interactive model picker
 * - cb:model:<key> -> sets active chat model (edits picker in place when possible)
 * - cb:thinking:<level> -> sets active chat thinking effort (edits in place when possible)
 * - cb:workspace:<wsId> -> switches active Telegram workspace after membership check
 * - cb:cl:<clarId>:<idx> -> compact 64-byte-safe clarification option button
 * - cb:clarify:<id>:<value> -> legacy clarification option button
 * - cb:retry:<runId> -> author-scoped retry returning run_id for immediate wake
 * - cb:task:done:<taskId> / cb:task:snooze:<taskId> -> ledger update_task
 * - cb:textonly:<clarId>:<yes|no> -> resolves unsupported_media_with_text confirmation
 * - cb:draft:sent:<draftId> -> marks outward draft as confirmed sent
 * - cb:export:xlsx / cb:export:json -> delivers export document directly
 *
 * Acknowledges queries immediately via answerCallbackQuery to dismiss client spinners.
 * Enforces authenticated link and workspace membership checks before performing mutations.
 */

import {
  listAvailableModels,
  PRODUCTION_REGISTRY,
} from '@otis/agent';
import { DEFAULT_CHAT_MODEL } from '@otis/contracts';
import type { TelegramReplyMarkup } from '@otis/channels';
import {
  executeLedgerCommand,
  getWorkspaceRevision,
  DEFAULT_COMMAND_HANDLERS,
} from '@otis/ledger';
import { resumeRun, retryRun } from '../actor/dispatch.js';
import { dirtyRetrievalSourceStatement } from '../retrieval/index.js';
import { createChat, resolveThinkingSnapshot } from './repository.js';
import {
  answerCallbackQuery,
  buildTelegramDeliveryInserts,
  editTelegramMessageReplyMarkup,
  editTelegramMessageText,
  sendTelegramDocument,
  type TelegramSendFetch,
} from './telegramDelivery.js';
import {
  collectWorkspaceExportSections,
  workspaceExportToSheets,
} from '../routes/exports.js';
import { executeTelegramCommand } from './telegramCommands.js';
import { workspaceCredentialStatuses, type PlatformKeys } from '../providers/service.js';

export interface TelegramCallbackInput {
  db: D1Database;
  botInstallationId: string;
  telegramUserId: string;
  telegramChatId: string;
  telegramMessageId?: string;
  callbackQueryId: string;
  callbackData?: string;
  externalId: string;
  fingerprint: string;
  persistedPayload: string;
  now: string;
  options?: {
    botUsername?: string;
    botToken?: string;
    adminTransport?: TelegramSendFetch;
    platformKeys?: PlatformKeys;
  };
}

export interface TelegramCallbackOutcome {
  status: 'accepted' | 'unrouted' | 'unsupported' | 'ignored';
  reason?: string;
  message_in_id?: string;
  run_id?: string;
  workspace_id?: string;
  user_id?: string;
}

async function readMembershipRevision(db: D1Database, workspaceId: string): Promise<number> {
  const row = await db
    .prepare(`SELECT membership_revision FROM workspaces WHERE id = ?`)
    .bind(workspaceId)
    .first<{ membership_revision: number }>();
  return Number(row?.membership_revision ?? 0);
}

async function buildModelPicker(
  db: D1Database,
  workspaceId: string,
  chatId: string,
  platformKeys?: PlatformKeys,
): Promise<{ text: string; markup?: TelegramReplyMarkup }> {
  const [statuses, settings, chatRow] = await Promise.all([
    workspaceCredentialStatuses(db, workspaceId, platformKeys),
    db.prepare(`SELECT default_model FROM workspace_settings WHERE workspace_id = ?`).bind(workspaceId).first<{ default_model: string | null }>(),
    db.prepare(`SELECT model_override FROM chats WHERE id = ? AND workspace_id = ?`).bind(chatId, workspaceId).first<{ model_override: string | null }>(),
  ]);
  const usable = listAvailableModels(PRODUCTION_REGISTRY, statuses);
  const defaultKey = settings?.default_model ?? DEFAULT_CHAT_MODEL;
  const currentKey = chatRow?.model_override ?? defaultKey;
  if (usable.length === 0) {
    return { text: 'No usable models are configured for this workspace yet.' };
  }
  const rows: Array<Array<{ text: string; callback_data: string }>> = [];
  for (let i = 0; i < usable.length; i += 2) {
    rows.push(
      usable.slice(i, i + 2).map((entry) => ({
        text: `${entry.commandKey === currentKey ? '✓ ' : ''}${entry.displayName}`.slice(0, 32),
        callback_data: `cb:model:${entry.commandKey}`,
      })),
    );
  }
  if (chatRow?.model_override) {
    rows.push([{ text: 'Workspace default', callback_data: 'cb:model:default' }]);
  }
  const currentLabel = PRODUCTION_REGISTRY.entries.find((e) => e.commandKey === currentKey)?.displayName ?? currentKey;
  return {
    text: `Current model: ${currentLabel}. Tap to switch:`,
    markup: { inline_keyboard: rows },
  };
}

async function acceptClarificationAnswer(params: {
  input: TelegramCallbackInput;
  workspaceId: string;
  userId: string;
  chatId: string;
  clarificationId: string;
  answerValue: string;
}): Promise<TelegramCallbackOutcome> {
  const { input, workspaceId, userId, chatId, clarificationId, answerValue } = params;
  const { db, options, callbackQueryId } = input;
  const botToken = options?.botToken;
  const adminTransport = options?.adminTransport;

  const clar = await db
    .prepare(
      `SELECT id, chat_id, run_id, requester_user_id, status FROM pending_clarifications
       WHERE id = ? AND workspace_id = ?`,
    )
    .bind(clarificationId, workspaceId)
    .first<{ id: string; chat_id: string | null; run_id: string | null; requester_user_id: string | null; status: string }>();

  if (!clar || clar.status !== 'pending' || !clar.run_id) {
    if (botToken) {
      await answerCallbackQuery(botToken, callbackQueryId, 'This question was already answered or expired.', true, adminTransport).catch(() => null);
    }
    return { status: 'ignored', reason: 'Clarification no longer pending' };
  }
  if (clar.requester_user_id && clar.requester_user_id !== userId) {
    if (botToken) {
      await answerCallbackQuery(botToken, callbackQueryId, 'Only the person who asked can answer this.', true, adminTransport).catch(() => null);
    }
    return { status: 'ignored', reason: 'Clarification belongs to another member' };
  }

  const runRow = await db
    .prepare(`SELECT status FROM agent_runs WHERE id = ? AND workspace_id = ?`)
    .bind(clar.run_id, workspaceId)
    .first<{ status: string }>();

  if (!runRow || runRow.status !== 'waiting_for_input') {
    if (botToken) {
      await answerCallbackQuery(botToken, callbackQueryId, 'This question is no longer awaiting input.', true, adminTransport).catch(() => null);
    }
    return { status: 'ignored', reason: 'Run not waiting for input' };
  }

  const minId = `min_${crypto.randomUUID()}`;
  const clarifyChatMsgId = `msg_${crypto.randomUUID()}`;
  const envelope = JSON.stringify({
    update: JSON.parse(input.persistedPayload),
    telegram: { result: 'accepted', callback_query_id: callbackQueryId, clarification_id: clarificationId, text: answerValue },
  });

  try {
    await db.batch([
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
           ON CONFLICT(id) DO UPDATE SET guard_ok = excluded.guard_ok`,
        )
        .bind(`guard_tg_accept_${workspaceId}`, chatId, workspaceId, userId),
      db
        .prepare(
          `INSERT INTO messages_in (id, workspace_id, user_id, channel, external_id, payload_fingerprint, raw_payload, status, acceptance_sequence, chat_id, created_at, updated_at)
           VALUES (?, ?, ?, 'telegram', ?, ?, ?, 'processed', NULL, ?, ?, ?)`,
        )
        .bind(
          minId, workspaceId, userId, input.externalId, input.fingerprint, envelope,
          chatId, input.now, input.now,
        ),
      db
        .prepare(
          `INSERT INTO chat_messages (id, workspace_id, chat_id, author_user_id, author_kind, channel, inbound_message_id, client_message_id, content_text, media_id, run_id, sequence, created_at, updated_at)
           SELECT ?, ?, ?, ?, 'member', 'telegram', ?, NULL, ?, NULL, ?, COALESCE(MAX(sequence), 0) + 1, ?, ? FROM chat_messages WHERE chat_id = ?`,
        )
        .bind(
          clarifyChatMsgId, workspaceId, chatId, userId, minId,
          answerValue, clar.run_id, input.now, input.now, chatId,
        ),
      ...(answerValue.trim().length > 0 && !answerValue.trim().startsWith('/')
        ? [
            dirtyRetrievalSourceStatement(db, {
              workspaceId,
              sourceKind: 'message',
              sourceId: clarifyChatMsgId,
              ownerUserId: userId,
              chatId,
              sourceUpdatedAt: input.now,
            }),
          ]
        : []),
      db
        .prepare(`UPDATE chats SET activity_cursor = activity_cursor + 1, last_activity_at = ?, updated_at = ? WHERE id = ?`)
        .bind(input.now, input.now, chatId),
      db
        .prepare(
          `INSERT INTO run_activity (id, workspace_id, chat_id, run_id, cursor, type, payload_json, created_at)
           SELECT ?, ?, ?, ?, activity_cursor, 'message_accepted', ?, ? FROM chats WHERE id = ?`,
        )
        .bind(
          `act_${crypto.randomUUID()}`, workspaceId, chatId, clar.run_id,
          JSON.stringify({ text: answerValue, channel: 'telegram', clarification_id: clarificationId }), input.now, chatId,
        ),
    ]);
  } catch {
    return { status: 'ignored', reason: 'Failed to record clarification acceptance' };
  }

  if (botToken) {
    await answerCallbackQuery(botToken, callbackQueryId, `Selected: ${answerValue}`.slice(0, 120), false, adminTransport).catch(() => null);
    if (input.telegramMessageId) {
      await editTelegramMessageReplyMarkup(botToken, input.telegramChatId, input.telegramMessageId, { inline_keyboard: [] }, adminTransport).catch(() => null);
    }
  }

  await resumeRun(db, {
    workspaceId,
    runId: clar.run_id,
    answer: { messageId: minId, clarificationId, authorUserId: userId, text: answerValue },
  }).catch(() => ({ resumed: false }));

  return {
    status: 'accepted',
    message_in_id: minId,
    run_id: clar.run_id,
    workspace_id: workspaceId,
    user_id: userId,
  };
}

export async function handleTelegramCallbackQuery(
  input: TelegramCallbackInput,
): Promise<TelegramCallbackOutcome> {
  const { db, options, callbackQueryId, callbackData = '' } = input;
  const botToken = options?.botToken;
  const adminTransport = options?.adminTransport;

  // 0. Deduplicate repeated callback deliveries on (channel, external_id)
  const existingCb = await db
    .prepare(`SELECT id, workspace_id, user_id FROM messages_in WHERE channel = 'telegram' AND external_id = ?`)
    .bind(input.externalId)
    .first<{ id: string; workspace_id: string | null; user_id: string | null }>();
  if (existingCb) {
    if (botToken) {
      await answerCallbackQuery(botToken, callbackQueryId, 'Already handled.', false, adminTransport).catch(() => null);
    }
    return {
      status: 'accepted',
      message_in_id: existingCb.id,
      ...(existingCb.workspace_id ? { workspace_id: existingCb.workspace_id } : {}),
      ...(existingCb.user_id ? { user_id: existingCb.user_id } : {}),
    };
  }

  // 1. Resolve linked Otis user identity
  const linkRow = await db
    .prepare(
      `SELECT telegram_user_id, user_id, selected_workspace_id, active_chat_id
       FROM telegram_users WHERE telegram_user_id = ?`,
    )
    .bind(input.telegramUserId)
    .first<Record<string, unknown>>();

  if (!linkRow) {
    if (botToken) {
      await answerCallbackQuery(
        botToken,
        callbackQueryId,
        'Please connect Telegram to Otis in settings first.',
        true,
        adminTransport,
      ).catch(() => null);
    }
    return {
      status: 'unrouted',
      reason: 'Unlinked Telegram account',
    };
  }

  const userId = String(linkRow['user_id']);

  // Allow cb:workspace:<wsId> even before a workspace is selected (multi-workspace onboarding).
  if (callbackData.startsWith('cb:workspace:')) {
    const targetWsId = callbackData.slice('cb:workspace:'.length).trim();
    const targetWs = targetWsId
      ? await db
          .prepare(
            `SELECT w.id, w.name FROM workspaces w
             JOIN workspace_users wu ON wu.workspace_id = w.id
             WHERE w.id = ? AND wu.user_id = ?`,
          )
          .bind(targetWsId, userId)
          .first<{ id: string; name: string }>()
      : null;
    if (!targetWs) {
      if (botToken) {
        await answerCallbackQuery(botToken, callbackQueryId, 'You are not a member of that workspace.', true, adminTransport).catch(() => null);
      }
      return { status: 'ignored', reason: 'Workspace unavailable or forbidden', user_id: userId };
    }
    const minId = `min_${crypto.randomUUID()}`;
    const replyText = `Switched to ${targetWs.name}. Past messages stay where they were.`;
    const deliveryStmts = await buildTelegramDeliveryInserts(db, {
      workspaceId: targetWs.id,
      userId,
      chatId: '',
      sourceMessageId: minId,
      runId: null,
      kind: 'command',
      key: minId,
      text: replyText,
      target: {
        botInstallationId: input.botInstallationId,
        telegramUserId: input.telegramUserId,
        telegramChatId: input.telegramChatId,
      },
    });
    await db.batch([
      db
        .prepare(`UPDATE telegram_users SET selected_workspace_id = ?, active_chat_id = NULL, updated_at = ? WHERE telegram_user_id = ?`)
        .bind(targetWs.id, input.now, input.telegramUserId),
      db
        .prepare(
          `INSERT INTO messages_in (id, workspace_id, user_id, channel, external_id, payload_fingerprint, raw_payload, status, acceptance_sequence, chat_id, created_at, updated_at)
           VALUES (?, ?, ?, 'telegram', ?, ?, ?, 'processed', NULL, NULL, ?, ?)`,
        )
        .bind(minId, targetWs.id, userId, input.externalId, input.fingerprint, input.persistedPayload, input.now, input.now),
      ...deliveryStmts,
    ]);
    if (botToken) {
      await answerCallbackQuery(botToken, callbackQueryId, `Switched to ${targetWs.name}`, false, adminTransport).catch(() => null);
      if (input.telegramMessageId && adminTransport) {
        await editTelegramMessageText(botToken, input.telegramChatId, input.telegramMessageId, replyText, { inline_keyboard: [] }, adminTransport).catch(() => null);
      }
    }
    return {
      status: 'accepted',
      message_in_id: minId,
      workspace_id: targetWs.id,
      user_id: userId,
      reason: replyText,
    };
  }

  let workspaceId = linkRow['selected_workspace_id']
    ? String(linkRow['selected_workspace_id'])
    : null;

  // 2. Validate active workspace membership
  if (workspaceId) {
    const isMember = await db
      .prepare(`SELECT 1 FROM workspace_users WHERE workspace_id = ? AND user_id = ?`)
      .bind(workspaceId, userId)
      .first();
    if (!isMember) {
      workspaceId = null;
    }
  }

  if (!workspaceId) {
    const memberships = (
      await db
        .prepare(`SELECT workspace_id FROM workspace_users WHERE user_id = ?`)
        .bind(userId)
        .all<{ workspace_id: string }>()
    ).results || [];

    if (memberships.length === 1) {
      workspaceId = memberships[0]!.workspace_id;
      await db
        .prepare(
          `UPDATE telegram_users SET selected_workspace_id = ?, active_chat_id = NULL, updated_at = ? WHERE telegram_user_id = ?`,
        )
        .bind(workspaceId, input.now, input.telegramUserId)
        .run();
    } else {
      if (botToken) {
        await answerCallbackQuery(
          botToken,
          callbackQueryId,
          'Please select a workspace first using /workspace',
          true,
          adminTransport,
        ).catch(() => null);
      }
      return {
        status: 'unrouted',
        reason: 'No active workspace selected',
        user_id: userId,
      };
    }
  }

  // 3. Ensure active conversation chat exists
  let chatId = linkRow['active_chat_id'] ? String(linkRow['active_chat_id']) : null;
  if (chatId) {
    const validChat = await db
      .prepare(`SELECT 1 FROM chats WHERE id = ? AND workspace_id = ? AND author_user_id = ?`)
      .bind(chatId, workspaceId, userId)
      .first();
    if (!validChat) {
      chatId = null;
    }
  }
  if (!chatId) {
    const chat = await createChat(db, {
      workspaceId,
      authorUserId: userId,
      title: 'Telegram',
    });
    chatId = chat.id;
    await db
      .prepare(
        `UPDATE telegram_users SET active_chat_id = ?, updated_at = ? WHERE telegram_user_id = ?`,
      )
      .bind(chatId, input.now, input.telegramUserId)
      .run();
  }

  // Action A: cb:undo
  if (callbackData === 'cb:undo') {
    if (botToken) {
      await answerCallbackQuery(botToken, callbackQueryId, 'Undoing...', false, adminTransport).catch(() => null);
    }
    const outcome = await executeTelegramCommand(db, {
      workspaceId,
      userId,
      telegramUserId: input.telegramUserId,
      telegramChatId: input.telegramChatId,
      botInstallationId: input.botInstallationId,
      chatId,
      sourceMessageId: `min_${crypto.randomUUID()}`,
      externalId: input.externalId,
      fingerprint: input.fingerprint,
      persistedPayload: input.persistedPayload,
      clientOperationId: `tg:${input.externalId}`,
      text: '/undo',
      botUsername: options?.botUsername,
      platformKeys: options?.platformKeys,
      nowIso: input.now,
      requestId: 'telegram-cb-undo',
    });
    return {
      status: 'accepted',
      workspace_id: workspaceId,
      user_id: userId,
      reason: outcome.reply,
    };
  }

  // Action B0: cb:model:list
  if (callbackData === 'cb:model:list') {
    const picker = await buildModelPicker(db, workspaceId, chatId, options?.platformKeys);
    if (botToken) {
      await answerCallbackQuery(botToken, callbackQueryId, 'Choose a model', false, adminTransport).catch(() => null);
      if (input.telegramMessageId && adminTransport) {
        await editTelegramMessageText(botToken, input.telegramChatId, input.telegramMessageId, picker.text, picker.markup, adminTransport).catch(() => null);
      }
    }
    const minId = `min_${crypto.randomUUID()}`;
    const deliveryStmts = !input.telegramMessageId || !adminTransport
      ? await buildTelegramDeliveryInserts(db, {
          workspaceId,
          userId,
          chatId,
          sourceMessageId: minId,
          runId: null,
          kind: 'command',
          key: minId,
          text: picker.text,
          replyMarkup: picker.markup ?? null,
          target: {
            botInstallationId: input.botInstallationId,
            telegramUserId: input.telegramUserId,
            telegramChatId: input.telegramChatId,
          },
        })
      : [];
    await db.batch([
      db
        .prepare(
          `INSERT INTO messages_in (id, workspace_id, user_id, channel, external_id, payload_fingerprint, raw_payload, status, acceptance_sequence, chat_id, created_at, updated_at)
           VALUES (?, ?, ?, 'telegram', ?, ?, ?, 'processed', NULL, ?, ?, ?)`,
        )
        .bind(minId, workspaceId, userId, input.externalId, input.fingerprint, input.persistedPayload, chatId, input.now, input.now),
      ...deliveryStmts,
    ]);
    return {
      status: 'accepted',
      message_in_id: minId,
      workspace_id: workspaceId,
      user_id: userId,
      reason: picker.text,
    };
  }

  // Action B: cb:model:<key>
  if (callbackData.startsWith('cb:model:')) {
    const modelKey = callbackData.slice('cb:model:'.length).trim();
    if (botToken) {
      await answerCallbackQuery(botToken, callbackQueryId, `Setting model to ${modelKey}...`, false, adminTransport).catch(() => null);
    }
    const outcome = await executeTelegramCommand(db, {
      workspaceId,
      userId,
      telegramUserId: input.telegramUserId,
      telegramChatId: input.telegramChatId,
      botInstallationId: input.botInstallationId,
      chatId,
      sourceMessageId: `min_${crypto.randomUUID()}`,
      externalId: input.externalId,
      fingerprint: input.fingerprint,
      persistedPayload: input.persistedPayload,
      clientOperationId: `tg:${input.externalId}`,
      text: `/model ${modelKey}`,
      botUsername: options?.botUsername,
      platformKeys: options?.platformKeys,
      nowIso: input.now,
      requestId: 'telegram-cb-model',
    });
    if (botToken && input.telegramMessageId && adminTransport) {
      const picker = await buildModelPicker(db, workspaceId, chatId, options?.platformKeys);
      await editTelegramMessageText(botToken, input.telegramChatId, input.telegramMessageId, outcome.reply || picker.text, picker.markup, adminTransport).catch(() => null);
    }
    return {
      status: 'accepted',
      workspace_id: workspaceId,
      user_id: userId,
      reason: outcome.reply,
    };
  }

  // Action C: cb:thinking:<level>
  if (callbackData.startsWith('cb:thinking:')) {
    const level = callbackData.slice('cb:thinking:'.length).trim();
    if (botToken) {
      await answerCallbackQuery(botToken, callbackQueryId, `Setting thinking to ${level}...`, false, adminTransport).catch(() => null);
    }
    const outcome = await executeTelegramCommand(db, {
      workspaceId,
      userId,
      telegramUserId: input.telegramUserId,
      telegramChatId: input.telegramChatId,
      botInstallationId: input.botInstallationId,
      chatId,
      sourceMessageId: `min_${crypto.randomUUID()}`,
      externalId: input.externalId,
      fingerprint: input.fingerprint,
      persistedPayload: input.persistedPayload,
      clientOperationId: `tg:${input.externalId}`,
      text: `/thinking ${level}`,
      botUsername: options?.botUsername,
      platformKeys: options?.platformKeys,
      nowIso: input.now,
      requestId: 'telegram-cb-thinking',
    });
    if (botToken && input.telegramMessageId && adminTransport && outcome.reply) {
      await editTelegramMessageText(botToken, input.telegramChatId, input.telegramMessageId, outcome.reply, undefined, adminTransport).catch(() => null);
    }
    return {
      status: 'accepted',
      workspace_id: workspaceId,
      user_id: userId,
      reason: outcome.reply,
    };
  }

  // Action D0: cb:cl:<clarId>:<idx> (compact 64-byte-safe clarification option)
  if (callbackData.startsWith('cb:cl:')) {
    const parts = callbackData.split(':');
    const clarificationId = parts[2] || '';
    const idx = Number(parts[3]);
    if (!clarificationId || !Number.isInteger(idx) || idx < 0) {
      if (botToken) {
        await answerCallbackQuery(botToken, callbackQueryId, 'Invalid option selection', true, adminTransport).catch(() => null);
      }
      return { status: 'ignored', reason: 'Invalid clarification index callback data' };
    }
    const clarRow = await db
      .prepare(`SELECT candidates_json FROM pending_clarifications WHERE id = ? AND workspace_id = ?`)
      .bind(clarificationId, workspaceId)
      .first<{ candidates_json: string | null }>();
    let answerValue = '';
    try {
      const parsed = JSON.parse(clarRow?.candidates_json || '[]');
      if (Array.isArray(parsed) && typeof parsed[idx] === 'string') {
        answerValue = parsed[idx] as string;
      }
    } catch {
      answerValue = '';
    }
    if (!answerValue) {
      if (botToken) {
        await answerCallbackQuery(botToken, callbackQueryId, 'That option is no longer available.', true, adminTransport).catch(() => null);
      }
      return { status: 'ignored', reason: 'Clarification candidate index not found' };
    }
    return await acceptClarificationAnswer({ input, workspaceId, userId, chatId, clarificationId, answerValue });
  }

  // Action D: cb:clarify:<id>:<value> (legacy)
  if (callbackData.startsWith('cb:clarify:')) {
    const parts = callbackData.split(':');
    const clarificationId = parts[2] || '';
    const answerValue = parts.slice(3).join(':');
    if (!clarificationId || !answerValue) {
      if (botToken) {
        await answerCallbackQuery(botToken, callbackQueryId, 'Invalid option selection', true, adminTransport).catch(() => null);
      }
      return { status: 'ignored', reason: 'Invalid clarification callback data' };
    }
    return await acceptClarificationAnswer({ input, workspaceId, userId, chatId, clarificationId, answerValue });
  }

  // Action D2: cb:retry:<runId>
  if (callbackData.startsWith('cb:retry:')) {
    const runId = callbackData.slice('cb:retry:'.length).trim();
    if (!runId) {
      if (botToken) {
        await answerCallbackQuery(botToken, callbackQueryId, 'Invalid run reference', true, adminTransport).catch(() => null);
      }
      return { status: 'ignored', reason: 'Missing run ID for retry' };
    }
    try {
      await retryRun(db, { workspaceId, runId, actorUserId: userId });
      if (botToken) {
        await answerCallbackQuery(botToken, callbackQueryId, 'Retrying…', false, adminTransport).catch(() => null);
        if (input.telegramMessageId) {
          await editTelegramMessageReplyMarkup(botToken, input.telegramChatId, input.telegramMessageId, { inline_keyboard: [] }, adminTransport).catch(() => null);
        }
      }
      return {
        status: 'accepted',
        run_id: runId,
        workspace_id: workspaceId,
        user_id: userId,
        reason: 'Retrying run',
      };
    } catch (err) {
      if (botToken) {
        await answerCallbackQuery(botToken, callbackQueryId, err instanceof Error ? err.message.slice(0, 120) : 'Could not retry', true, adminTransport).catch(() => null);
      }
      return { status: 'ignored', reason: 'Retry refused' };
    }
  }

  // Action D3: cb:task:done:<taskId> or cb:task:snooze:<taskId>
  if (callbackData.startsWith('cb:task:done:') || callbackData.startsWith('cb:task:snooze:')) {
    const isDone = callbackData.startsWith('cb:task:done:');
    const taskId = callbackData.slice(isDone ? 'cb:task:done:'.length : 'cb:task:snooze:'.length).trim();
    if (!taskId) {
      if (botToken) {
        await answerCallbackQuery(botToken, callbackQueryId, 'Invalid task ID', true, adminTransport).catch(() => null);
      }
      return { status: 'ignored', reason: 'Missing task ID' };
    }
    const taskRow = await db
      .prepare(`SELECT id, title, revision, status FROM tasks WHERE id = ? AND workspace_id = ?`)
      .bind(taskId, workspaceId)
      .first<{ id: string; title: string; revision: number; status: string }>();
    if (!taskRow) {
      if (botToken) {
        await answerCallbackQuery(botToken, callbackQueryId, 'Task not found.', true, adminTransport).catch(() => null);
      }
      return { status: 'ignored', reason: 'Task not found' };
    }
    const minId = `min_${crypto.randomUUID()}`;
    const membershipRevision = await readMembershipRevision(db, workspaceId);
    const revRow = await getWorkspaceRevision(db, workspaceId);
    const expectedRevision = revRow?.business_revision ?? 0;
    const snoozeUntil = new Date(Date.parse(input.now) + 24 * 60 * 60 * 1000).toISOString();
    const replyText = isDone
      ? `Marked done: ${taskRow.title}`
      : `Snoozed 1 day: ${taskRow.title}`;
    const deliveryStmts = await buildTelegramDeliveryInserts(db, {
      workspaceId,
      userId,
      chatId,
      sourceMessageId: minId,
      runId: null,
      kind: 'command',
      key: minId,
      text: replyText,
      target: {
        botInstallationId: input.botInstallationId,
        telegramUserId: input.telegramUserId,
        telegramChatId: input.telegramChatId,
      },
    });
    const execResult = await executeLedgerCommand(
      db,
      {
        workspace_id: workspaceId,
        action_id: `act_tg_task_${input.externalId}`,
        expected_business_revision: expectedRevision,
        actor: { kind: 'member', user_id: userId },
        membership_revision: membershipRevision,
        request_id: `tg-task-${taskId}`,
        source_channel: 'telegram',
        source_message_id: minId,
        chat_id: chatId,
      },
      'update_task',
      isDone
        ? { task_id: taskId, expected_revision: taskRow.revision, status: 'done' }
        : { task_id: taskId, expected_revision: taskRow.revision, snooze_until: snoozeUntil },
      DEFAULT_COMMAND_HANDLERS['update_task']!,
      [
        db
          .prepare(
            `INSERT INTO messages_in (id, workspace_id, user_id, channel, external_id, payload_fingerprint, raw_payload, status, acceptance_sequence, chat_id, created_at, updated_at)
             VALUES (?, ?, ?, 'telegram', ?, ?, ?, 'processed', NULL, ?, ?, ?)`,
          )
          .bind(minId, workspaceId, userId, input.externalId, input.fingerprint, input.persistedPayload, chatId, input.now, input.now),
        db
          .prepare(
            `INSERT INTO chat_messages (id, workspace_id, chat_id, author_kind, channel, content_text, run_id, sequence, created_at, updated_at)
             SELECT ?, ?, ?, 'system', 'system', ?, NULL, COALESCE(MAX(sequence), 0) + 1, ?, ? FROM chat_messages WHERE chat_id = ?`,
          )
          .bind(`msg_${crypto.randomUUID()}`, workspaceId, chatId, replyText, input.now, input.now, chatId),
        db
          .prepare(`UPDATE chats SET activity_cursor = activity_cursor + 1, last_activity_at = ?, updated_at = ? WHERE id = ?`)
          .bind(input.now, input.now, chatId),
        ...deliveryStmts,
      ],
      { deferRunTransition: true, extrasBeforeGuard: true },
    );
    if (execResult.status !== 'applied' && execResult.status !== 'already_applied') {
      if (botToken) {
        await answerCallbackQuery(botToken, callbackQueryId, 'Could not update task.', true, adminTransport).catch(() => null);
      }
      return { status: 'ignored', reason: 'Task update failed' };
    }
    if (botToken) {
      await answerCallbackQuery(botToken, callbackQueryId, isDone ? 'Done!' : 'Snoozed +1 day', false, adminTransport).catch(() => null);
    }
    return {
      status: 'accepted',
      message_in_id: minId,
      workspace_id: workspaceId,
      user_id: userId,
      reason: replyText,
    };
  }

  // Action D4: cb:textonly:<clarId>:<yes|no>
  if (callbackData.startsWith('cb:textonly:')) {
    const parts = callbackData.split(':');
    const clarificationId = parts[2] || '';
    const choice = parts[3] || '';
    if (!clarificationId || (choice !== 'yes' && choice !== 'no')) {
      if (botToken) {
        await answerCallbackQuery(botToken, callbackQueryId, 'Invalid selection', true, adminTransport).catch(() => null);
      }
      return { status: 'ignored', reason: 'Invalid text-only callback data' };
    }
    const clar = await db
      .prepare(
        `SELECT id, chat_id, run_id, requester_user_id, candidates_json, status
         FROM pending_clarifications WHERE id = ? AND workspace_id = ? AND intended_operation = 'process_text_only'`,
      )
      .bind(clarificationId, workspaceId)
      .first<{ id: string; chat_id: string; run_id: string; requester_user_id: string | null; candidates_json: string | null; status: string }>();
    if (!clar || clar.status !== 'pending') {
      if (botToken) {
        await answerCallbackQuery(botToken, callbackQueryId, 'Already handled.', false, adminTransport).catch(() => null);
      }
      return { status: 'ignored', reason: 'Confirmation no longer pending' };
    }
    if (clar.requester_user_id && clar.requester_user_id !== userId) {
      if (botToken) {
        await answerCallbackQuery(botToken, callbackQueryId, 'Only the sender can confirm this.', true, adminTransport).catch(() => null);
      }
      return { status: 'ignored', reason: 'Confirmation belongs to another member' };
    }
    if (choice === 'no') {
      const minId = `min_${crypto.randomUUID()}`;
      const replyText = 'Okay, skipped that message.';
      const deliveryStmts = await buildTelegramDeliveryInserts(db, {
        workspaceId,
        userId,
        chatId: clar.chat_id,
        sourceMessageId: minId,
        runId: null,
        kind: 'admin',
        key: minId,
        text: replyText,
        target: {
          botInstallationId: input.botInstallationId,
          telegramUserId: input.telegramUserId,
          telegramChatId: input.telegramChatId,
        },
      });
      await db.batch([
        db.prepare(`UPDATE pending_clarifications SET status = 'cancelled', resolution_response = 'no', resolved_at = ?, updated_at = ? WHERE id = ?`).bind(input.now, input.now, clarificationId),
        db.prepare(`UPDATE agent_runs SET status = 'cancelled', updated_at = ? WHERE id = ?`).bind(input.now, clar.run_id),
        db
          .prepare(
            `INSERT INTO messages_in (id, workspace_id, user_id, channel, external_id, payload_fingerprint, raw_payload, status, acceptance_sequence, chat_id, created_at, updated_at)
             VALUES (?, ?, ?, 'telegram', ?, ?, ?, 'processed', NULL, ?, ?, ?)`,
          )
          .bind(minId, workspaceId, userId, input.externalId, input.fingerprint, input.persistedPayload, clar.chat_id, input.now, input.now),
        ...deliveryStmts,
      ]);
      if (botToken) {
        await answerCallbackQuery(botToken, callbackQueryId, 'Skipped', false, adminTransport).catch(() => null);
        if (input.telegramMessageId) {
          await editTelegramMessageReplyMarkup(botToken, input.telegramChatId, input.telegramMessageId, { inline_keyboard: [] }, adminTransport).catch(() => null);
        }
      }
      return { status: 'accepted', message_in_id: minId, workspace_id: workspaceId, user_id: userId, reason: replyText };
    }

    let text = '';
    try {
      const parsed = JSON.parse(clar.candidates_json || '{}') as { text?: unknown };
      if (typeof parsed.text === 'string') text = parsed.text;
    } catch {
      text = '';
    }
    if (!text.trim()) {
      return { status: 'ignored', reason: 'Stored caption text missing' };
    }
    const minId = `min_${crypto.randomUUID()}`;
    const chatMessageId = `msg_${crypto.randomUUID()}`;
    const runId = `run_${crypto.randomUUID()}`;
    const outboxId = `out_${crypto.randomUUID()}`;
    const activityId = `act_${crypto.randomUUID()}`;
    const { thinkingSnapshotJson } = await resolveThinkingSnapshot(db, { workspaceId, chatId: clar.chat_id });

    await db.batch([
      db.prepare(`UPDATE pending_clarifications SET status = 'resolved', resolution_response = 'yes', resolved_at = ?, updated_at = ? WHERE id = ?`).bind(input.now, input.now, clarificationId),
      db.prepare(`UPDATE agent_runs SET status = 'cancelled', updated_at = ? WHERE id = ?`).bind(input.now, clar.run_id),
      db.prepare(`UPDATE workspaces SET last_acceptance_sequence = last_acceptance_sequence + 1, updated_at = ? WHERE id = ?`).bind(input.now, workspaceId),
      db.prepare(`UPDATE chats SET activity_cursor = activity_cursor + 1, last_activity_at = ?, updated_at = ? WHERE id = ?`).bind(input.now, input.now, clar.chat_id),
      db
        .prepare(
          `INSERT INTO messages_in (id, workspace_id, user_id, channel, external_id, payload_fingerprint, raw_payload, status, acceptance_sequence, chat_id, created_at, updated_at)
           VALUES (?, ?, ?, 'telegram', ?, ?, ?, 'queued', (SELECT last_acceptance_sequence FROM workspaces WHERE id = ?), ?, ?, ?)`,
        )
        .bind(minId, workspaceId, userId, input.externalId, input.fingerprint, input.persistedPayload, workspaceId, clar.chat_id, input.now, input.now),
      db
        .prepare(
          `INSERT INTO agent_runs (id, workspace_id, chat_id, source_message_id, source_job_id, executor_kind, status, model_key, thinking_snapshot_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, NULL, 'agent', 'queued',
             (SELECT COALESCE(c.model_override, s.default_model, '${DEFAULT_CHAT_MODEL}') FROM chats c LEFT JOIN workspace_settings s ON s.workspace_id = c.workspace_id WHERE c.id = ?), ?, ?, ?)`,
        )
        .bind(runId, workspaceId, clar.chat_id, minId, clar.chat_id, thinkingSnapshotJson, input.now, input.now),
      db
        .prepare(
          `INSERT INTO chat_messages (id, workspace_id, chat_id, author_user_id, author_kind, channel, inbound_message_id, client_message_id, content_text, media_id, run_id, sequence, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'member', 'telegram', ?, ?, ?, NULL, ?, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM chat_messages WHERE chat_id = ?), ?, ?)`,
        )
        .bind(chatMessageId, workspaceId, clar.chat_id, userId, minId, input.externalId, text, runId, clar.chat_id, input.now, input.now),
      dirtyRetrievalSourceStatement(db, {
        workspaceId,
        sourceKind: 'message',
        sourceId: chatMessageId,
        ownerUserId: userId,
        chatId: clar.chat_id,
        sourceUpdatedAt: input.now,
      }),
      db
        .prepare(
          `INSERT INTO run_activity (id, workspace_id, chat_id, run_id, cursor, type, payload_json, created_at)
           VALUES (?, ?, ?, ?, (SELECT activity_cursor FROM chats WHERE id = ?), 'message_accepted', ?, ?)`,
        )
        .bind(activityId, workspaceId, clar.chat_id, runId, clar.chat_id, JSON.stringify({ text, channel: 'telegram', text_only_from: clarificationId }), input.now),
      db
        .prepare(
          `INSERT INTO outbox (id, workspace_id, destination, topic, payload_json, status, created_at, updated_at)
           VALUES (?, ?, 'workspace_actor', 'execute_run', ?, 'pending', ?, ?)`,
        )
        .bind(outboxId, workspaceId, JSON.stringify({ run_id: runId, chat_id: clar.chat_id, message_id: chatMessageId, client_message_id: input.externalId }), input.now, input.now),
    ]);

    if (botToken) {
      await answerCallbackQuery(botToken, callbackQueryId, 'Processing text…', false, adminTransport).catch(() => null);
      if (input.telegramMessageId) {
        await editTelegramMessageReplyMarkup(botToken, input.telegramChatId, input.telegramMessageId, { inline_keyboard: [] }, adminTransport).catch(() => null);
      }
    }
    return { status: 'accepted', message_in_id: minId, run_id: runId, workspace_id: workspaceId, user_id: userId };
  }

  // Action E: cb:draft:sent:<draftId>
  if (callbackData.startsWith('cb:draft:sent:')) {
    const draftId = callbackData.slice('cb:draft:sent:'.length).trim();
    if (!draftId) {
      if (botToken) {
        await answerCallbackQuery(botToken, callbackQueryId, 'Invalid draft ID', true, adminTransport).catch(() => null);
      }
      return { status: 'ignored', reason: 'Missing draft ID' };
    }

    const draft = await db
      .prepare(`SELECT id, status FROM draft_projections WHERE id = ? AND workspace_id = ?`)
      .bind(draftId, workspaceId)
      .first<{ id: string; status: string }>();

    if (!draft) {
      if (botToken) {
        await answerCallbackQuery(botToken, callbackQueryId, 'Draft not found', true, adminTransport).catch(() => null);
      }
      return { status: 'ignored', reason: 'Draft not found' };
    }

    if (draft.status === 'member_confirmed_sent') {
      if (botToken) {
        await answerCallbackQuery(botToken, callbackQueryId, 'Draft is already marked as sent.', false, adminTransport).catch(() => null);
        if (input.telegramMessageId) {
          await editTelegramMessageReplyMarkup(botToken, input.telegramChatId, input.telegramMessageId, { inline_keyboard: [] }, adminTransport).catch(() => null);
        }
      }
      return {
        status: 'accepted',
        workspace_id: workspaceId,
        user_id: userId,
      };
    }

    const minId = `min_${crypto.randomUUID()}`;
    const clientOpId = `tg_draft_${input.externalId}`;
    const membershipRevision = await readMembershipRevision(db, workspaceId);
    const revisionRow = await getWorkspaceRevision(db, workspaceId);
    const expectedRevision = revisionRow?.business_revision ?? 0;
    const replyText = 'Draft marked as sent.';

    const deliveryStmts = await buildTelegramDeliveryInserts(db, {
      workspaceId,
      userId,
      chatId,
      sourceMessageId: minId,
      runId: null,
      kind: 'command',
      key: minId,
      text: replyText,
      target: {
        botInstallationId: input.botInstallationId,
        telegramUserId: input.telegramUserId,
        telegramChatId: input.telegramChatId,
      },
    });

    const execResult = await executeLedgerCommand(
      db,
      {
        workspace_id: workspaceId,
        action_id: `act_${clientOpId}`,
        expected_business_revision: expectedRevision,
        actor: { kind: 'member', user_id: userId },
        membership_revision: membershipRevision,
        request_id: `tg-draft-${draftId}`,
        source_channel: 'telegram',
        source_message_id: minId,
        chat_id: chatId,
      },
      'mark_message_sent',
      { draft_id: draftId, confirmed_by_user_id: userId },
      DEFAULT_COMMAND_HANDLERS['mark_message_sent']!,
      [
        db
          .prepare(
            `INSERT INTO messages_in (id, workspace_id, user_id, channel, external_id, payload_fingerprint, raw_payload, status, acceptance_sequence, chat_id, created_at, updated_at)
             VALUES (?, ?, ?, 'telegram', ?, ?, ?, 'processed', NULL, ?, ?, ?)`,
          )
          .bind(minId, workspaceId, userId, input.externalId, input.fingerprint, input.persistedPayload, chatId, input.now, input.now),
        db
          .prepare(
            `INSERT INTO chat_messages (id, workspace_id, chat_id, author_kind, channel, content_text, run_id, sequence, created_at, updated_at)
             SELECT ?, ?, ?, 'system', 'system', ?, NULL, COALESCE(MAX(sequence), 0) + 1, ?, ? FROM chat_messages WHERE chat_id = ?`,
          )
          .bind(`msg_${crypto.randomUUID()}`, workspaceId, chatId, replyText, input.now, input.now, chatId),
        db
          .prepare(`UPDATE chats SET activity_cursor = activity_cursor + 1, last_activity_at = ?, updated_at = ? WHERE id = ?`)
          .bind(input.now, input.now, chatId),
        ...deliveryStmts,
      ],
      { deferRunTransition: true, extrasBeforeGuard: true },
    );

    if (execResult.status !== 'applied' && execResult.status !== 'already_applied') {
      return { status: 'ignored', reason: 'Failed to mark draft sent' };
    }

    if (botToken) {
      await answerCallbackQuery(botToken, callbackQueryId, 'Draft marked as sent', false, adminTransport).catch(() => null);
      if (input.telegramMessageId) {
        await editTelegramMessageReplyMarkup(botToken, input.telegramChatId, input.telegramMessageId, { inline_keyboard: [] }, adminTransport).catch(() => null);
      }
    }

    return {
      status: 'accepted',
      workspace_id: workspaceId,
      user_id: userId,
    };
  }

  // Action F: cb:export:xlsx or cb:export:json
  if (callbackData === 'cb:export:xlsx' || callbackData === 'cb:export:json') {
    if (botToken) {
      await answerCallbackQuery(botToken, callbackQueryId, 'Preparing export file...', false, adminTransport).catch(() => null);
    }

    const ws = await db
      .prepare(`SELECT id, name FROM workspaces WHERE id = ?`)
      .bind(workspaceId)
      .first<{ id: string; name: string }>();
    const wsName = ws?.name ?? 'Workspace';
    const exportedAt = input.now;

    const sections = await collectWorkspaceExportSections(db, workspaceId);

    if (callbackData === 'cb:export:xlsx') {
      const { sheets, filename } = workspaceExportToSheets(sections, wsName, workspaceId, exportedAt);
      const { buildWorkbook } = await import('@otis/sheet');
      const workbook = buildWorkbook(sheets, filename);

      if (botToken) {
        await sendTelegramDocument(
          botToken,
          input.telegramChatId,
          workbook.bytes,
          workbook.filename,
          workbook.contentType,
          `📊 Excel snapshot for ${wsName} (${exportedAt.slice(0, 10)}).`,
          undefined,
          adminTransport,
        ).catch(() => null);
      }
    } else {
      const document = {
        version: 1,
        workspace: { id: workspaceId, name: wsName, exported_at: exportedAt, exported_by: userId },
        users: sections.users,
        memberships: sections.memberships,
        workspace_settings: sections.settings[0] ?? null,
        chats: sections.chats,
        messages_in: sections.messagesIn,
        chat_messages: sections.chatMessages,
        agent_runs: sections.agentRuns,
        run_steps: sections.runSteps,
        run_activity: sections.runActivity,
        pending_clarifications: sections.pendingClarifications,
        entities: sections.entities,
        entity_aliases: sections.entityAliases,
        entity_state: sections.entityState,
        field_defs: sections.fieldDefs,
        events: sections.events,
        action_receipts: sections.actionReceipts,
        tasks: sections.tasks,
        draft_projections: sections.draftProjections,
        memory_entries: sections.memoryEntries,
        memory_suppressions: sections.memorySuppressions,
        memory_summaries: sections.memorySummaries,
        briefs: sections.briefs,
        brief_items: sections.briefItems,
        reminders: sections.reminders,
        system_jobs: sections.systemJobs,
        outbox: sections.outbox,
        media_objects: [...sections.mediaObjects, ...sections.mediaObjectsV2].map(({ object_key: _key, upload_token_hash: _ticket, upload_token_expires_at: _expiry, ...media }) => ({ ...media, original_url: `/api/workspaces/${encodeURIComponent(workspaceId)}/media/${encodeURIComponent(String(media.id))}` })),
        media_transcriptions: sections.mediaTranscriptions,
        message_image_attachments: sections.messageAttachments,
        interaction_state: sections.interactions ?? [],
        entity_contacts: sections.contacts ?? [],
        entity_redirects: sections.redirects ?? [],
        attachment_links: sections.attachmentLinks ?? [],
        reminder_rules: sections.reminderRules ?? [],
        document_extractions: (sections.documentExtractions ?? []).map(({ result_key: _key, ...extraction }) => extraction),
        media_annotations: sections.mediaAnnotations ?? [],
      };
      const jsonBytes = new TextEncoder().encode(JSON.stringify(document, null, 2));
      const filename = `otis-export-${workspaceId}-${exportedAt.slice(0, 10)}.json`;

      if (botToken) {
        await sendTelegramDocument(
          botToken,
          input.telegramChatId,
          jsonBytes,
          filename,
          'application/json',
          `📦 JSON backup for ${wsName} (${exportedAt.slice(0, 10)}).`,
          undefined,
          adminTransport,
        ).catch(() => null);
      }
    }

    return {
      status: 'accepted',
      workspace_id: workspaceId,
      user_id: userId,
    };
  }

  // Unknown callback query
  if (botToken) {
    await answerCallbackQuery(botToken, callbackQueryId, 'Unrecognized button action', true, adminTransport).catch(() => null);
  }
  return {
    status: 'unsupported',
    reason: `Unknown callback query action: ${callbackData}`,
  };
}
