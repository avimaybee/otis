/**
 * @otis/worker/routes/inbound
 * Telegram webhook inbound router.
 * In accordance with docs/contracts.md and docs/archive/plans/004-inbound-routing.md.
 *
 * 009A additions: the conversational route requires the server bot token
 * (replies are the point of the route; without it the endpoint truthfully
 * reports itself disabled) and publishes best-effort wake-ups for dispatch
 * and durable Telegram deliveries after acceptance. The link/start
 * administrative path is covered by the same helper, so an unrouted /start
 * still gets its single bounded confirmation without a retry loop.
 */

import { validateTelegramWebhookSecret } from '@otis/channels';
import type { Env } from '../index.js';
import { jsonError, jsonSuccess } from '../middleware/errors.js';
import { acceptTelegramInbound } from '../inbox/telegram.js';
import { deliverTelegramOutbox, sendTelegramChatAction, setTelegramCommands } from '../inbox/telegramDelivery.js';
import { publishDispatchHint, publishTelegramDeliveryHint } from '../dispatchHint.js';
import { processTranscriptionJobs, scheduleNextTranscriptionWake } from '../media/transcription.js';
import { extractPlatformKeys } from '../providers/service.js';

let telegramCommandsSynced = false;

export async function handleTelegramWebhook(
  request: Request,
  env: Env,
  requestId: string,
  ctx?: ExecutionContext,
): Promise<Response> {
  const expectedSecret = env.TELEGRAM_WEBHOOK_SECRET;
  if (!expectedSecret || expectedSecret.trim().length === 0) {
    return jsonError(
      503,
      'service_unavailable',
      'Telegram webhook endpoint is disabled because TELEGRAM_WEBHOOK_SECRET is not configured.',
      requestId,
    );
  }

  const secretHeader = request.headers.get('x-telegram-bot-api-secret-token');
  if (!validateTelegramWebhookSecret(secretHeader, expectedSecret)) {
    return jsonError(401, 'unauthorized', 'Invalid Telegram webhook secret token.', requestId);
  }

  // Conversational acceptance is only meaningful when replies can be sent.
  // Truthful disabled state; no updates are consumed without a reply path.
  if (!env.TELEGRAM_BOT_TOKEN || env.TELEGRAM_BOT_TOKEN.trim().length === 0) {
    return jsonError(
      503,
      'service_unavailable',
      'Telegram messaging is disabled because TELEGRAM_BOT_TOKEN is not configured.',
      requestId,
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonError(400, 'bad_request', 'Invalid JSON body.', requestId);
  }

  const botInstallationId = env.TELEGRAM_BOT_INSTALLATION_ID || 'otis_bot';

  try {
    const result = await acceptTelegramInbound(env.DB, botInstallationId, body, {
      botUsername: env.TELEGRAM_BOT_USERNAME,
      botToken: env.TELEGRAM_BOT_TOKEN,
      // Production dials the bounded adapter for the workspace-less
      // administrative exception. Test environments never contact Telegram:
      // synthetic transports are injected by tests that need that path.
      adminTransport: env.ENVIRONMENT === 'test' ? undefined : fetch,
      storage: env.STORAGE,
      fileTransport: env.ENVIRONMENT === 'test' ? undefined : fetch,
      platformKeys: extractPlatformKeys(env),
      waitUntil: ctx ? (promise) => ctx.waitUntil(promise) : undefined,
      dispatchQueue: env.DISPATCH_QUEUE,
    });

    // Ensure native Telegram commands (/today, /new, /undo, /model, etc.) and Menu button are registered
    if (!telegramCommandsSynced && env.TELEGRAM_BOT_TOKEN && env.ENVIRONMENT !== 'test') {
      const syncTask = setTelegramCommands(env.TELEGRAM_BOT_TOKEN).then((res) => {
        if (res.ok) telegramCommandsSynced = true;
      }).catch(() => undefined);
      if (ctx) ctx.waitUntil(syncTask);
      else void syncTask;
    }

    const incomingMsg = (body as { message?: { voice?: unknown; audio?: unknown; chat?: { id?: number | string } } })?.message;
    const isVoiceUpdate = Boolean(incomingMsg?.voice || incomingMsg?.audio);

    // Only run transcription pass and voice typing heartbeat for actual voice/audio updates.
    if (isVoiceUpdate && result.status === 'accepted' && result.workspace_id && env.STORAGE && env.ENVIRONMENT !== 'test') {
      const pass = processTranscriptionJobs(env.DB, env.STORAGE, {
        workspaceId: result.workspace_id,
        ...(env.CREDENTIALS_KEY ? { wrappingKeyMaterial: env.CREDENTIALS_KEY } : {}),
        ...(env.GROQ_API_KEY ? { platformApiKey: env.GROQ_API_KEY } : {}),
        limit: 2,
      }).then(async (outcome) => {
        if (outcome && outcome.ready.length > 0) {
          publishDispatchHint(ctx, env, result.workspace_id!);
        }
        if (outcome && outcome.deferred > 0) {
          await scheduleNextTranscriptionWake({ db: env.DB, queue: env.DISPATCH_QUEUE }, result.workspace_id!);
        }
      }).catch(() => undefined);
      if (ctx) ctx.waitUntil(pass);
      else void pass;

      if (ctx && env.TELEGRAM_BOT_TOKEN && incomingMsg?.chat?.id) {
        const voiceToken = env.TELEGRAM_BOT_TOKEN;
        const voiceChatId = incomingMsg.chat.id;
        let voicePings = 0;
        const voiceTimer = setInterval(() => {
          voicePings += 1;
          if (voicePings > 7) {
            clearInterval(voiceTimer);
            return;
          }
          void sendTelegramChatAction(voiceToken, voiceChatId, 'typing', fetch).catch(() => undefined);
        }, 4000);
        void pass.then(
          () => clearInterval(voiceTimer),
          () => clearInterval(voiceTimer),
        );
      }
    }

    // Show Telegram native typing indicator immediately for new agent turns.
    if (result.status === 'accepted' && result.run_id && env.TELEGRAM_BOT_TOKEN && incomingMsg?.chat?.id && ctx) {
      ctx.waitUntil(
        sendTelegramChatAction(
          env.TELEGRAM_BOT_TOKEN,
          incomingMsg.chat.id,
          'typing',
          env.ENVIRONMENT === 'test' ? undefined : fetch,
        ).catch(() => undefined),
      );
    }

    // Deduplicated post-acceptance wakes:
    // - Agent runs wake the WorkspaceActor directly (the actor delivers Telegram on completion).
    // - Immediate outbox replies (commands, callbacks without run_id, admin, confirmations) deliver inline via waitUntil.
    if (result.status === 'accepted' && result.run_id && result.workspace_id) {
      publishDispatchHint(ctx, env, result.workspace_id);
      if (env.ENVIRONMENT === 'test') {
        publishTelegramDeliveryHint(ctx, env, result.workspace_id);
      }
    } else if (
      result.workspace_id &&
      (result.status === 'accepted' || result.status === 'linked' || result.status === 'unsupported' || result.status === 'confirmation_required')
    ) {
      if (env.TELEGRAM_BOT_TOKEN && ctx && env.ENVIRONMENT !== 'test') {
        const deliveryTask = deliverTelegramOutbox(env.DB, env, {
          workspaceId: result.workspace_id,
          limit: 5,
        })
          .then((summary) => {
            if (summary.continuation_delay_seconds !== null) {
              if (env.DISPATCH_QUEUE) {
                return env.DISPATCH_QUEUE
                  .send(
                    { kind: 'telegram_delivery', workspace_id: result.workspace_id! },
                    { delaySeconds: summary.continuation_delay_seconds },
                  )
                  .catch(() => publishTelegramDeliveryHint(ctx, env, result.workspace_id!));
              }
              publishTelegramDeliveryHint(ctx, env, result.workspace_id!);
            }
            return undefined;
          })
          .catch(() => {
            publishTelegramDeliveryHint(ctx, env, result.workspace_id!);
          });
        ctx.waitUntil(deliveryTask);
      } else {
        publishTelegramDeliveryHint(ctx, env, result.workspace_id);
      }
    } else if (result.workspace_id) {
      publishTelegramDeliveryHint(ctx, env, result.workspace_id);
    }
    return jsonSuccess(result, 200, { 'x-request-id': requestId });
  } catch (err) {
    return jsonError(
      500,
      'internal_error',
      `Failed to process Telegram update: ${String(err)}`,
      requestId,
    );
  }
}
