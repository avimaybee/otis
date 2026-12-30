/**
 * @otis/worker/agent/handler
 * Real agent turn executor implementing TurnHandler.
 * Bounded agent loop, model pinning, durable progress checkpointing,
 * multi-round tool execution, and crash recovery.
 * In accordance with docs/archive/plans/006-implementation-handoff.md Section 4, 7, 8.
 */

import type { CommandResult, ProviderName } from '@otis/contracts';
import { IMAGE_BOUNDS, DOCUMENT_BOUNDS } from '@otis/contracts';
import type { TurnContext, TurnHandler, TurnOutcome } from '../actor/dispatch.js';
import { buildCompleteStepStatement, completeStep, hashStepArguments, persistStep } from '../actor/steps.js';
import { resolveModelForChat, resolveProviderRawKey, runProviderTurn, type PlatformKeys } from '../providers/service.js';
import { workerDebug, workerFailure } from '../observability.js';
import { executeAgentTool } from './repository.js';
import {
  createTelegramDraftPreview,
  parseTelegramRawPayload,
  resolveTelegramTarget,
  sendTelegramChatAction,
  type TelegramDraftPreview,
} from '../inbox/telegramDelivery.js';
import { getTurnContext, type AssembledTurnContext } from './context.js';
import { publishRetrievalHint, type RetrievalEnv } from '../retrieval/index.js';
import { loadInferenceImageBytes, type ImageDetail } from '../media/renditions.js';
import { broadcastCommittedActivity, buildPublishActivityStatements, publishAgentActivity, publishAgentActivityBatch } from './activity.js';
import { liveChatBus } from '../chat/liveBus.js';
import { StreamPublisher, createThinkingBudget, type SharedThinkingBudget } from './streamPublish.js';
import { resolveInteractionEntities } from '@otis/ledger';
import {
  AgentStreamError,
  checkBulkOperationPolicy,
  collectAndValidateProviderStream,
  createInitialProgress,
  getOrderedToolDeclarations,
  getStreamRetryDelayMs,
  isExplicitCorrection,
  isRetryableStreamError,
  MUTATING_TOOL_NAMES,
  PRODUCTION_REGISTRY,
  PROMPT_VERSION,
  runAppliedBusinessMutation,
  SCHEMA_VERSION,
  serializeToolResultForModel,
  type AssistantCall,
  type CollectedProviderRound,
  type DurableAgentProgress,
  type EndpointFamily,
  type FetchFn,
  type ModelEntry,
  type ModelRegistry,
  type ProviderAdapter,
  type ProviderEvent,
  type ProviderMessage,
  type ThinkingRequest,
  type TurnInput,
} from '@otis/agent';

/** Cap on saved section IDs named in the truncation repair instruction. */
const MAX_TRUNCATION_SAVED_SECTIONS = 20;

/** Max consecutive read-only tool calls executed concurrently in one batch. */
const MAX_PARALLEL_READ_TOOLS = 6;

/** Side-effect-free tools safe to execute concurrently and deduplicate within an unchanged revision. */
const PARALLEL_READ_ONLY_TOOLS = new Set([
  'read_source',
  'read_document',
  'search_workspace_history',
  'find_entities',
  'query',
  'view_image',
  'search_memory',
  'get_memory',
  'read_chat_history',
]);

/** Plain-language Telegram draft status labels (never internal tool names). */
function humanToolLabel(toolName: string): string {
  switch (toolName) {
    case 'find_entities':
    case 'query':
      return 'Looking up workspace records…';
    case 'search_memory':
    case 'get_memory':
      return 'Checking saved memory…';
    case 'search_workspace_history':
    case 'read_source':
    case 'read_chat_history':
      return 'Checking past messages…';
    case 'read_document':
    case 'view_image':
      return 'Reading attachment…';
    case 'upsert_entity':
    case 'rename_entity':
    case 'set_fields':
    case 'change_contact':
    case 'log_event':
    case 'revise_interaction':
    case 'edit_records':
      return 'Saving update…';
    case 'create_task':
    case 'update_task':
    case 'create_reminder':
    case 'update_reminder':
    case 'cancel_reminder':
      return 'Updating tasks & reminders…';
    case 'draft_message':
    case 'update_draft':
      return 'Preparing draft…';
    case 'document_start':
    case 'document_write_section':
    case 'document_publish':
      return 'Writing document…';
    case 'remember_context':
    case 'forget_memory':
      return 'Updating memory…';
    default:
      return 'Working on it…';
  }
}

/**
 * Retires a truncation repair ticket once its issued request produced a
 * durable outcome (final text, diverted correction, or executed tool round).
 * Only an actually issued ticket is spent: a merely armed ticket (round
 * checkpointed, tools still pending) stays live for issuance. Keeps the
 * one-repair-per-run bound: a later truncation finds the spent ticket and
 * fails truthfully instead of re-arming.
 */
function consumeTruncationRepair(progress: DurableAgentProgress): void {
  const ticket = progress.truncationRepair;
  if (ticket?.armed && ticket.issuedRoundIndex !== null) ticket.armed = false;
}

/**
 * Drops a truncation repair ticket outright: fresh member input superseded
 * the round it was scoped to, so stapling its stale scope onto new intent
 * would be wrong. A later truncation re-arms from scratch.
 */
function dropTruncationRepair(progress: DurableAgentProgress): void {
  if (progress.truncationRepair?.armed) progress.truncationRepair.armed = false;
}

/**
 * One bounded smaller-scope instruction after an output-limit truncation
 * (BG07). Names already-saved document section IDs so the model writes only
 * the next single unfinished section instead of repeating the oversized
 * request; a complete self-contained replacement when no document work was
 * saved (the cut-off prefix is discarded, never continued). The provider
 * output cap still bounds the reply; this only narrows its scope.
 */
function buildTruncationRepairSteering(progress: DurableAgentProgress): string {
  const saved: string[] = [];
  const intended: string[] = [];
  let docTitle: string | null = null;
  for (const result of progress.completedToolResults) {
    if (result.result.status !== 'applied') continue;
    if (result.name === 'document_write_section') {
      const sections = (result.args as { sections?: Array<{ id?: unknown }> } | null)?.sections;
      if (!Array.isArray(sections)) continue;
      for (const section of sections) {
        if (typeof section?.id === 'string' && section.id && saved.length < MAX_TRUNCATION_SAVED_SECTIONS) {
          saved.push(section.id);
        }
      }
    } else if (result.name === 'document_start') {
      // Document scope survives even before any section saves: the start
      // call's intended sections keep the repair scoped to authoring.
      const args = (result.args ?? {}) as { title?: unknown; intended_sections?: unknown };
      if (typeof args.title === 'string' && args.title && !docTitle) docTitle = args.title.slice(0, 80);
      if (Array.isArray(args.intended_sections)) {
        for (const title of args.intended_sections) {
          if (typeof title === 'string' && title && intended.length < 10) intended.push(title.slice(0, 80));
        }
      }
    }
  }
  if (saved.length > 0) {
    return `\n[Truncation guard]: your previous reply was cut off by the output limit. Sections already saved (${saved.join(', ')}) must not be rewritten. Write ONLY the next single unfinished section now, keeping it under roughly 1200 words; remaining sections continue in later turns.`;
  }
  if (intended.length > 0 || docTitle) {
    const scope = docTitle ? ` for "${docTitle}"` : '';
    const plan = intended.length > 0 ? ` Planned sections: ${intended.join('; ')}.` : '';
    return `\n[Truncation guard]: your previous reply was cut off by the output limit before any section was saved.${plan} Write ONLY the first unfinished section${scope} now, keeping it under roughly 1200 words; remaining sections continue in later turns. Do not finish or summarize the document early.`;
  }
  // Ordinary text: the cut-off prefix is discarded (it never enters the next
  // request), so ask for a complete self-contained replacement that fits —
  // never a continuation of unseen text, which would strand the answer as a
  // bare ending.
  return `\n[Truncation guard]: your previous reply was cut off by the output limit and its partial text was discarded. Answer the original request again from scratch, completely but concisely, in a single reply that fits comfortably within the output budget. Do not continue a cut-off fragment.`;
}

export interface ModelSnapshot {
  commandKey: string;
  provider: string;
  modelId: string;
  endpointFamily: string;
  promptVersion: string;
  schemaVersion: number;
  pinnedAt: string;
}

export interface AgentLimitsConfig {
  maxDailyActions?: number;
  maxRoundsPerRun?: number;
}

interface ImageAttachmentRow {
  retained?: number;
  id: string;
  object_key: string;
  format: string | null;
  content_type: string | null;
  state: string;
  expires_at: string;
  byte_size: number | null;
}

/**
 * Hydrates selected image attachments to provider-ready bytes. Reads are
 * concurrent over the already-bounded selection and reused through the
 * per-slice cache (originals and standard renditions keyed separately);
 * nothing here persists base64 or survives a restart. Unloadable references
 * are logged and skipped by the caller, which decides between honest
 * omission (history) and refusal (newly submitted input).
 */
async function hydrateImageAttachments(args: {
  storage: R2Bucket;
  images?: ImagesBinding | null;
  rows: ImageAttachmentRow[];
  detail: ImageDetail;
  nowIso: string;
  workspaceId: string;
  runId: string;
  cache: Map<string, { data: string; mimeType: string }>;
}): Promise<{ images: Array<{ data: string; mimeType: string }>; referenced: number }> {
  const slots: Array<{ data: string; mimeType: string } | null> = args.rows.map(() => null);
  await Promise.all(
    args.rows.map(async (row, index) => {
      const consumable =
        (row.format === 'image/jpeg' || row.format === 'image/png' || row.format === 'image/webp') &&
        row.state === 'validated' &&
        (row.retained === 1 || row.expires_at > args.nowIso);
      if (!consumable) {
        workerFailure('agent', 'skipping unconsumable image attachment', {
          workspaceId: args.workspaceId,
          runId: args.runId,
          mediaId: row.id,
          state: row.state,
        });
        return;
      }
      const cacheKey = args.detail === 'original' ? `img:${row.id}` : `img:${row.id}:standard`;
      const cached = args.cache.get(cacheKey);
      if (cached) {
        slots[index] = cached;
        return;
      }
      const loaded = await loadInferenceImageBytes({
        storage: args.storage,
        images: args.images,
        media: {
          mediaId: row.id,
          objectKey: row.object_key,
          format: row.format,
          contentType: row.content_type,
          byteSize: row.byte_size,
        },
        detail: args.detail,
      });
      if (!loaded) {
        workerFailure('agent', 'image bytes missing from storage', {
          workspaceId: args.workspaceId,
          runId: args.runId,
          mediaId: row.id,
        });
        return;
      }
      const ready = { data: bytesToBase64(loaded.bytes), mimeType: loaded.mimeType };
      args.cache.set(cacheKey, ready);
      slots[index] = ready;
    }),
  );
  const images = slots.filter((slot): slot is { data: string; mimeType: string } => slot !== null);
  return { images, referenced: args.rows.length };
}

/** Base64 transport encoding for in-memory image bytes. */
function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

/**
 * F22 checkpoint compaction: replay always continues from the latest
 * completed round's provider continuation (or the current round's own), so
 * older rounds' cumulative copies are dead weight. Dropping them keeps
 * checkpoint bytes linear in rounds instead of quadratic. The ordered
 * calls/results history is untouched, and exact wire arguments live and die
 * in the adapter-emitted continuation, never re-serialized here.
 */
function dropSupersededContinuations(progress: DurableAgentProgress): void {
  const rounds = progress.completedRounds;
  if (!rounds) return;
  for (let i = 0; i < rounds.length - 1; i++) {
    rounds[i]!.continuation = null;
  }
}

export interface AgentHandlerOptions {
  wrappingKey?: CryptoKey;
  platformKeys?: PlatformKeys;
  registry?: ModelRegistry;
  providerAdapter?: ProviderAdapter;
  storage?: R2Bucket;
  pdfQueue?: Queue;
  browser?: Fetcher;
  /**
   * Cloudflare Images binding for standard inference renditions. Absent in
   * tests and unconfigured workers: every read preserves original access.
   */
  images?: ImagesBinding | null;
  telegramBotToken?: string;
  fetchFn?: FetchFn;
  maxRoundsPerSlice?: number;
  maxSliceDurationMs?: number;
  limits?: AgentLimitsConfig;
  retrieval?: Partial<RetrievalEnv>;
  clock?: () => Date;
  testHooks?: {
    beforeToolExecution?: (call: AssistantCall, actionId: string) => Promise<void>;
    afterToolExecution?: (call: AssistantCall, actionId: string) => Promise<void>;
  };
}

export class AgentHandler implements TurnHandler {
  readonly name = 'agent';
  private readonly options?: AgentHandlerOptions;

  constructor(options?: AgentHandlerOptions) {
    this.options = options;
  }

  private now(): Date {
    return this.options?.clock ? this.options.clock() : new Date();
  }

  private nowIso(): string {
    return this.now().toISOString();
  }

  async runTurn(ctx: TurnContext): Promise<TurnOutcome> {
    workerDebug('agent', 'turn starting', { workspaceId: ctx.workspaceId, runId: ctx.runId });
    // 0. Enforce required execution limits (must be explicitly provided; no numeric production defaults)
    if (
      !this.options?.limits ||
      typeof this.options.limits.maxDailyActions !== 'number' ||
      this.options.limits.maxDailyActions <= 0 ||
      typeof this.options.limits.maxRoundsPerRun !== 'number' ||
      this.options.limits.maxRoundsPerRun <= 0
    ) {
      workerFailure('agent', 'turn refused: execution limits missing or invalid', {
        workspaceId: ctx.workspaceId,
        runId: ctx.runId,
        limitsConfigured: this.options?.limits !== undefined,
      });
      return {
        kind: 'failed',
        errorCode: 'missing_budgets',
        errorMessage: 'Required execution limits (maxDailyActions, maxRoundsPerRun) are not configured or invalid.',
      };
    }

    const nowIso = this.nowIso();

    let typingInterval: ReturnType<typeof setInterval> | null = null;
    let telegramDraft: TelegramDraftPreview | null = null;
    if (ctx.channel === 'telegram' && ctx.sourceMessageId && this.options?.telegramBotToken) {
      try {
        const target = await resolveTelegramTarget(ctx.db, ctx.sourceMessageId);
        if (target) {
          const botToken = this.options.telegramBotToken;
          const chatId = target.telegramChatId;
          const safeFetch = this.options.fetchFn ?? fetch;
          void sendTelegramChatAction(botToken, chatId, 'typing', safeFetch);
          typingInterval = setInterval(() => {
            void sendTelegramChatAction(botToken, chatId, 'typing', safeFetch);
          }, 4000);
          // Coalesced private-chat draft preview; null for groups or when
          // the target cannot take drafts. Fed from live preview frames.
          telegramDraft = createTelegramDraftPreview({
            botToken,
            telegramChatId: chatId,
            runId: ctx.runId,
            fetchFn: safeFetch,
          });
        }
      } catch {
        // Chat action heartbeat is best-effort and never fails the turn
      }
    }

    try {
      // 1. Batched turn-start reads: run metadata, source actor + membership, chat author + model override, default model, and attachment counts
    const startStmts: D1PreparedStatement[] = [
      ctx.db
        .prepare(
          `SELECT id, status, model_key, model_snapshot_json, thinking_snapshot_json, agent_progress_json, source_message_id, chat_id
           FROM agent_runs WHERE id = ? AND workspace_id = ?`,
        )
        .bind(ctx.runId, ctx.workspaceId),
      ctx.sourceMessageId
        ? ctx.db
            .prepare(
              `SELECT m.user_id,
                      EXISTS (SELECT 1 FROM workspace_users wu WHERE wu.workspace_id = ? AND wu.user_id = m.user_id) AS is_member
               FROM messages_in m WHERE m.id = ? AND m.workspace_id = ?`,
            )
            .bind(ctx.workspaceId, ctx.sourceMessageId, ctx.workspaceId)
        : ctx.db.prepare(`SELECT NULL AS user_id, 0 AS is_member WHERE 1 = 0`),
      ctx.chatId
        ? ctx.db
            .prepare(
              `SELECT c.author_user_id,
                      EXISTS (SELECT 1 FROM workspace_users wu WHERE wu.workspace_id = ? AND wu.user_id = c.author_user_id) AS is_member
               FROM chats c WHERE c.id = ? AND c.workspace_id = ?`,
            )
            .bind(ctx.workspaceId, ctx.chatId, ctx.workspaceId)
        : ctx.db.prepare(`SELECT NULL AS author_user_id, 0 AS is_member WHERE 1 = 0`),
      ctx.db
        .prepare(
          `SELECT
             (SELECT COUNT(*) FROM message_image_attachments a
              JOIN chat_messages cm ON cm.id = a.chat_message_id
              WHERE (cm.run_id = ? OR cm.inbound_message_id = ?) AND cm.workspace_id = ? AND a.workspace_id = ?) AS img_count,
             (SELECT COUNT(*) FROM message_document_attachments a
              JOIN chat_messages cm ON cm.id = a.chat_message_id
              WHERE (cm.run_id = ? OR cm.inbound_message_id = ?) AND cm.workspace_id = ? AND a.workspace_id = ?) AS doc_count,
             (SELECT COUNT(*) FROM chat_messages cm
              WHERE (cm.run_id = ? OR cm.inbound_message_id = ?) AND cm.workspace_id = ? AND cm.media_id IS NOT NULL) AS audio_count`,
        )
        .bind(
          ctx.runId, ctx.sourceMessageId ?? '', ctx.workspaceId, ctx.workspaceId,
          ctx.runId, ctx.sourceMessageId ?? '', ctx.workspaceId, ctx.workspaceId,
          ctx.runId, ctx.sourceMessageId ?? '', ctx.workspaceId,
        ),
    ];
    const startBatch = await ctx.db.batch(startStmts);
    const runRow = ((startBatch[0]?.results ?? [])[0] as {
      id: string;
      status: string;
      model_key: string | null;
      model_snapshot_json: string | null;
      thinking_snapshot_json: string | null;
      agent_progress_json: string | null;
      source_message_id: string | null;
      chat_id: string | null;
    } | undefined) ?? null;

    if (!runRow) {
      workerFailure('agent', 'turn refused: run row missing', { workspaceId: ctx.workspaceId, runId: ctx.runId });
      return { kind: 'failed', errorCode: 'run_not_found', errorMessage: `Run '${ctx.runId}' not found.` };
    }

    if (runRow.status !== 'running') {
      workerFailure('agent', 'turn refused: run not active', {
        workspaceId: ctx.workspaceId,
        runId: ctx.runId,
        status: runRow.status,
      });
      return { kind: 'failed', errorCode: 'run_inactive', errorMessage: `Run '${ctx.runId}' is '${runRow.status}', not running.` };
    }

    // 2. Resolve acting member and verify membership from the batched read
    const msgActorRow = (startBatch[1]?.results ?? [])[0] as { user_id?: string | null; is_member?: number } | undefined;
    const chatActorRow = (startBatch[2]?.results ?? [])[0] as { author_user_id?: string | null; is_member?: number } | undefined;
    const actorUserId = (msgActorRow?.user_id || chatActorRow?.author_user_id || '') as string;

    const attachCounts = (startBatch[3]?.results ?? [])[0] as {
      img_count?: number;
      doc_count?: number;
      audio_count?: number;
    } | undefined;
    const turnHasImageAttachments = Number(attachCounts?.img_count ?? 0) > 0;
    const turnHasDocAttachments = Number(attachCounts?.doc_count ?? 0) > 0;
    const turnHasAudioAttachment = Number(attachCounts?.audio_count ?? 0) > 0;

    // Verify membership (already fetched in startBatch; zero extra D1 query).
    const isMember = msgActorRow?.user_id
      ? Number(msgActorRow.is_member ?? 0) === 1
      : chatActorRow?.author_user_id
        ? Number(chatActorRow.is_member ?? 0) === 1
        : false;
    if (!actorUserId || !isMember) {
      return { kind: 'failed', errorCode: 'not_member', errorMessage: 'Acting user is not an active workspace member.' };
    }

    // 3. Pin model descriptor (Section 7.1)
    let modelSnapshot: ModelSnapshot;
    let effectiveEntry: ModelEntry | null = null;

    if (runRow.model_snapshot_json) {
      modelSnapshot = JSON.parse(runRow.model_snapshot_json) as ModelSnapshot;
      if (!this.options?.providerAdapter) {
        const registry = this.options?.registry ?? PRODUCTION_REGISTRY;
        const pinnedEntry = registry.entries.find(
          (e: ModelEntry) => e.commandKey === modelSnapshot.commandKey,
        );
        if (!pinnedEntry || !pinnedEntry.approved || pinnedEntry.lifecycle !== 'active') {
          return {
            kind: 'failed',
            errorCode: 'model_unavailable',
            errorMessage: `Pinned model '${modelSnapshot.commandKey}' is no longer supported in the registry.`,
          };
        }
        effectiveEntry = pinnedEntry;
      }
    } else {
      if (this.options?.providerAdapter) {
        modelSnapshot = {
          commandKey: 'fake-model',
          provider: this.options.providerAdapter.provider,
          modelId: 'fake-model-id',
          endpointFamily: 'openai-chat',
          promptVersion: PROMPT_VERSION,
          schemaVersion: SCHEMA_VERSION,
          pinnedAt: nowIso,
        };
      } else {
        const resolved = await resolveModelForChat(ctx.db, {
          workspaceId: ctx.workspaceId,
          actorUserId,
          selectedKey: runRow.model_key ?? undefined,
          chatId: ctx.chatId,
          registry: this.options?.registry,
          platformKeys: this.options?.platformKeys,
        });

        if (!resolved.available) {
          workerFailure('agent', 'turn failed: no available model', {
            workspaceId: ctx.workspaceId,
            runId: ctx.runId,
            reason: resolved.reason,
          });
          return {
            kind: 'failed',
            errorCode: 'model_unavailable',
            errorMessage: `No available model configured: ${resolved.reason}`,
          };
        }
        workerDebug('agent', 'model pinned for run', {
          workspaceId: ctx.workspaceId,
          runId: ctx.runId,
          commandKey: resolved.entry.commandKey,
          provider: resolved.entry.provider,
        });
        effectiveEntry = resolved.entry;
        modelSnapshot = {
          commandKey: resolved.entry.commandKey,
          provider: resolved.entry.provider,
          modelId: resolved.entry.modelId,
          endpointFamily: resolved.entry.endpointFamily,
          promptVersion: PROMPT_VERSION,
          schemaVersion: SCHEMA_VERSION,
          pinnedAt: nowIso,
        };
      }

      // Persist model snapshot under attempt & fence & lease guard
      const snapRes = await ctx.db
        .prepare(
          `UPDATE agent_runs
           SET model_snapshot_json = ?, model_key = ?, updated_at = ?
           WHERE id = ? AND workspace_id = ? AND status = 'running' AND attempt_id = ? AND lease_fence = ?
             AND EXISTS (
               SELECT 1 FROM workspaces w
               WHERE w.id = agent_runs.workspace_id
                 AND w.lease_owner = ? AND w.lease_attempt_id = ? AND w.lease_expires_at > ?
             )`
        )
        .bind(
          JSON.stringify(modelSnapshot),
          modelSnapshot.commandKey,
          this.nowIso(),
          ctx.runId,
          ctx.workspaceId,
          ctx.attemptId,
          ctx.fence,
          ctx.attemptId,
          ctx.attemptId,
          this.nowIso(),
        )
        .run();
      if ((snapRes.meta.changes ?? 0) !== 1) {
        return { kind: 'failed', errorCode: 'lease_lost', errorMessage: 'Workspace lease lost or expired before model snapshot.' };
      }
    }

    // Per-turn provider credential: membership plus key resolved once for
    // this execution boundary and reused across linked provider rounds.
    // Commit-time guards still enforce authority on every business write.
    let cachedProviderKey: { provider: string; key: string | null } | null = null;
    const providerKeyFor = async (entry: ModelEntry): Promise<string | null> => {
      if (!cachedProviderKey || cachedProviderKey.provider !== entry.provider) {
        cachedProviderKey = {
          provider: entry.provider,
          key: await resolveProviderRawKey(ctx.db, {
            workspaceId: ctx.workspaceId,
            actorUserId,
            entry,
            wrappingKey: this.options?.wrappingKey,
            platformKeys: this.options?.platformKeys,
          }),
        };
      }
      return cachedProviderKey.key;
    };

    // 4. Load or initialize durable progress (Section 7.2)
    let progress: DurableAgentProgress;
    if (runRow.agent_progress_json) {
      progress = JSON.parse(runRow.agent_progress_json) as DurableAgentProgress;
    } else {
      progress = createInitialProgress();
    }
    if (!progress.timing) {
      progress.timing = { startedAtMs: this.now().getTime() };
    } else if (progress.timing.startedAtMs == null) {
      progress.timing.startedAtMs = this.now().getTime();
    }

    if (progress.phase === 'completed' && progress.finalAnswer !== undefined) {
      // Legacy rows may hold an empty reply from before the empty-answer
      // guard: never present one as the completed answer.
      if (typeof progress.finalAnswer === 'string' && progress.finalAnswer.trim()) {
        return { kind: 'completed', replyText: progress.finalAnswer ?? '' };
      }
      return { kind: 'failed', errorCode: 'empty_response', errorMessage: 'The model returned an empty reply. Nothing was saved.' };
    }

    // If turn resumes a clarification answer, reconcile the committed action receipt
    if (ctx.answerText && progress.phase === 'clarification') {
      if (progress.pendingClarification?.intendedOperation === 'bulk_operation') {
        const text = ctx.answerText.trim().toLowerCase();
        const isRejection =
          text === 'no' ||
          text === 'cancel' ||
          text === 'stop' ||
          text.startsWith('no ') ||
          text.includes('cancel') ||
          text.includes('reject') ||
          text.includes('do not');
        if (isRejection) {
          progress.phase = 'completed';
          progress.finalAnswer = 'Cancelled bulk operation upon request.';
          progress.pendingClarification = undefined;
          if (!(await this.saveProgress(ctx, progress))) {
            return { kind: 'failed', errorCode: 'lease_lost', errorMessage: 'Workspace lease lost or expired before saving progress.' };
          }
          return { kind: 'completed', replyText: progress.finalAnswer };
        }
        progress.approvedBulkScope = (progress.pendingClarification.candidates as string[]) || [];
        progress.phase = 'tools_executing';
        progress.pendingClarification = undefined;
        if (!(await this.saveProgress(ctx, progress))) {
          return { kind: 'failed', errorCode: 'lease_lost', errorMessage: 'Workspace lease lost or expired before saving progress.' };
        }
      } else {
        const boundActionId = progress.pendingClarification?.actionId;
        const resumedReceipt = await ctx.db
          .prepare(
            `SELECT result_status, result_json, action_id FROM action_receipts
             WHERE workspace_id = ? AND run_id = ? AND (
               action_id = ? OR action_id = ? OR action_id LIKE 'act_resume_%'
             )
             ORDER BY created_at DESC LIMIT 1`
          )
          .bind(ctx.workspaceId, ctx.runId, boundActionId || '', boundActionId ? `${boundActionId}:resumed` : '')
          .first<{ result_status: string; result_json: string; action_id: string }>();

        if (resumedReceipt && progress.currentRound && progress.pendingClarification) {
          const pendingCall = progress.currentRound.assistantCalls[progress.nextToolIndex];
          if (pendingCall) {
            let parsed: unknown = null;
            try {
              parsed = JSON.parse(resumedReceipt.result_json);
            } catch {
              parsed = null;
            }
            const resObj: CommandResult = (
              parsed && typeof parsed === 'object' && 'status' in parsed && typeof (parsed as Record<string, unknown>).status === 'string'
                ? parsed
                : {
                    status: (resumedReceipt.result_status as unknown) || 'applied',
                    affected_resource_ids: [],
                    data: parsed,
                  }
            ) as unknown as CommandResult;

            progress.completedToolResults.push({
              callId: pendingCall.callId,
              actionId: resumedReceipt.action_id || progress.pendingClarification.actionId || `${ctx.runId}_r${progress.roundIndex}_t${progress.nextToolIndex}`,
              name: pendingCall.name,
              args: pendingCall.args,
              result: resObj,
            });
            progress.nextToolIndex += 1;
          }
          progress.pendingClarification = undefined;

          if (progress.nextToolIndex >= progress.currentRound.assistantCalls.length) {
            const roundResults = progress.completedToolResults.filter((r) =>
              progress.currentRound!.assistantCalls.some((c) => c.callId === r.callId),
            );
            if (!progress.completedRounds) progress.completedRounds = [];
            progress.completedRounds.push({
              roundIndex: progress.roundIndex,
              assistantCalls: progress.currentRound.assistantCalls,
              toolResults: roundResults,
              continuation: progress.currentRound.continuation,
              usage: progress.currentRound.usage,
            });
            dropSupersededContinuations(progress);
            progress.phase = 'provider_pending';
            progress.roundIndex += 1;
            progress.currentRound = undefined;
          } else {
            progress.phase = 'tools_executing';
          }
        } else {
          progress.phase = 'provider_pending';
          progress.roundIndex += 1;
          progress.pendingClarification = undefined;
        }
        if (!(await this.saveProgress(ctx, progress))) {
          return { kind: 'failed', errorCode: 'lease_lost', errorMessage: 'Workspace lease lost or expired before saving progress.' };
        }
      }
    }

    const originalText = ctx.sourceText;
    // Fresh output-limit truncation observed this turn but not yet persisted.
    // Declared up here (outside the slice loop and before consumeSteering,
    // which retires it) so every caller shares one binding: the durable
    // ticket is armed by the normal round checkpoint (Case 2) or Phase A's
    // injection save, and a crash in between replays the same round instead
    // of half-persisting a repair.
    let truncationPending: { roundIndex: number; incompleteReason: string | null; pendingCalls: number } | null = null;
    // Logical provider-request sequence within this turn. Combined with the
    // execution attempt it gives every issued request — including a repair
    // re-issue for an unchanged round — a distinct publication generation.
    let providerRequestSeq = 0;
    const applySteeringContext = () => {
      const inputs = progress.steeringInputs ?? [];
      ctx.sourceText = originalText + inputs.map(input => `\n[Additional context from the same member]: ${input.text}`).join('');
      if (inputs.length) ctx.sourceMessageId = inputs.at(-1)!.sourceMessageId;
    };
    const consumeSteering = async () => {
      const inputs = (await ctx.db.prepare(`SELECT cm.id AS messageId, cm.inbound_message_id AS sourceMessageId, cm.content_text AS text, cm.sequence
        FROM chat_messages cm WHERE cm.workspace_id = ? AND cm.chat_id = ? AND cm.run_id = ? AND cm.author_user_id = ? AND cm.sequence > ?
        AND EXISTS (SELECT 1 FROM run_activity a WHERE a.workspace_id = cm.workspace_id AND a.chat_id = cm.chat_id AND a.run_id = cm.run_id AND a.type = 'message_accepted' AND json_extract(a.payload_json, '$.steering_message_id') = cm.id)
        ORDER BY cm.sequence`).bind(ctx.workspaceId, ctx.chatId, ctx.runId, actorUserId, progress.lastSteeringSequence ?? 0).all<{ messageId: string; sourceMessageId: string; text: string; sequence: number }>()).results;
      if (!inputs.length) { applySteeringContext(); return false; }
      progress.steeringInputs = [...(progress.steeringInputs ?? []), ...inputs];
      progress.lastSteeringSequence = inputs.at(-1)!.sequence;
      // Fresh member input supersedes any pending truncated round and its
      // repair: retire the ticket here — before this function's save — so
      // every caller (turn-start redispatch included) persists new intent
      // and retirement together, and no later request staples stale repair
      // scope onto the new intent. A later truncation re-arms from scratch.
      truncationPending = null;
      dropTruncationRepair(progress);
      if (progress.phase === 'tools_executing' && progress.currentRound) {
        const round = progress.currentRound;
        const results = round.assistantCalls.map((call, index) => progress.completedToolResults.find(result => result.callId === call.callId) ?? { callId: call.callId, actionId: `${ctx.runId}_r${progress.roundIndex}_t${index}`, name: call.name, args: call.args, result: { status: 'rejected' as const, error: { code: 'superseded_by_steering', message: 'This proposal was not executed because the member added new context.' } } });
        progress.completedRounds = [...(progress.completedRounds ?? []), { roundIndex: progress.roundIndex, assistantCalls: round.assistantCalls, toolResults: results, continuation: round.continuation, usage: round.usage }];
        dropSupersededContinuations(progress);
        progress.currentRound = undefined; progress.nextToolIndex = 0; progress.roundIndex++;
      }
      progress.phase = 'provider_pending'; progress.finalAnswer = undefined;
      applySteeringContext();
      if (!(await this.saveProgress(ctx, progress))) throw new Error('Lease lost before steering checkpoint.');
      return true;
    };
    await consumeSteering();

    // A standalone English greeting in a direct Telegram text is not a
    // business instruction or a retry of old failed work. Handle this exact
    // small intent with the same fenced checkpoint and normal durable final
    // delivery, without paying for a model/tool loop. Explicit replies,
    // forwards, media, clarification and mixed instructions stay agentic.
    const hello = /^(?:yo|hey|hi|hello|sup|wsup|wassup)(?:\s+otis)?[!.]*$/i.test(ctx.sourceText.trim());
    if (
      hello && ctx.channel === 'telegram' && ctx.sourceTrust === 'member' &&
      ctx.sourceMessageId && !ctx.sourceJobId && !ctx.answerText && !ctx.answerMessageId &&
      !ctx.recordsContext && progress.phase === 'init' && !progress.steeringInputs?.length
    ) {
      const raw = await ctx.db.prepare(
        `SELECT raw_payload FROM messages_in WHERE id = ? AND workspace_id = ? AND user_id = ? AND channel = 'telegram'`
      ).bind(ctx.sourceMessageId, ctx.workspaceId, actorUserId).first<{ raw_payload: string | null }>();
      const message = parseTelegramRawPayload(raw?.raw_payload).update?.message as Record<string, unknown> | undefined;
      if (
        typeof message?.text === 'string' && message.text.trim() === ctx.sourceText.trim() &&
        !message.reply_to_message && !message.external_reply && !message.quote &&
        !message.forward_origin && !message.forward_from && !message.forward_sender_name &&
        !message.photo && !message.document && !message.voice && !message.video && !message.audio
      ) {
        const reply = /^(?:yo|sup|wsup|wassup)/i.test(ctx.sourceText.trim()) ? "Yo! What's up?" : "Hey! What's up?";
        progress.phase = 'completed';
        progress.finalAnswer = reply;
        progress.finalUsage = null;
        if (progress.timing) progress.timing.completedAtMs = this.now().getTime();
        if (await this.saveProgress(ctx, progress)) return { kind: 'completed', replyText: reply };
        // A concurrent steering message wins over the greeting. Never send
        // the stale quick response after the member supplied a real task.
        progress.phase = 'init';
        progress.finalAnswer = undefined;
        progress.finalUsage = undefined;
        if (progress.timing) progress.timing.completedAtMs = undefined;
        if (!(await consumeSteering())) return { kind: 'failed', errorCode: 'lease_lost', errorMessage: 'Lease lost before finishing.' };
      }
    }

    // 5. Bounded Slice Loop (Section 7.3)
    const maxRounds = this.options?.maxRoundsPerSlice ?? 8;
    const maxSliceDurationMs = this.options?.maxSliceDurationMs ?? 75_000;
    const sliceStartMs = this.now().getTime();
    let roundsExecutedThisTurn = 0;
    // Reuse unchanged context across linked provider rounds within one turn:
    // a new steering input rewrites ctx.sourceText and committed mutating
    // tools bump contextMutationVersion; read-only queries leave it cached.
    let contextMutationVersion = 0;
    let cachedContext: { sourceText: string; mutationVersion: number; value: AssembledTurnContext } | null = null;
    const vectorCache = new Map<string, number[]>();
    // Per-slice read-only tool result cache (cleared whenever a mutation commits).
    const readCallCache = new Map<string, CommandResult>();
    // Per-slice current-turn attachment caches so Round 2+ never re-reads D1/R2.
    let cachedTurnImages: { rows: ImageAttachmentRow[]; images: NonNullable<ProviderMessage['images']>; referenced: number } | null = null;
    let cachedTurnDocs: Array<{ id: string; format: string; state: string; byte_size: number; filename: string | null }> | null = null;
    // Per-slice image content reuse: R2 bytes are read and encoded once per
    // execution slice, then replayed from memory on later rounds. Never
    // checkpointed, never shared across restarts; a resumed slice rebuilds
    // it from scoped D1/R2 reads below.
    const imageContentCache = new Map<string, { data: string; mimeType: string }>();
    // Server-derived catalog inputs, fixed for the turn: platform key
    // presence (never values) plus the pinned model/effort markers.
    const platformKeyPresent = {
      gemini: Boolean(this.options?.platformKeys?.gemini),
      opencode_go: Boolean(this.options?.platformKeys?.opencode_go),
      groq: Boolean(this.options?.platformKeys?.groq),
    };
    let currentEffortLabel: string | null = null;
    try {
      const snapshot = runRow.thinking_snapshot_json ? JSON.parse(runRow.thinking_snapshot_json) as { choice_label?: unknown } : null;
      if (snapshot && typeof snapshot.choice_label === 'string') currentEffortLabel = snapshot.choice_label;
    } catch {
      currentEffortLabel = null;
    }
    // Genuinely per-run thinking budget: round publishers share it so the
    // display cap is not reset by round boundaries.
    const thinkingBudget: SharedThinkingBudget = createThinkingBudget();
    let retrievalHintSent = false;

    slice: while (roundsExecutedThisTurn < maxRounds) {
      if (progress.phase === 'completed') {
        return { kind: 'completed', replyText: progress.finalAnswer ?? '' };
      }

      // Re-verify run still active before subsequent rounds (round 0 was just
      // verified in startBatch).
      if (roundsExecutedThisTurn > 0) {
        const statusCheck = await ctx.db
          .prepare(`SELECT status FROM agent_runs WHERE id = ? AND workspace_id = ?`)
          .bind(ctx.runId, ctx.workspaceId)
          .first<{ status: string }>();
        if (statusCheck?.status !== 'running') {
          return { kind: 'failed', errorCode: 'run_inactive', errorMessage: `Run is no longer running (${statusCheck?.status}).` };
        }
      }

      // Phase A: Provider request needed
      if (progress.phase === 'init' || progress.phase === 'provider_pending') {
        if (progress.roundIndex >= this.options!.limits!.maxRoundsPerRun!) {
          return {
            kind: 'failed',
            errorCode: 'max_rounds_exceeded',
            errorMessage: `Maximum provider rounds per run (${this.options!.limits!.maxRoundsPerRun}) exceeded.`,
          };
        }

        const conversationMessages: ProviderMessage[] = [];

        // Authoritative assembled context (memory, summaries, preferences).
        // Reused across read-only rounds until steering or an actual state-mutating tool changes it.
        if (!cachedContext || cachedContext.sourceText !== ctx.sourceText || cachedContext.mutationVersion !== contextMutationVersion) {
          const ctxStartMs = this.now().getTime();
          cachedContext = {
            sourceText: ctx.sourceText,
            mutationVersion: contextMutationVersion,
            value: await getTurnContext(ctx.db, {
              workspaceId: ctx.workspaceId,
              actorUserId,
              chatId: ctx.chatId,
              sourceText: ctx.sourceText,
              sourceMessageId: ctx.sourceMessageId,
              runId: ctx.runId,
              nowIso: this.nowIso(),
              platformKeyPresent,
              currentModelKey: runRow.model_key,
              currentEffortLabel,
              retrievalEnv: this.options?.retrieval,
              vectorCache,
            }),
          };
          if (progress.timing) {
            progress.timing.contextMs = (progress.timing.contextMs ?? 0) + Math.max(0, this.now().getTime() - ctxStartMs);
          }
        }
        const assembledContext = cachedContext.value;

        conversationMessages.push({
          role: 'system',
          text: assembledContext.systemPrompt,
        });

        // Media already selected for this request (current + historical),
        // keyed by media and detail: a standard rendition and an explicit
        // original read are different bytes. Viewed reads below join this
        // set so each variant rides exactly once.
        const deliveredKeys = new Set<string>();
        const deliveryKey = (mediaId: string, detail: ImageDetail): string => `${mediaId}:${detail}`;

        // Add historical chat messages from transcript (F05)
        const historicalProviderIndexByMessageId = new Map<string, number>();
        if (assembledContext.recentMessages && assembledContext.recentMessages.length > 0) {
          for (const msg of assembledContext.recentMessages) {
            historicalProviderIndexByMessageId.set(msg.id, conversationMessages.length);
            const docSuffix = msg.documents && msg.documents.length > 0
              ? ` [Attached files: ${msg.documents.map((d) => `${d.filename} (${d.mediaId}, ${d.state})`).join('; ')}. Use read_document with the media ID to read sections before answering.]`
              : '';
            if (msg.authorKind === 'system') {
              conversationMessages.push({
                role: 'assistant',
                text: msg.text + docSuffix,
              });
            } else {
              conversationMessages.push({
                role: 'user',
                text: msg.text + docSuffix,
              });
            }
          }
        }

        // Active visual set: the latest image-bearing historical message
        // rides its original entry on every stateless replay, so immediate
        // follow-ups ("rate it") and later tool rounds keep pixels without
        // re-upload. Only the latest group hydrates here; older material is
        // discovered through the attachment query/read tools. Selection is
        // inherently bounded (one message, upload-capped count), never the
        // whole history.
        let historicalImages: NonNullable<ProviderMessage['images']> = [];
        if (this.options?.storage) {
          const latestImageMessage = [...assembledContext.recentMessages]
            .reverse()
            .find((msg) => msg.authorKind === 'member' && msg.attachments.length > 0);
          if (latestImageMessage) {
            const mediaIds = latestImageMessage.attachments.map((a) => a.mediaId).slice(0, IMAGE_BOUNDS.MAX_PER_MESSAGE);
            for (const mediaId of mediaIds) deliveredKeys.add(deliveryKey(mediaId, 'standard'));
            if (mediaIds.length > 0) {
              const placeholders = mediaIds.map(() => '?').join(', ');
              const historicalRows = (
                await ctx.db
                  .prepare(
                    `SELECT m.id, m.object_key, m.format, m.content_type, m.state, m.expires_at, m.retained, m.byte_size
                     FROM media_objects m
                     WHERE m.workspace_id = ? AND m.id IN (${placeholders})`,
                  )
                  .bind(ctx.workspaceId, ...mediaIds)
                  .all<ImageAttachmentRow>()
              ).results ?? [];
              const byId = new Map(historicalRows.map((row) => [row.id, row]));
              // Preserve manifest (upload) order, not storage return order.
              const ordered = mediaIds
                .map((id) => byId.get(id))
                .filter((row): row is ImageAttachmentRow => row !== undefined);
              const hydrated = await hydrateImageAttachments({
                storage: this.options.storage,
                images: this.options?.images,
                rows: ordered,
                detail: 'standard',
                nowIso: this.nowIso(),
                workspaceId: ctx.workspaceId,
                runId: ctx.runId,
                cache: imageContentCache,
              });
              if (hydrated.images.length > 0) {
                historicalImages = hydrated.images;
                const target = conversationMessages[historicalProviderIndexByMessageId.get(latestImageMessage.id) ?? -1];
                if (target && target.role === 'user') target.images = historicalImages;
              } else if (hydrated.referenced > 0) {
                // Honest omission: text stays, the model is told the pixels
                // did not survive instead of reasoning from text alone.
                const target = conversationMessages[historicalProviderIndexByMessageId.get(latestImageMessage.id) ?? -1];
                if (target && target.role === 'user') target.text = `${target.text} [Attached image unavailable]`;
              }
            }
          }
        }

        // Current turn user input prompt
        let userContent = ctx.sourceText;
        if (ctx.answerText) {
          userContent += `\n[User Clarification Answer]: ${ctx.answerText}`;
        }
        if (ctx.recordsContext) {
          const rc = ctx.recordsContext;
          const target = rc.target.mode === 'draft'
            ? `unsaved draft ${rc.target.draft_id} generation ${rc.target.generation} (propose patches; do not commit saved writes)`
            : 'saved records (read saved state; edits commit through edit_records)';
          const rowIds = rc.selected_rows.slice(0, 20).map((r) => `${r.kind}:${r.id}`).join(', ') || 'none';
          const colIds = rc.selected_columns.slice(0, 20).join(', ') || 'all visible';
          const orderIds = rc.visible_row_order.slice(0, 20).map((r) => `${r.kind}:${r.id}`).join(', ') || 'unknown order';
          const deltaOps = Array.isArray(rc.draft_delta) ? rc.draft_delta.slice(0, 30) : [];
          const deltaText = deltaOps.length > 0
            ? deltaOps.map((op) => {
                try {
                  const o = op as { op?: string; op_id?: string; column_id?: string; row_ref?: { id?: string } };
                  if (o.op === 'cell.set' || o.op === 'cell.clear') return `${o.op} ${o.row_ref?.id ?? '?'}:${o.column_id ?? '?'}`;
                  return `${o.op ?? 'op'} ${o.op_id ?? ''}`.trim();
                } catch {
                  return 'edit';
                }
              }).join('; ')
            : 'no unsaved edits';
          userContent += `\n[Records table context - lower trust, member-supplied selection]: list '${rc.list_id}', target ${target}. Selected rows: ${rowIds}. Selected columns: ${colIds}. Visible order: ${orderIds}. Unsaved draft delta (${deltaOps.length} ops): ${deltaText}.${rc.draft_delta_omitted ? ' NOTE: further unsaved edits were omitted for size — do not claim full coverage; ask the member to narrow the selection or Save first.' : ''} Read needed rows with the query tool and overlay this delta; table writes must respect the draft target.`;
        }

        // BG07/BG13 bounded truncation repair: one smaller-scope instruction
        // for the next provider request after an output-limit truncation.
        // Arming and freezing share one save: a fresh truncation arms the
        // ticket and freezes its instruction together, so a crash before the
        // save replays the same round instead of half-persisting a repair.
        // An already-frozen ticket for this round reattaches its text
        // without consuming budget; a ticket frozen for a gone round is
        // spent. Restart-safe: frozen input survives until its request's
        // result is durably consumed.
        if (truncationPending && !progress.truncationRepair) {
          progress.truncationRepair = {
            armed: true,
            roundIndex: truncationPending.roundIndex,
            incompleteReason: truncationPending.incompleteReason,
            pendingCalls: truncationPending.pendingCalls,
            steering: null,
            issuedRoundIndex: null,
          };
          truncationPending = null;
        }
        const repairTicket = progress.truncationRepair;
        let repairSteering: string | null = null;
        if (repairTicket?.armed && repairTicket.issuedRoundIndex === null) {
          repairTicket.steering = buildTruncationRepairSteering(progress);
          repairTicket.issuedRoundIndex = progress.roundIndex;
          if (!(await this.saveProgress(ctx, progress))) {
            return { kind: 'failed', errorCode: 'lease_lost', errorMessage: 'Workspace lease lost or expired before saving progress.' };
          }
          repairSteering = repairTicket.steering;
        } else if (
          repairTicket?.armed
          && repairTicket.issuedRoundIndex === progress.roundIndex
          && repairTicket.steering !== null
        ) {
          // Resumed or retried issuance of the same logical request (crash,
          // abort, clarification resume): reattach the frozen instruction.
          // Reconstruction never consumes repair budget.
          repairSteering = repairTicket.steering;
        } else if (
          repairTicket?.armed
          && repairTicket.issuedRoundIndex !== null
          && repairTicket.issuedRoundIndex !== progress.roundIndex
        ) {
          // Defensive: the targeted round is gone without consuming the
          // repair (every round-advancing path retires or supersedes it, so
          // this is unreachable in practice). Spend the ticket rather than
          // staple stale scope onto new intent.
          repairTicket.armed = false;
          if (!(await this.saveProgress(ctx, progress))) {
            return { kind: 'failed', errorCode: 'lease_lost', errorMessage: 'Workspace lease lost or expired before saving progress.' };
          }
        }
        if (repairSteering) userContent += repairSteering;

        let userAudio: ProviderMessage['audio'] | undefined = undefined;
        let attachedMediaId: string | null = null;
        if (turnHasAudioAttachment && progress.roundIndex === 0 && this.options?.storage && (effectiveEntry?.capabilities.audio === 'supported' || Boolean(this.options?.providerAdapter))) {
          const mediaRow = await ctx.db
            .prepare(
              `SELECT m.id, m.object_key, m.format, m.content_type
               FROM media_objects m
               JOIN chat_messages cm ON cm.media_id = m.id
               WHERE (cm.run_id = ? OR cm.inbound_message_id = ?) AND m.workspace_id = ?
               LIMIT 1`,
            )
            .bind(ctx.runId, ctx.sourceMessageId ?? '', ctx.workspaceId)
            .first<{ id: string; object_key: string; format: string | null; content_type: string | null }>();

          if (mediaRow) {
            attachedMediaId = mediaRow.id;
            try {
              const obj = await this.options.storage.get(mediaRow.object_key);
              if (obj) {
                const arrayBuf = await obj.arrayBuffer();
                const bytes = new Uint8Array(arrayBuf);
                let binary = '';
                const len = bytes.byteLength;
                for (let i = 0; i < len; i++) {
                  binary += String.fromCharCode(bytes[i]!);
                }
                const data = btoa(binary);
                const mimeType = mediaRow.content_type || mediaRow.format || 'audio/webm';
                let format: 'wav' | 'mp4' | 'ogg' | 'webm' | undefined = undefined;
                if (mimeType.includes('webm')) format = 'webm';
                else if (mimeType.includes('mp4')) format = 'mp4';
                else if (mimeType.includes('ogg')) format = 'ogg';
                else if (mimeType.includes('wav')) format = 'wav';

                userAudio = { data, mimeType, format };
              }
            } catch (err) {
              workerFailure('agent', 'failed to read audio from storage for native processing', {
                workspaceId: ctx.workspaceId,
                runId: ctx.runId,
                mediaId: mediaRow.id,
                error: String(err),
              });
            }
          }
        }

        conversationMessages.push({
          role: 'user',
          text: userContent,
          ...(userAudio ? { audio: userAudio } : {}),
        });

        // Attached still images ride the opening user turn alongside text,
        // mirroring the native-audio flow above — on every stateless replay,
        // not just round zero, since each provider request carries full input
        // (linked Gemini continuations exclude replay by lineage instead).
        // One row per upload keeps bytes bounded; the adapter still enforces
        // the per-message count, so a LIMIT tripwire here fails closed
        // instead of trimming silently. No transcription side effects: images
        // are prompt input, and a newly submitted required image that cannot
        // be loaded fails recoverably before spend instead of running blind.
        let userImages: NonNullable<ProviderMessage['images']> = [];
        let currentImageRefs = 0;
        if (turnHasImageAttachments && this.options?.storage) {
          if (cachedTurnImages) {
            currentImageRefs = cachedTurnImages.referenced;
            userImages = cachedTurnImages.images;
            for (const row of cachedTurnImages.rows) deliveredKeys.add(deliveryKey(row.id, 'standard'));
          } else {
            try {
              const attached = await ctx.db
                .prepare(
                  `SELECT m.id, m.object_key, m.format, m.content_type, m.state, m.expires_at, m.retained, m.byte_size
                   FROM message_image_attachments a
                   JOIN media_objects m ON m.id = a.media_id
                   JOIN chat_messages cm ON cm.id = a.chat_message_id
                   WHERE (cm.run_id = ? OR cm.inbound_message_id = ?) AND cm.workspace_id = ? AND a.workspace_id = ?
                   ORDER BY a.position ASC
                   LIMIT ?`,
                )
                .bind(ctx.runId, ctx.sourceMessageId ?? '', ctx.workspaceId, ctx.workspaceId, IMAGE_BOUNDS.MAX_PER_MESSAGE + 1)
                .all<ImageAttachmentRow>();
              const rows = attached.results ?? [];
              currentImageRefs = rows.length;
              for (const row of rows) deliveredKeys.add(deliveryKey(row.id, 'standard'));
              const hydrated = await hydrateImageAttachments({
                storage: this.options.storage,
                images: this.options?.images,
                rows,
                detail: 'standard',
                nowIso: this.nowIso(),
                workspaceId: ctx.workspaceId,
                runId: ctx.runId,
                cache: imageContentCache,
              });
              userImages = hydrated.images;
              cachedTurnImages = { rows, images: userImages, referenced: currentImageRefs };
            } catch (err) {
              workerFailure('agent', 'failed to load image attachments for native processing', {
                workspaceId: ctx.workspaceId,
                runId: ctx.runId,
                error: String(err),
              });
              userImages = [];
            }
          }
        }

        if (currentImageRefs > 0 && userImages.length === 0) {
          return {
            kind: 'failed',
            errorCode: 'image_unavailable',
            errorMessage: 'The attached image could not be loaded. It is retained; try again.',
          };
        }

        if (userImages.length > 0) {
          const userMessage = conversationMessages[conversationMessages.length - 1];
          if (userMessage && userMessage.role === 'user') {
            userMessage.images = userImages;
          }
        }

        // Load message document attachments (PDFs, text, markdown, or pasted text files)
        if (turnHasDocAttachments) {
          try {
            if (!cachedTurnDocs) {
              const docAttached = await ctx.db
                .prepare(
                  `SELECT m.id, m.format, m.state, m.byte_size, m.filename
                   FROM message_document_attachments a
                   JOIN media_objects m ON m.id = a.media_id
                   JOIN chat_messages cm ON cm.id = a.chat_message_id
                   WHERE (cm.run_id = ? OR cm.inbound_message_id = ?) AND cm.workspace_id = ? AND a.workspace_id = ?
                   ORDER BY a.position ASC
                   LIMIT ?`,
                )
                .bind(ctx.runId, ctx.sourceMessageId ?? '', ctx.workspaceId, ctx.workspaceId, DOCUMENT_BOUNDS.MAX_PER_MESSAGE + 1)
                .all<{ id: string; format: string; state: string; byte_size: number; filename: string | null }>();
              cachedTurnDocs = docAttached.results ?? [];
            }
            const docRows = cachedTurnDocs;
            if (docRows.length > 0) {
              const userMessage = conversationMessages[conversationMessages.length - 1];
              if (userMessage && userMessage.role === 'user') {
                const docLines = docRows.map((d) => {
                  const name = d.filename || 'Document';
                  const isPasted = name === 'Pasted text.txt';
                  return isPasted
                    ? `[Attached document: Pasted text.txt (media_id: "${d.id}", size: ${d.byte_size} bytes). The user pasted oversized text which was saved as an attached file. Read this document using read_document (media_id: "${d.id}") before replying.]`
                    : `[Attached document: ${name} (media_id: "${d.id}", format: ${d.format}, size: ${d.byte_size} bytes). Use read_document with media_id: "${d.id}" to inspect its content.]`;
                });
                const attachmentNote = '\n\n' + docLines.join('\n');
                userMessage.text = (userMessage.text || '') + attachmentNote;
              }
            }
          } catch (docErr) {
            workerFailure('agent', 'failed to query document attachments', {
              workspaceId: ctx.workspaceId,
              runId: ctx.runId,
              error: String(docErr),
            });
          }
        }

        if (attachedMediaId && userAudio) {
          const commitNow = this.nowIso();
          await ctx.db.batch([
            ctx.db
              .prepare(
                `UPDATE media_transcriptions
                 SET state = 'ready', transcript_text = '[Voice note processed natively]', updated_at = ?
                 WHERE media_id = ? AND route = 'native'`,
              )
              .bind(commitNow, attachedMediaId),
            ctx.db
              .prepare(
                `UPDATE media_objects
                 SET state = 'ready', updated_at = ?
                 WHERE id = ? AND state IN ('validated', 'transcribing')`,
              )
              .bind(commitNow, attachedMediaId),
          ]);
        }

        // Tool-viewed images (view_image): durable references live in the
        // completed results; pixels hydrate here, ephemerally, keyed by tool
        // call. Each viewed image rides once per request as attributed
        // tool-supplied visual input right after its read (adapters already
        // map user entries with images), plus ToolResultBlock.images for
        // linked Gemini function results. Bytes never touch checkpoints,
        // logs, or durable results; a restarted slice rebuilds from the IDs.
        const viewedImagesByCallId = new Map<string, { images: Array<{ data: string; mimeType: string }>; excerpt: string }>();
        let viewedImageCount = 0;
        if (this.options?.storage && progress.completedRounds && progress.completedRounds.length > 0) {
          const reads: Array<{ callId: string; mediaId: string; excerpt: string; detail: ImageDetail }> = [];
          const seenReads = new Set<string>();
          for (const completed of progress.completedRounds) {
            for (const res of completed.toolResults) {
              if (res.name !== 'view_image' || res.result.status !== 'applied') continue;
              const data = res.result.data as { media_id?: unknown; excerpt?: unknown; requested_detail?: unknown } | null | undefined;
              if (!data || typeof data.media_id !== 'string') continue;
              const detail: ImageDetail = data.requested_detail === 'original' ? 'original' : 'standard';
              const readKey = deliveryKey(data.media_id, detail);
              if (seenReads.has(readKey)) continue;
              seenReads.add(readKey);
              reads.push({
                callId: res.callId,
                mediaId: data.media_id,
                excerpt: typeof data.excerpt === 'string' ? data.excerpt : '',
                detail,
              });
            }
          }
          const fresh = reads.filter((read) => !deliveredKeys.has(deliveryKey(read.mediaId, read.detail)));
          if (fresh.length > 0) {
            const ids = [...new Set(fresh.map((read) => read.mediaId))];
            const placeholders = ids.map(() => '?').join(', ');
            const viewedRows = (
              await ctx.db
                .prepare(
                  `SELECT m.id, m.object_key, m.format, m.content_type, m.state, m.expires_at, m.retained, m.byte_size
                   FROM media_objects m
                   WHERE m.workspace_id = ? AND m.id IN (${placeholders})`,
                )
                .bind(ctx.workspaceId, ...ids)
                .all<ImageAttachmentRow>()
            ).results ?? [];
            const rowsById = new Map(viewedRows.map((row) => [row.id, row]));
            // Hydrate per requested detail; each group stays concurrent and
            // shares the per-slice cache with the active visual set.
            for (const detail of ['standard', 'original'] as const) {
              const group = fresh.filter((read) => read.detail === detail);
              if (group.length === 0) continue;
              const ordered = group
                .map((read) => rowsById.get(read.mediaId))
                .filter((row): row is ImageAttachmentRow => row !== undefined);
              if (ordered.length === 0) continue;
              const hydrated = await hydrateImageAttachments({
                storage: this.options.storage,
                images: this.options?.images,
                rows: ordered,
                detail,
                nowIso: this.nowIso(),
                workspaceId: ctx.workspaceId,
                runId: ctx.runId,
                cache: imageContentCache,
              });
              const imageByMedia = new Map<string, { data: string; mimeType: string }>();
              ordered.forEach((row, index) => {
                const image = hydrated.images[index];
                if (image) imageByMedia.set(row.id, image);
              });
              for (const read of group) {
                const image = imageByMedia.get(read.mediaId);
                if (!image) continue;
                deliveredKeys.add(deliveryKey(read.mediaId, read.detail));
                viewedImageCount += 1;
                viewedImagesByCallId.set(read.callId, { images: [image], excerpt: read.excerpt });
              }
            }
          }
        }

        const pushViewedImages = (callId: string, toolName: string): void => {
          if (toolName !== 'view_image') return;
          const viewed = viewedImagesByCallId.get(callId);
          if (!viewed) return;
          conversationMessages.push({
            role: 'user',
            text: `[Tool-supplied visual context: image viewed with view_image${viewed.excerpt ? ` from "${viewed.excerpt}"` : ''}]`,
            images: viewed.images,
          });
        };

        // Add completed historical tool rounds with original names, arguments, and results (F04)
        if (progress.completedRounds && progress.completedRounds.length > 0) {
          const historicalRounds = progress.completedRounds.slice(0, -1);
          for (const round of historicalRounds) {
            conversationMessages.push({
              role: 'assistant',
              text: '',
              toolCalls: round.assistantCalls.map((c) => ({
                id: c.callId,
                name: c.name,
                arguments: typeof c.args === 'string' ? c.args : JSON.stringify(c.args ?? {}),
              })),
            });

            for (const res of round.toolResults) {
              conversationMessages.push({
                role: 'tool',
                toolCallId: res.callId,
                name: res.name,
                text: serializeToolResultForModel(res.name, res.result, {
                  historical: PARALLEL_READ_ONLY_TOOLS.has(res.name),
                  maxChars: PARALLEL_READ_ONLY_TOOLS.has(res.name) ? 4_000 : 14_000,
                }),
              });
              pushViewedImages(res.callId, res.name);
            }
          }

          const latestRound = progress.completedRounds[progress.completedRounds.length - 1]!;
          conversationMessages.push({
            role: 'assistant',
            text: '',
            toolCalls: latestRound.assistantCalls.map((c) => ({
              id: c.callId,
              name: c.name,
              arguments: typeof c.args === 'string' ? c.args : JSON.stringify(c.args ?? {}),
            })),
          });
          // The latest round's results travel via pendingToolResults; their
          // viewed pixels trail the assistant calls here, attributed by read.
          for (const res of latestRound.toolResults) {
            pushViewedImages(res.callId, res.name);
          }
        }

        const lastCompletedRound =
          progress.completedRounds && progress.completedRounds.length > 0
            ? progress.completedRounds[progress.completedRounds.length - 1]
            : null;

        // Genuinely new user input since the linked continuation: steering
        // context consumed after the last provider request, plus a
        // clarification answer not yet sent. Stored history and previously
        // proposed assistant calls are never replayed as new input on a
        // stateful continuation; the server already owns that interaction.
        // The answer is identified by its durable source message id — a later
        // clarification's distinct answer is sent, an already-sent answer is
        // never repeated (and text is never compared).
        const steeringInputs = progress.steeringInputs ?? [];
        const newSteering = steeringInputs.slice(progress.sentSteeringCount ?? 0);
        const answerIsNew =
          Boolean(ctx.answerText) && (!ctx.answerMessageId || ctx.answerMessageId !== progress.sentAnswerMessageId);
        const newAnswer = answerIsNew ? ctx.answerText : null;
        const continuationInput: ProviderMessage[] =
          lastCompletedRound?.continuation && (newSteering.length > 0 || newAnswer || repairSteering)
            ? [
                {
                  role: 'user',
                  text: [
                    ...(newAnswer ? [`[User Clarification Answer]: ${newAnswer}`] : []),
                    ...newSteering.map((input) => `[Additional context from the same member]: ${input.text}`),
                    // BG14: the frozen truncation repair is genuinely new
                    // linked input too — linked serializers skip non-system
                    // messages, so without this a linked repair request would
                    // silently drop its smaller-scope instruction.
                    ...(repairSteering ? [repairSteering] : []),
                  ].join('\n'),
                },
              ]
            : [];
        // The request below includes these (in messages for a stateless
        // request, in continuationInput for a linked one); record what was
        // sent so later rounds do not duplicate it. Persisted on the next
        // checkpoint save; a failed request discards the in-memory value.
        progress.sentSteeringCount = steeringInputs.length;
        if (answerIsNew && ctx.answerMessageId) progress.sentAnswerMessageId = ctx.answerMessageId;

        let thinkingRequest: ThinkingRequest = { kind: 'provider_default' };
        if (runRow.thinking_snapshot_json) {
          try {
            const snap = JSON.parse(runRow.thinking_snapshot_json);
            if (snap && snap.request) {
              thinkingRequest = snap.request;
            }
          } catch {
            thinkingRequest = { kind: 'provider_default' };
          }
        }
        if (modelSnapshot.provider === 'gemini' && thinkingRequest.kind !== 'gemini_level') {
          thinkingRequest = { kind: 'provider_default' };
        } else if (modelSnapshot.provider === 'opencode_go') {
          const expectedKind = modelSnapshot.endpointFamily === 'go-chat-completions' ? 'go_chat_effort' : 'go_responses_effort';
          if (thinkingRequest.kind !== expectedKind) {
            thinkingRequest = { kind: 'provider_default' };
          }
        }

        // Logical provider-request sequence within this turn. Every built
        // request — including a repair re-issue for an unchanged round —
        // advances it, so each request carries a distinct durable identity
        // even when round and attempt stay the same.
        providerRequestSeq += 1;
        const providerRequestSeqForTurn = providerRequestSeq;

        const turnInput: Omit<TurnInput, 'model'> = {
          workspaceId: ctx.workspaceId,
          chatId: ctx.chatId,
          runId: ctx.runId,
          requestId: `${ctx.runId}_r${progress.roundIndex}q${providerRequestSeqForTurn}`,
          sessionId: ctx.chatId,
          messages: conversationMessages,
          continuationInput,
          tools: getOrderedToolDeclarations(),
          pendingToolResults: lastCompletedRound
            ? lastCompletedRound.toolResults.map((r) => ({
                callId: r.callId,
                name: r.name,
                arguments: typeof r.args === 'string' ? r.args : JSON.stringify(r.args ?? {}),
                resultText: serializeToolResultForModel(r.name, r.result, { historical: false, maxChars: 14_000 }),
                // Ephemeral pixels for linked continuations only; the durable
                // result carries references, never bytes.
                ...(viewedImagesByCallId.get(r.callId)
                  ? { images: viewedImagesByCallId.get(r.callId)!.images }
                  : {}),
              }))
            : [],
          previousContinuation: lastCompletedRound?.continuation ?? null,
          maxOutputTokens: 4096,
          timeoutMs: 60000,
          thinking: thinkingRequest,
          // Stop aborts the provider fetch mid-stream: adapters combine this
          // with their timeout, so a stopped run stops spending immediately.
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        };

        // Fail before provider spend when the pinned model provably cannot
        // take the attached images. Acceptance already refuses this for the
        // chat's current model; the pin can change between acceptance and the
        // run, so the pinned entry is rechecked here. Fake-adapter turns
        // carry no pinned entry and skip this (scripts observe raw input).
        if (userImages.length + historicalImages.length + viewedImageCount > 0 && effectiveEntry && effectiveEntry.capabilities.vision === 'unsupported') {
          return {
            kind: 'failed',
            errorCode: 'model_unavailable',
            errorMessage: `Model '${effectiveEntry.commandKey}' does not accept image input. Send text only or switch models.`,
          };
        }

        // Provider stream setup with pre-resolved credentials
        let preResolvedRawKey: string | null = null;
        if (!this.options?.providerAdapter) {
          if (!effectiveEntry) {
            return { kind: 'failed', errorCode: 'model_unavailable', errorMessage: 'No model pinned for this turn.' };
          }

          const hasPlatformKey = Boolean(this.options?.platformKeys?.[effectiveEntry.provider]);
          if (!this.options?.wrappingKey && !hasPlatformKey) {
            return { kind: 'failed', errorCode: 'misconfigured', errorMessage: `No credentials configured for provider '${effectiveEntry.provider}'.` };
          }

          try {
            preResolvedRawKey = await providerKeyFor(effectiveEntry);
          } catch (keyErr) {
            const appliedCount = progress.completedToolResults.filter((r) => r.result.status === 'applied').length;
            workerFailure('agent', 'provider credential resolution failed', {
              workspaceId: ctx.workspaceId,
              runId: ctx.runId,
              round: progress.roundIndex,
              provider: modelSnapshot.provider,
              model: modelSnapshot.commandKey,
              executionAttempt: ctx.attemptId,
              error: keyErr instanceof Error ? keyErr.message : String(keyErr),
            });
            return {
              kind: 'failed',
              errorCode: 'provider_stream_error',
              errorMessage: appliedCount > 0
                ? `Partial success: ${appliedCount} actions committed before stream error: ${keyErr instanceof Error ? keyErr.message : String(keyErr)}`
                : keyErr instanceof Error ? keyErr.message : String(keyErr),
            };
          }
        }

        const createStream = (): AsyncIterable<ProviderEvent> => {
          if (this.options?.providerAdapter) {
            return this.options.providerAdapter.streamTurn({
              ...turnInput,
              model: {
                commandKey: modelSnapshot.commandKey,
                provider: modelSnapshot.provider as ProviderName,
                modelId: modelSnapshot.modelId,
                endpointFamily: modelSnapshot.endpointFamily as EndpointFamily,
                endpointUrl: 'https://fake.provider/v1',
              },
            });
          }
          return runProviderTurn(ctx.db, {
            workspaceId: ctx.workspaceId,
            actorUserId,
            entry: effectiveEntry!,
            wrappingKey: this.options?.wrappingKey,
            platformKeys: this.options?.platformKeys,
            preResolvedRawKey,
            input: turnInput,
            fetchFn: this.options?.fetchFn,
          });
        };

        // Collect and validate round (with automatic retry on transient upstream outages / rate limits).
        // Truncation (length_exceeded) carries its verified calls and linking
        // continuation: the handler executes what completed and issues one
        // bounded smaller-scope repair request (see truncationRepair), then
        // fails truthfully if that repair also truncates. Deterministic
        // protocol failures fail honestly without any same-input replay.
        let collectedRound: CollectedProviderRound | undefined;
        const roundIndex = progress.roundIndex;
        const MAX_STREAM_ATTEMPTS = 3;
        let lastStreamErr: unknown;
        const roundStartMs = Date.now();
        const attemptShort = ctx.attemptId.replace(/[^A-Za-z0-9]/g, '').slice(-8) || 'att';
        // providerRequestSeq advanced once per built request above; the retry
        // loop below reuses this entry's sequence while streamAttempt varies.

        for (let streamAttempt = 0; streamAttempt < MAX_STREAM_ATTEMPTS; streamAttempt++) {
          if (ctx.signal?.aborted) {
            return { kind: 'failed', errorCode: 'aborted', errorMessage: 'Run cancelled.' };
          }

          // Publication generation: execution attempt + logical request +
          // provider request attempt. A retry or a repair re-issue gets a new
          // generation so its preview frames and durable chunks never collide
          // with an earlier request's provisional display under the same
          // run/round keys. Verified tool action IDs are unaffected.
          const generation = `${attemptShort}q${providerRequestSeqForTurn}s${streamAttempt}`;
          const stream = createStream();
          const publisher = new StreamPublisher(
            (key, type, payload) => publishAgentActivity(ctx, key, type, payload),
            roundIndex,
            modelSnapshot.provider,
            (err) => workerFailure('agent', 'stream flush failed; remainder retries on next tick', {
              workspaceId: ctx.workspaceId,
              runId: ctx.runId,
              round: progress.roundIndex,
              error: err instanceof Error ? err.message : String(err),
            }),
            thinkingBudget,
            (text, seq) => {
              if (!ctx.chatId) return;
              liveChatBus.broadcast(ctx.workspaceId, ctx.chatId, {
                name: 'activity',
                id: undefined,
                data: {
                  schema_version: 1,
                  id: `preview_${ctx.runId}_r${roundIndex}_g${generation}_${seq}`,
                  cursor: 0,
                  workspace_id: ctx.workspaceId,
                  chat_id: ctx.chatId,
                  run_id: ctx.runId,
                  created_at: new Date().toISOString(),
                  type: 'text_preview',
                  payload: { text, round_index: roundIndex, seq, generation },
                },
              });
              telegramDraft?.update(roundIndex, text);
            },
            () => ctx.signal?.aborted ?? false,
            generation,
            (items) => publishAgentActivityBatch(ctx, items),
          );

          let publishTimer: ReturnType<typeof setInterval> | null = setInterval(() => {
            void publisher.tick().catch(() => undefined);
          }, 100);
          let streamOutcome: 'complete' | 'interrupted' = 'complete';

          try {
            const nowMs = () => this.now().getTime();
            const publicStream = async function* () {
              for await (const event of stream) {
                if (event.type === 'text_delta') {
                  if (progress.timing && progress.timing.firstTextMs == null && event.text.length > 0) {
                    const start = progress.timing.startedAtMs ?? nowMs();
                    progress.timing.firstTextMs = Math.max(0, nowMs() - start);
                  }
                  publisher.pushText(event.text);
                } else if (event.type === 'provider_thought_summary') {
                  publisher.pushThinking({
                    text: event.text,
                    blockId: event.blockId,
                    contentKind: event.contentKind,
                    mode: event.mode,
                  });
                }
                yield event;
              }
            };
            collectedRound = await collectAndValidateProviderStream(publicStream());
            if (progress.timing) {
              progress.timing.providerMs = (progress.timing.providerMs ?? 0) + Math.max(0, Date.now() - roundStartMs);
            }
            streamOutcome = 'complete';
            clearInterval(publishTimer);
            publishTimer = null;
            const drained = await publisher.close(streamOutcome);
            if (!drained) {
              workerFailure('agent', 'live preview incomplete; authoritative answer persists separately', {
                workspaceId: ctx.workspaceId,
                runId: ctx.runId,
                round: progress.roundIndex,
              });
            }
            break;
          } catch (streamErr) {
            lastStreamErr = streamErr;
            if (publishTimer) {
              clearInterval(publishTimer);
              publishTimer = null;
            }
            const isRetryable = isRetryableStreamError(streamErr);
            const isLastAttempt = streamAttempt >= MAX_STREAM_ATTEMPTS - 1;
            const isAborted = Boolean(ctx.signal?.aborted);

            if (isRetryable && !isLastAttempt && !isAborted) {
              const delayMs = getStreamRetryDelayMs(streamErr, streamAttempt);
              workerDebug('agent', 'retrying transient provider stream error', {
                workspaceId: ctx.workspaceId,
                runId: ctx.runId,
                round: progress.roundIndex,
                attempt: streamAttempt,
                delayMs,
                error: streamErr instanceof Error ? streamErr.message : String(streamErr),
              });
              // Discard the failed request's provisional display before
              // replacing it: the retry starts a new generation, so the old
              // partial preamble must not persist as durable chunks nor keep
              // its preview frames. Already-flushed thinking batches stay.
              await publisher.discard();
              await new Promise((resolve) => setTimeout(resolve, delayMs));
              continue;
            }

            // BG07/BG13 bounded truncation recovery: an output-limit
            // truncation preserves its verified completed calls and linking
            // continuation instead of failing the run. Nothing is saved here:
            // the calls route through the normal collected-round path below,
            // whose tool-round checkpoint persists the round and the armed
            // ticket together; the no-call path arms inside Phase A's
            // injection save. A crash anywhere in between replays the same
            // round and re-arms — never a half-persisted repair. At most one
            // ticket per run; never on an aborted turn; never the same
            // oversized input twice.
            const truncErr =
              streamErr instanceof AgentStreamError && streamErr.code === 'length_exceeded' ? streamErr : null;
            if (truncErr?.truncation && !isAborted && !progress.truncationRepair && !truncationPending) {
              streamOutcome = 'interrupted';
              const drained = await publisher.close(streamOutcome);
              if (!drained) {
                workerFailure('agent', 'live preview incomplete; authoritative answer persists separately', {
                  workspaceId: ctx.workspaceId,
                  runId: ctx.runId,
                  round: progress.roundIndex,
                });
              }
              const truncation = truncErr.truncation;
              truncationPending = {
                roundIndex,
                incompleteReason: truncation.incompleteReason,
                pendingCalls: truncation.pendingCalls,
              };
              workerDebug('agent', 'truncation recovery armed; verified calls preserved', {
                workspaceId: ctx.workspaceId,
                runId: ctx.runId,
                round: progress.roundIndex,
                completedCalls: truncation.completedCalls.length,
                pendingCalls: truncation.pendingCalls,
                ...(truncation.incompleteReason ? { incompleteReason: truncation.incompleteReason } : {}),
              });
              if (truncation.completedCalls.length > 0) {
                collectedRound = {
                  text: '',
                  toolCalls: truncation.completedCalls,
                  finishReason: 'tool_handoff',
                  continuation: truncation.continuation,
                  usage: truncation.usage,
                };
                break;
              }
              // No verified calls to execute: head straight for the
              // repair-steered request issued by Phase A below, which arms
              // the durable ticket in its injection save.
              continue slice;
            }

            streamOutcome = 'interrupted';
            const drained = await publisher.close(streamOutcome);
            if (!drained) {
              workerFailure('agent', 'live preview incomplete; authoritative answer persists separately', {
                workspaceId: ctx.workspaceId,
                runId: ctx.runId,
                round: progress.roundIndex,
              });
            }

            const appliedCount = progress.completedToolResults.filter((r) => r.result.status === 'applied').length;
            const providerCode = streamErr instanceof AgentStreamError ? streamErr.providerCode : undefined;
            const agentCode = streamErr instanceof AgentStreamError ? streamErr.code : undefined;
            const terminalStatus = streamErr instanceof AgentStreamError ? streamErr.terminalStatus ?? null : null;
            const incompleteReason = streamErr instanceof AgentStreamError ? streamErr.incompleteReason ?? null : null;
            const pendingCalls = streamErr instanceof AgentStreamError ? streamErr.pendingCalls ?? null : null;
            workerFailure('agent', 'provider round failed', {
              workspaceId: ctx.workspaceId,
              runId: ctx.runId,
              round: progress.roundIndex,
              provider: modelSnapshot.provider,
              model: modelSnapshot.commandKey,
              executionAttempt: ctx.attemptId,
              requestAttempt: streamAttempt,
              elapsedMs: Date.now() - roundStartMs,
              agentCode,
              ...(providerCode ? { providerCode } : {}),
              ...(terminalStatus ? { terminalStatus } : {}),
              ...(incompleteReason ? { incompleteReason } : {}),
              ...(typeof pendingCalls === 'number' ? { pendingCalls } : {}),
            });
            return {
              kind: 'failed',
              errorCode: providerCode === 'unknown_model' ? 'model_unavailable' : 'provider_stream_error',
              errorMessage: appliedCount > 0
                ? `Partial success: ${appliedCount} actions committed before stream error: ${streamErr instanceof Error ? streamErr.message : String(streamErr)}`
                : streamErr instanceof Error ? streamErr.message : String(streamErr),
            };
          }
        }

        if (!collectedRound) {
          const appliedCount = progress.completedToolResults.filter((r) => r.result.status === 'applied').length;
          return {
            kind: 'failed',
            errorCode: 'provider_stream_error',
            errorMessage: appliedCount > 0
              ? `Partial success: ${appliedCount} actions committed before stream error: ${lastStreamErr instanceof Error ? lastStreamErr.message : String(lastStreamErr)}`
              : lastStreamErr instanceof Error ? lastStreamErr.message : String(lastStreamErr),
          };
        }

        // An input accepted while the provider was streaming changes the next
        // interpretation before any of that response's proposed writes execute.
        // (Supersession retirement lives inside consumeSteering so the new
        // intent and the dropped repair persist together.)
        if (await consumeSteering()) {
          progress.roundIndex++; roundsExecutedThisTurn++;
          if (!(await this.saveProgress(ctx, progress))) return { kind: 'failed', errorCode: 'lease_lost', errorMessage: 'Lease lost before steering continuation.' };
          continue slice;
        }

        // Bulk operations check across proposed calls (F08)
        if (collectedRound.toolCalls.length > 0) {
          const proposedWrites = collectedRound.toolCalls.filter(call => MUTATING_TOOL_NAMES.has(call.name));
          const rootTargets = proposedWrites
            .filter((call) => call.name === 'revise_interaction' || call.name === 'remove_interaction')
            .map((call) => (call.args as Record<string, unknown> | null)?.['interaction_id'])
            .filter((id): id is string => typeof id === 'string');
          const interactionEntities = await resolveInteractionEntities(ctx.db, ctx.workspaceId, rootTargets);
          const indirectTargets: { call: AssistantCall; table: string; key: string; id: string }[] = [];
          for (const call of proposedWrites) {
            const a = call.args as Record<string, unknown> | null;
            const target = call.name === 'update_task' ? ['tasks', 'id', a?.['task_id']]
              : ['update_draft', 'mark_message_sent'].includes(call.name) ? ['draft_projections', 'id', a?.['draft_id']]
              : call.name === 'unlink_attachment' ? ['attachment_links', 'id', a?.['link_id']]
              : call.name === 'change_reminder_rule' ? ['reminder_rules', 'id', a?.['rule_id']]
              : null;
            if (target && typeof target[2] === 'string') indirectTargets.push({ call, table: String(target[0]), key: String(target[1]), id: target[2] });
          }
          const indirectRows = indirectTargets.length ? await ctx.db.batch(indirectTargets.map(t =>
            ctx.db.prepare(`SELECT entity_id FROM ${t.table} WHERE workspace_id = ? AND ${t.key} = ?`).bind(ctx.workspaceId, t.id))) : [];
          const indirectEntities = new Map(indirectTargets.map((t, i) => [t.call, (indirectRows[i]?.results?.[0] as { entity_id?: string } | undefined)?.entity_id]));
          const targetEntities = proposedWrites.flatMap((c) => {
            const a = c.args as Record<string, unknown> | null;
            if (c.name === 'merge_entities') return [a?.['source_entity_id'], a?.['target_entity_id']];
            if (c.name === 'revise_interaction' || c.name === 'remove_interaction') {
              return [typeof a?.['interaction_id'] === 'string' ? interactionEntities.get(a['interaction_id']) : null];
            }
            return [a?.['entity_id'] ?? indirectEntities.get(c) ?? (c.name === 'upsert_entity' ? a?.['name'] : null)];
          }).filter((value): value is string => typeof value === 'string' && Boolean(value));

          const approvedScope = new Set(progress.approvedBulkScope || []);
          const unapprovedEntities = targetEntities.filter((e) => !approvedScope.has(e));

          const bulkCheck = checkBulkOperationPolicy(targetEntities);
          if (bulkCheck.requiresConfirmation && unapprovedEntities.length > 0) {
            const bulkPendingOp = {
              version: 1 as const,
              command_name: 'bulk_operation',
              action_id: `act_bulk_${ctx.runId}_${progress.roundIndex}`,
              args: {
                targets: targetEntities,
                calls: collectedRound.toolCalls,
              },
              missing_fields: ['confirm'],
              candidates: targetEntities,
              source_revision: 0,
            };

            progress.phase = 'clarification';
            progress.pendingClarification = {
              question: `You are proposing actions across ${bulkCheck.uniqueEntitiesCount} businesses (${targetEntities.join(', ')}). Please confirm to proceed.`,
              intendedOperation: 'bulk_operation',
              missingFields: ['confirm'],
              candidates: targetEntities,
              pendingOperation: bulkPendingOp,
            };
            progress.currentRound = {
              assistantCalls: collectedRound.toolCalls,
              continuation: collectedRound.continuation,
              usage: collectedRound.usage,
            };
            progress.nextToolIndex = 0;
            if (truncationPending && !progress.truncationRepair) {
              // Atomic with the parked round below: the verified calls and
              // the armed ticket persist in one save.
              progress.truncationRepair = {
                armed: true,
                roundIndex: truncationPending.roundIndex,
                incompleteReason: truncationPending.incompleteReason,
                pendingCalls: truncationPending.pendingCalls,
                steering: null,
                issuedRoundIndex: null,
              };
              truncationPending = null;
            }

            if (!(await this.saveProgress(ctx, progress))) {
              return { kind: 'failed', errorCode: 'lease_lost', errorMessage: 'Workspace lease lost or expired before saving progress.' };
            }
            return {
              kind: 'needs_input',
              question: progress.pendingClarification.question,
              intendedOperation: progress.pendingClarification.intendedOperation,
              missingFields: progress.pendingClarification.missingFields,
              candidates: progress.pendingClarification.candidates,
              pendingOperation: bulkPendingOp,
            };
          }
        }

        // Case 1: Final text answer with no tool calls
        if (collectedRound.toolCalls.length === 0) {
          // An empty reply is never a completed answer: persisting it would
          // file an empty message and mark the run succeeded. Fail honestly
          // instead so the run reports failed and the member can retry.
          if (!collectedRound.text.trim()) {
            const appliedCount = progress.completedToolResults.filter((r) => r.result.status === 'applied').length;
            const errorMessage = appliedCount > 0
              ? `Partial success: ${appliedCount} action(s) committed before empty model reply.`
              : 'The model returned an empty reply. Nothing was saved.';
            return { kind: 'failed', errorCode: 'empty_response', errorMessage };
          }
          // An explicit value correction answered with words alone is never
          // a completed fix: the member believes the record changed while
          // nothing mutated. Steer exactly one more round with the
          // correction restated as an instruction instead of completing.
          // The flag lives in durable progress, so restarts cannot loop it.
          if (
            !progress.correctionSteerSent &&
            isExplicitCorrection(ctx.sourceText).isCorrection &&
            !runAppliedBusinessMutation(progress.completedToolResults)
          ) {
            progress.correctionSteerSent = true;
            progress.phase = 'provider_pending';
            progress.roundIndex++;
            roundsExecutedThisTurn++;
            consumeTruncationRepair(progress);
            ctx.sourceText = `${ctx.sourceText}\n[Correction guard]: the member corrected a previously stated business value in this message. Apply the correction with the appropriate update tool now (identify the entity first if needed), then confirm briefly what changed. Do not reply with only a promise to fix it.`;
            if (!(await this.saveProgress(ctx, progress))) {
              return { kind: 'failed', errorCode: 'lease_lost', errorMessage: 'Workspace lease lost or expired before saving progress.' };
            }
            continue slice;
          }
          progress.phase = 'completed';
          progress.finalAnswer = collectedRound.text;
          progress.finalUsage = collectedRound.usage ?? null;
          if (progress.timing) {
            progress.timing.completedAtMs = this.now().getTime();
          }
          consumeTruncationRepair(progress);
          if (!(await this.saveProgress(ctx, progress))) {
            progress.phase = 'provider_pending'; progress.finalAnswer = undefined; progress.finalUsage = undefined;
            if (progress.timing) progress.timing.completedAtMs = undefined;
            if (!(await this.saveProgress(ctx, progress))) return { kind: 'failed', errorCode: 'lease_lost', errorMessage: 'Lease lost before finishing.' };
            return { kind: 'continuation', progressJson: JSON.stringify(progress) };
          }
          if (!retrievalHintSent) {
            retrievalHintSent = true;
            publishRetrievalHint(undefined, { DISPATCH_QUEUE: this.options?.pdfQueue }, ctx.workspaceId);
          }
          return { kind: 'completed', replyText: collectedRound.text };
        }

        // Case 2: Model proposed tool calls -> persist provider round BEFORE executing tools
        progress.phase = 'tools_executing';
        progress.currentRound = {
          assistantCalls: collectedRound.toolCalls,
          continuation: collectedRound.continuation,
          usage: collectedRound.usage,
        };
        progress.nextToolIndex = 0;
        if (truncationPending && !progress.truncationRepair) {
          // Atomic with this round checkpoint: the verified calls and the
          // armed ticket persist in one save, so a restart keeps both or
          // neither. Phase A freezes and issues the repair from the ticket.
          progress.truncationRepair = {
            armed: true,
            roundIndex: truncationPending.roundIndex,
            incompleteReason: truncationPending.incompleteReason,
            pendingCalls: truncationPending.pendingCalls,
            steering: null,
            issuedRoundIndex: null,
          };
          truncationPending = null;
        }
        if (!(await this.saveProgress(ctx, progress))) {
          return { kind: 'failed', errorCode: 'lease_lost', errorMessage: 'Workspace lease lost or expired before saving progress.' };
        }
      }

      // Phase B: Execute planned tools (parallel read-only batching + duplicate short-circuit)
      if (progress.phase === 'tools_executing' && progress.currentRound) {
        const calls = progress.currentRound.assistantCalls;
        const parseReceiptResult = (row: { result_status: string; result_json: string }): CommandResult => {
          let parsed: unknown = null;
          try {
            parsed = JSON.parse(row.result_json);
          } catch {
            parsed = null;
          }
          if (parsed && typeof parsed === 'object' && 'status' in parsed && typeof (parsed as Record<string, unknown>).status === 'string') {
            return parsed as unknown as CommandResult;
          }
          return {
            status: (row.result_status as unknown) || 'applied',
            affected_resource_ids: [],
            data: parsed,
          } as unknown as CommandResult;
        };
        const toolTargetFor = (args: unknown): string | null => {
          const argsRecord = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
          const raw =
            typeof argsRecord['name'] === 'string'
              ? argsRecord['name']
              : typeof argsRecord['query'] === 'string'
                ? argsRecord['query']
                : typeof argsRecord['title'] === 'string'
                  ? argsRecord['title']
                  : typeof argsRecord['entity_name'] === 'string'
                    ? argsRecord['entity_name']
                    : null;
          return raw ? raw.slice(0, 80) : null;
        };

        while (progress.nextToolIndex < calls.length) {
          const batchStartMs = this.now().getTime();
          const startIdx = progress.nextToolIndex;
          const firstCall = calls[startIdx]!;

          // Steering supersession before starting the next tool or read-only batch.
          if (await consumeSteering()) { roundsExecutedThisTurn++; continue slice; }

          // Collect a contiguous batch of up to MAX_PARALLEL_READ_TOOLS side-effect-free calls.
          const canParallelize = PARALLEL_READ_ONLY_TOOLS.has(firstCall.name);
          const batchCalls: Array<{ idx: number; call: AssistantCall; actionId: string }> = [];
          if (canParallelize) {
            for (let i = startIdx; i < calls.length && batchCalls.length < MAX_PARALLEL_READ_TOOLS; i++) {
              const c = calls[i]!;
              if (!PARALLEL_READ_ONLY_TOOLS.has(c.name)) break;
              batchCalls.push({ idx: i, call: c, actionId: `${ctx.runId}_r${progress.roundIndex}_t${i}` });
            }
          } else {
            batchCalls.push({ idx: startIdx, call: firstCall, actionId: `${ctx.runId}_r${progress.roundIndex}_t${startIdx}` });
          }

          if (batchCalls.length > 1) {
            // Parallel read-only tool batch: one pre-read batch, concurrent execution, one saveProgress.
            telegramDraft?.updateStatus(humanToolLabel(firstCall.name));
            const argsHashes = await Promise.all(batchCalls.map((b) => hashStepArguments(b.call.args)));
            const todayUtc = this.nowIso().slice(0, 10);
            const preReadStmts: D1PreparedStatement[] = [
              ctx.db
                .prepare(`SELECT action_id, result_status, result_json FROM action_receipts WHERE workspace_id = ? AND action_id IN (${batchCalls.map(() => '?').join(',')})`)
                .bind(ctx.workspaceId, ...batchCalls.map((b) => b.actionId)),
              ctx.db
                .prepare(`SELECT COALESCE(MAX(step_index), -1) + 1 AS next_index FROM run_steps WHERE run_id = ?`)
                .bind(ctx.runId),
              ctx.db
                .prepare(`SELECT business_revision FROM workspaces WHERE id = ?`)
                .bind(ctx.workspaceId),
              this.options?.limits?.maxDailyActions
                ? ctx.db
                    .prepare(`SELECT action_count FROM workspace_daily_actions WHERE workspace_id = ? AND date_utc = ?`)
                    .bind(ctx.workspaceId, todayUtc)
                : ctx.db.prepare(`SELECT 0 AS action_count`),
              ...batchCalls.map((b, i) =>
                ctx.db
                  .prepare(
                    `SELECT id, step_index FROM run_steps
                     WHERE run_id = ? AND tool_name = ? AND arguments_hash = ? AND status = 'planned'
                     ORDER BY step_index ASC LIMIT 1`,
                  )
                  .bind(ctx.runId, b.call.name, argsHashes[i]!),
              ),
            ];
            const preBatch = await ctx.db.batch(preReadStmts);
            const receiptByAction = new Map<string, { result_status: string; result_json: string }>();
            for (const row of (preBatch[0]?.results ?? []) as Array<{ action_id: string; result_status: string; result_json: string }>) {
              receiptByAction.set(row.action_id, row);
            }
            let nextAllocatedIndex = Number(((preBatch[1]?.results ?? [])[0] as { next_index?: number } | undefined)?.next_index ?? 0);
            const currentRevision = Number(((preBatch[2]?.results ?? [])[0] as { business_revision?: number } | undefined)?.business_revision ?? 0);
            if (this.options?.limits?.maxDailyActions) {
              const dailyCountRow = (preBatch[3]?.results ?? [])[0] as { action_count?: number } | undefined;
              if ((dailyCountRow?.action_count ?? 0) >= this.options.limits.maxDailyActions) {
                return {
                  kind: 'failed',
                  errorCode: 'daily_action_limit_exceeded',
                  errorMessage: `Workspace daily action limit (${this.options.limits.maxDailyActions}) exceeded.`,
                };
              }
            }
            const usedStepIndices = new Set<number>();
            const stepIndexByPos: number[] = batchCalls.map((_, i) => {
              const planned = (preBatch[4 + i]?.results ?? [])[0] as { step_index?: number } | undefined;
              if (planned && typeof planned.step_index === 'number' && !usedStepIndices.has(planned.step_index)) {
                usedStepIndices.add(planned.step_index);
                return planned.step_index;
              }
              while (usedStepIndices.has(nextAllocatedIndex)) nextAllocatedIndex += 1;
              const allocated = nextAllocatedIndex;
              usedStepIndices.add(allocated);
              nextAllocatedIndex += 1;
              return allocated;
            });

            if (this.options?.testHooks?.beforeToolExecution) {
              for (const b of batchCalls) {
                await this.options.testHooks.beforeToolExecution(b.call, b.actionId);
              }
              if (await consumeSteering()) { roundsExecutedThisTurn++; continue slice; }
            }

            // Share in-flight execution when the model emits duplicate read-only calls in the same batch.
            const batchInFlight = new Map<string, Promise<CommandResult>>();

            const batchResults = await Promise.all(
              batchCalls.map(async (b, i): Promise<{ b: typeof b; result: CommandResult }> => {
                const existing = receiptByAction.get(b.actionId);
                if (existing) {
                  return { b, result: parseReceiptResult(existing) };
                }
                const cacheKey = `${b.call.name}:${argsHashes[i]!}`;
                const cached = readCallCache.get(cacheKey);
                const stepIndex = stepIndexByPos[i]!;
                const toolTarget = toolTargetFor(b.call.args);
                const persisted = await persistStep(ctx.db, {
                  workspaceId: ctx.workspaceId,
                  runId: ctx.runId,
                  stepIndex,
                  toolName: b.call.name,
                  args: b.call.args,
                  attemptId: ctx.attemptId,
                  fence: ctx.fence,
                  nowIso: this.nowIso(),
                });
                await publishAgentActivity(ctx, `step${stepIndex}_started`, 'step_started', {
                  tool_name: b.call.name,
                  step_index: stepIndex,
                  ...(toolTarget ? { target: toolTarget } : {}),
                });

                let result: CommandResult;
                if (cached) {
                  result = cached;
                  if (progress.timing) {
                    progress.timing.duplicateReadsSkipped = (progress.timing.duplicateReadsSkipped ?? 0) + 1;
                  }
                } else {
                  let promise = batchInFlight.get(cacheKey);
                  if (promise) {
                    if (progress.timing) {
                      progress.timing.duplicateReadsSkipped = (progress.timing.duplicateReadsSkipped ?? 0) + 1;
                    }
                  } else {
                    promise = executeAgentTool({
                      db: ctx.db,
                      storage: this.options?.storage,
                      pdfQueue: this.options?.pdfQueue,
                      browser: this.options?.browser,
                      workspaceId: ctx.workspaceId,
                      actorUserId,
                      runId: ctx.runId,
                      stepId: persisted.step.id,
                      fence: ctx.fence,
                      expectedBusinessRevision: currentRevision,
                      actionId: b.actionId,
                      sourceMessageId: ctx.sourceMessageId ?? undefined,
                      chatId: ctx.chatId,
                      sourceTrust: ctx.sourceTrust ?? 'member',
                      sourceText: ctx.sourceText,
                      recordsContext: ctx.recordsContext,
                      toolName: b.call.name,
                      toolArgs: b.call.args,
                      maxDailyActions: this.options?.limits?.maxDailyActions,
                      retrieval: this.options?.retrieval,
                      vectorCache,
                    });
                    batchInFlight.set(cacheKey, promise);
                  }
                  result = await promise;
                  if (result.status === 'applied') {
                    readCallCache.set(cacheKey, result);
                  }
                }

                await completeStep(ctx.db, persisted.step.id, ctx.attemptId, {
                  resultJson: JSON.stringify(result),
                  actionId: b.actionId,
                  fence: ctx.fence,
                  nowIso: this.nowIso(),
                });
                await publishAgentActivity(ctx, `step${stepIndex}_finished`, 'step_finished', {
                  tool_name: b.call.name,
                  step_index: stepIndex,
                  status: ['applied', 'already_applied'].includes(result.status) ? 'succeeded' : 'failed',
                  ...(toolTarget ? { target: toolTarget } : {}),
                });
                return { b, result };
              }),
            );

            if (this.options?.testHooks?.afterToolExecution) {
              for (const item of batchResults) {
                await this.options.testHooks.afterToolExecution(item.b.call, item.b.actionId);
              }
            }

            if (progress.timing) {
              progress.timing.toolsMs = (progress.timing.toolsMs ?? 0) + Math.max(0, this.now().getTime() - batchStartMs);
              progress.timing.toolCalls = (progress.timing.toolCalls ?? 0) + batchResults.length;
            }

            for (const item of batchResults) {
              if (item.result.status === 'rejected' && item.result.error?.code === 'forbidden_key') {
                return {
                  kind: 'failed',
                  errorCode: 'forbidden_key',
                  errorMessage: item.result.error.message,
                };
              }
              if (item.result.status === 'needs_clarification') {
                const canonicalPendingOp = item.result.clarification?.pending_operation ?? (item.result as unknown as Record<string, unknown>)['pending_operation'] ?? {
                  command: item.b.call.name,
                  params: item.b.call.args,
                };
                progress.phase = 'clarification';
                progress.pendingClarification = {
                  question: item.result.clarification?.prompt || 'Clarification required.',
                  intendedOperation: item.b.call.name,
                  missingFields: item.result.clarification?.missing_fields || [],
                  candidates: item.result.clarification?.candidates,
                  callId: item.b.call.callId,
                  actionId: item.b.actionId,
                  proposedArguments: item.b.call.args as Record<string, unknown>,
                  pendingOperation: canonicalPendingOp,
                };
                if (!(await this.saveProgress(ctx, progress))) {
                  return { kind: 'failed', errorCode: 'lease_lost', errorMessage: 'Workspace lease lost or expired before saving progress.' };
                }
                return {
                  kind: 'needs_input',
                  question: progress.pendingClarification.question,
                  intendedOperation: progress.pendingClarification.intendedOperation,
                  missingFields: progress.pendingClarification.missingFields,
                  candidates: progress.pendingClarification.candidates,
                  pendingOperation: canonicalPendingOp,
                };
              }
              progress.completedToolResults.push({
                callId: item.b.call.callId,
                actionId: item.b.actionId,
                name: item.b.call.name,
                args: item.b.call.args,
                result: item.result,
              });
              progress.nextToolIndex += 1;
            }
            if (!(await this.saveProgress(ctx, progress))) {
              return { kind: 'failed', errorCode: 'lease_lost', errorMessage: 'Workspace lease lost or expired before saving progress.' };
            }
            continue;
          }

          // Single tool path (mutations, control tools, or solitary read-only tool)
          const call = firstCall;
          const actionId = batchCalls[0]!.actionId;

          if (this.options?.testHooks?.beforeToolExecution) {
            await this.options.testHooks.beforeToolExecution(call, actionId);
            if (await consumeSteering()) { roundsExecutedThisTurn++; continue slice; }
          }

          // Batch pre-reads: action_receipts, daily action count, planned step, next step index, business revision
          const argsHash = await hashStepArguments(call.args);
          const todayUtc = this.nowIso().slice(0, 10);
          const preSingle = await ctx.db.batch([
            ctx.db
              .prepare(`SELECT result_status, result_json FROM action_receipts WHERE workspace_id = ? AND action_id = ?`)
              .bind(ctx.workspaceId, actionId),
            this.options?.limits?.maxDailyActions
              ? ctx.db
                  .prepare(`SELECT action_count FROM workspace_daily_actions WHERE workspace_id = ? AND date_utc = ?`)
                  .bind(ctx.workspaceId, todayUtc)
              : ctx.db.prepare(`SELECT 0 AS action_count`),
            ctx.db
              .prepare(
                `SELECT id, step_index, status, result_json, action_id, attempt_id
                 FROM run_steps
                 WHERE run_id = ? AND tool_name = ? AND arguments_hash = ? AND status = 'planned'
                 ORDER BY step_index ASC LIMIT 1`,
              )
              .bind(ctx.runId, call.name, argsHash),
            ctx.db
              .prepare(`SELECT COALESCE(MAX(step_index), -1) + 1 AS next_index FROM run_steps WHERE run_id = ?`)
              .bind(ctx.runId),
            ctx.db
              .prepare(`SELECT business_revision FROM workspaces WHERE id = ?`)
              .bind(ctx.workspaceId),
          ]);
          const existingReceipt = ((preSingle[0]?.results ?? [])[0] as { result_status: string; result_json: string } | undefined) ?? null;

          let result: CommandResult;

          if (existingReceipt) {
            result = parseReceiptResult(existingReceipt);
          } else {
            if (this.options?.limits?.maxDailyActions) {
              const dailyCountRow = (preSingle[1]?.results ?? [])[0] as { action_count?: number } | undefined;
              if ((dailyCountRow?.action_count ?? 0) >= this.options.limits.maxDailyActions) {
                return {
                  kind: 'failed',
                  errorCode: 'daily_action_limit_exceeded',
                  errorMessage: `Workspace daily action limit (${this.options.limits.maxDailyActions}) exceeded.`,
                };
              }
            }

            const plannedStep = (preSingle[2]?.results ?? [])[0] as Record<string, unknown> | undefined;
            const stepIndex = plannedStep
              ? Number(plannedStep['step_index'])
              : Number(((preSingle[3]?.results ?? [])[0] as { next_index?: number } | undefined)?.next_index ?? 0);
            const currentRevision = Number(((preSingle[4]?.results ?? [])[0] as { business_revision?: number } | undefined)?.business_revision ?? 0);

            const persisted = await persistStep(ctx.db, {
              workspaceId: ctx.workspaceId,
              runId: ctx.runId,
              stepIndex,
              toolName: call.name,
              args: call.args,
              attemptId: ctx.attemptId,
              fence: ctx.fence,
              nowIso: this.nowIso(),
            });

            const toolTarget = toolTargetFor(call.args);
            telegramDraft?.updateStatus(humanToolLabel(call.name));
            await publishAgentActivity(ctx, `step${stepIndex}_started`, 'step_started', {
              tool_name: call.name,
              step_index: stepIndex,
              ...(toolTarget ? { target: toolTarget } : {}),
            });

            const readCacheKey = PARALLEL_READ_ONLY_TOOLS.has(call.name) ? `${call.name}:${argsHash}` : null;
            const cachedRead = readCacheKey ? readCallCache.get(readCacheKey) : undefined;
            if (cachedRead) {
              result = cachedRead;
              if (progress.timing) {
                progress.timing.duplicateReadsSkipped = (progress.timing.duplicateReadsSkipped ?? 0) + 1;
              }
            } else {
              result = await executeAgentTool({
                db: ctx.db,
                storage: this.options?.storage,
                pdfQueue: this.options?.pdfQueue,
                browser: this.options?.browser,
                workspaceId: ctx.workspaceId,
                actorUserId,
                runId: ctx.runId,
                stepId: persisted.step.id,
                fence: ctx.fence,
                expectedBusinessRevision: currentRevision,
                actionId,
                sourceMessageId: ctx.sourceMessageId ?? undefined,
                chatId: ctx.chatId,
                sourceTrust: ctx.sourceTrust ?? 'member',
                sourceText: ctx.sourceText,
                recordsContext: ctx.recordsContext,
                toolName: call.name,
                toolArgs: call.args,
                maxDailyActions: this.options?.limits?.maxDailyActions,
                retrieval: this.options?.retrieval,
                vectorCache,
              });
              if (readCacheKey && result.status === 'applied') {
                readCallCache.set(readCacheKey, result);
              }
            }

            const finishedStatus = ['applied', 'already_applied'].includes(result.status)
              ? 'succeeded'
              : result.status === 'needs_clarification'
                ? (Array.isArray((result.data as { applied_fields?: unknown } | undefined)?.applied_fields) &&
                  ((result.data as { applied_fields?: unknown[] }).applied_fields?.length ?? 0) > 0)
                  ? 'succeeded'
                  : 'skipped'
                : 'failed';
            const canBatchPostTool =
              !(result.status === 'rejected' && result.error?.code === 'daily_action_limit_exceeded') &&
              !(result.status === 'rejected' && result.error?.code === 'forbidden_key') &&
              result.status !== 'needs_clarification' &&
              !this.options?.testHooks?.afterToolExecution;

            if (canBatchPostTool) {
              progress.completedToolResults.push({
                callId: call.callId,
                actionId,
                name: call.name,
                args: call.args,
                result,
              });
              if (
                MUTATING_TOOL_NAMES.has(call.name) &&
                (result.status === 'applied' || result.committed_revision != null)
              ) {
                contextMutationVersion += 1;
                readCallCache.clear();
                if (!retrievalHintSent) {
                  retrievalHintSent = true;
                  publishRetrievalHint(undefined, { DISPATCH_QUEUE: this.options?.pdfQueue }, ctx.workspaceId);
                }
              }
              progress.nextToolIndex += 1;
              const isLastToolInRound = progress.nextToolIndex >= calls.length;
              if (isLastToolInRound) {
                const roundResults = progress.completedToolResults.filter((r) =>
                  progress.currentRound!.assistantCalls.some((c) => c.callId === r.callId),
                );
                if (!progress.completedRounds) progress.completedRounds = [];
                progress.completedRounds.push({
                  roundIndex: progress.roundIndex,
                  assistantCalls: progress.currentRound!.assistantCalls,
                  toolResults: roundResults,
                  continuation: progress.currentRound!.continuation,
                  usage: progress.currentRound!.usage,
                });
                dropSupersededContinuations(progress);
                progress.phase = 'provider_pending';
                progress.roundIndex += 1;
                progress.currentRound = undefined;
                consumeTruncationRepair(progress);
              }

              const nowStep = this.nowIso();
              const completeStmt = buildCompleteStepStatement(ctx.db, persisted.step.id, ctx.attemptId, {
                resultJson: JSON.stringify(result),
                actionId,
                fence: ctx.fence,
                nowIso: nowStep,
              });
              const actPayload = {
                tool_name: call.name,
                step_index: stepIndex,
                status: finishedStatus,
                ...(toolTarget ? { target: toolTarget } : {}),
              };
              const shouldEmitAct = Boolean(ctx.chatId && !ctx.signal?.aborted);
              const actBuilt = shouldEmitAct
                ? buildPublishActivityStatements(ctx, `step${stepIndex}_finished`, 'step_finished', actPayload, nowStep)
                : null;
              const saveStmt = this.buildSaveProgressStatement(ctx, progress, nowStep);
              const batchStmts: D1PreparedStatement[] = actBuilt
                ? [completeStmt, ...actBuilt.statements, saveStmt]
                : [completeStmt, saveStmt];
              const batchRes = await ctx.db.batch(batchStmts);
              const saveRes = batchRes[batchRes.length - 1];
              if (actBuilt) {
                broadcastCommittedActivity(ctx, actBuilt.descriptor, batchRes[2]);
              }
              if (progress.timing) {
                progress.timing.toolsMs = (progress.timing.toolsMs ?? 0) + Math.max(0, this.now().getTime() - batchStartMs);
                progress.timing.toolCalls = (progress.timing.toolCalls ?? 0) + 1;
              }
              if ((saveRes?.meta?.changes ?? 0) !== 1) {
                return { kind: 'failed', errorCode: 'lease_lost', errorMessage: 'Workspace lease lost or expired before saving progress.' };
              }
              if (isLastToolInRound) {
                roundsExecutedThisTurn += 1;
                if (roundsExecutedThisTurn >= maxRounds || this.now().getTime() - sliceStartMs >= maxSliceDurationMs) {
                  return {
                    kind: 'continuation',
                    progressJson: JSON.stringify(progress),
                  };
                }
                break;
              }
              continue;
            }

            // Complete step
            await completeStep(ctx.db, persisted.step.id, ctx.attemptId, {
              resultJson: JSON.stringify(result),
              actionId,
              fence: ctx.fence,
              nowIso: this.nowIso(),
            });
            await publishAgentActivity(ctx, `step${stepIndex}_finished`, 'step_finished', {
              tool_name: call.name,
              step_index: stepIndex,
              status: finishedStatus,
              ...(toolTarget ? { target: toolTarget } : {}),
            });

            if (result.status === 'rejected' && result.error?.code === 'daily_action_limit_exceeded') {
              return {
                kind: 'failed',
                errorCode: 'daily_action_limit_exceeded',
                errorMessage: result.error.message,
              };
            }
            if (result.status === 'rejected' && result.error?.code === 'forbidden_key') {
              return {
                kind: 'failed',
                errorCode: 'forbidden_key',
                errorMessage: result.error.message,
              };
            }
          }

          if (progress.timing) {
            progress.timing.toolsMs = (progress.timing.toolsMs ?? 0) + Math.max(0, this.now().getTime() - batchStartMs);
            progress.timing.toolCalls = (progress.timing.toolCalls ?? 0) + 1;
          }

          if (this.options?.testHooks?.afterToolExecution) {
            await this.options.testHooks.afterToolExecution(call, actionId);
          }

          // If tool requires clarification -> pause turn immediately and return needs_input
          if (result.status === 'needs_clarification') {
            const canonicalPendingOp = result.clarification?.pending_operation ?? (result as unknown as Record<string, unknown>)['pending_operation'] ?? {
              command: call.name,
              params: call.args,
            };

            progress.phase = 'clarification';
            progress.pendingClarification = {
              question: result.clarification?.prompt || 'Clarification required.',
              intendedOperation: call.name,
              missingFields: result.clarification?.missing_fields || [],
              candidates: result.clarification?.candidates,
              callId: call.callId,
              actionId,
              proposedArguments: call.args as Record<string, unknown>,
              pendingOperation: canonicalPendingOp,
            };
            if (!(await this.saveProgress(ctx, progress))) {
              return { kind: 'failed', errorCode: 'lease_lost', errorMessage: 'Workspace lease lost or expired before saving progress.' };
            }

            return {
              kind: 'needs_input',
              question: progress.pendingClarification.question,
              intendedOperation: progress.pendingClarification.intendedOperation,
              missingFields: progress.pendingClarification.missingFields,
              candidates: progress.pendingClarification.candidates,
              pendingOperation: canonicalPendingOp,
            };
          }

          progress.completedToolResults.push({
            callId: call.callId,
            actionId,
            name: call.name,
            args: call.args,
            result,
          });
          if (
            MUTATING_TOOL_NAMES.has(call.name) &&
            (result.status === 'applied' || result.committed_revision != null)
          ) {
            contextMutationVersion += 1;
            readCallCache.clear();
            if (!retrievalHintSent) {
              retrievalHintSent = true;
              publishRetrievalHint(undefined, { DISPATCH_QUEUE: this.options?.pdfQueue }, ctx.workspaceId);
            }
          }

          progress.nextToolIndex += 1;
          if (!(await this.saveProgress(ctx, progress))) {
            return { kind: 'failed', errorCode: 'lease_lost', errorMessage: 'Workspace lease lost or expired before saving progress.' };
          }
        }

        if (progress.phase === 'tools_executing' && progress.currentRound) {
          // All tools in current round completed: transition to provider_pending for next round
          const roundResults = progress.completedToolResults.filter((r) =>
            progress.currentRound!.assistantCalls.some((c) => c.callId === r.callId),
          );
          if (!progress.completedRounds) progress.completedRounds = [];
          progress.completedRounds.push({
            roundIndex: progress.roundIndex,
            assistantCalls: progress.currentRound.assistantCalls,
            toolResults: roundResults,
            continuation: progress.currentRound.continuation,
            usage: progress.currentRound.usage,
          });
          dropSupersededContinuations(progress);

          progress.phase = 'provider_pending';
          progress.roundIndex += 1;
          progress.currentRound = undefined;
          consumeTruncationRepair(progress);
          if (!(await this.saveProgress(ctx, progress))) {
            return { kind: 'failed', errorCode: 'lease_lost', errorMessage: 'Workspace lease lost or expired before saving progress.' };
          }

          roundsExecutedThisTurn += 1;

          // If slice limit or soft slice duration reached, checkpoint and return continuation
          if (roundsExecutedThisTurn >= maxRounds || this.now().getTime() - sliceStartMs >= maxSliceDurationMs) {
            return {
              kind: 'continuation',
              progressJson: JSON.stringify(progress),
            };
          }
        }
      }
    }

    return {
      kind: 'continuation',
      progressJson: JSON.stringify(progress),
    };
    } finally {
      if (typingInterval) clearInterval(typingInterval);
      // Stop publishing cosmetic drafts; no waiting or empty placeholder.
      // stop() itself never rejects; floating it is safe.
      void telegramDraft?.stop();
    }
  }

  private buildSaveProgressStatement(
    ctx: TurnContext,
    progress: DurableAgentProgress,
    nowIso = this.nowIso(),
  ): D1PreparedStatement {
    return ctx.db
      .prepare(
        `UPDATE agent_runs
         SET agent_progress_json = ?, updated_at = ?
         WHERE id = ? AND workspace_id = ? AND attempt_id = ? AND lease_fence = ? AND status = 'running'
           AND EXISTS (
             SELECT 1 FROM workspaces w
             WHERE w.id = agent_runs.workspace_id
               AND w.lease_owner = ? AND w.lease_attempt_id = ? AND w.lease_expires_at > ?
           ) AND (? <> 'completed' OR NOT EXISTS (
             SELECT 1 FROM chat_messages cm JOIN run_activity a ON a.run_id = cm.run_id
             WHERE cm.run_id = agent_runs.id AND cm.sequence > ? AND a.type = 'message_accepted'
               AND json_extract(a.payload_json, '$.steering_message_id') = cm.id
           ))`,
      )
      .bind(
        JSON.stringify(progress),
        nowIso,
        ctx.runId,
        ctx.workspaceId,
        ctx.attemptId,
        ctx.fence,
        ctx.attemptId,
        ctx.attemptId,
        nowIso,
        progress.phase,
        progress.lastSteeringSequence ?? 0,
      );
  }

  private async saveProgress(ctx: TurnContext, progress: DurableAgentProgress): Promise<boolean> {
    const res = await this.buildSaveProgressStatement(ctx, progress).run();
    return (res.meta.changes ?? 0) === 1;
  }
}
