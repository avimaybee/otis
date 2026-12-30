import { resolveDateAnswer } from './clarificationFields.js';
/**
 * @otis/worker/actor/dispatch
 * Durable workspace dispatch with leases, step receipts, checkpoints, and
 * recovery (Gate 004B).
 *
 * D1 is authoritative; in-memory state is only an optimization. One workspace
 * runs at most one mutating turn at a time (D1 lease + fencing). A run that
 * waits for human clarification releases the slot. Every commit re-verifies
 * run status, attempt, fence, lease ownership/expiry, and actor membership in
 * its own transaction, so a stale holder can never commit a business effect.
 *
 * Until the agent gate lands, turns execute through a deterministic handler
 * (echo). The lease/step/outbox protocol is handler-agnostic.
 */

import { claimWorkspaceLease, LeaseError, releaseWorkspaceLease, renewWorkspaceLease } from './leases.js';
import type { PendingOperationPayload, RecordsContext } from '@otis/contracts';
import { validateRecordsContext } from '@otis/contracts';
import { workerDebug } from '../observability.js';
import { liveChatBus } from '../chat/liveBus.js';
import {
  adoptStep,
  completeStep,
  markStepRunning,
  nextStepIndex,
  persistStep,
  StepError,
} from './steps.js';
import { resumePendingClarification, STATUS_CONFIRM_WORDS, STATUS_DECLINE_WORDS } from '@otis/ledger';
import { sha256 } from '@otis/identity';
import type { TelegramReplyMarkup } from '@otis/channels';
import { buildTelegramDeliveryInserts } from '../inbox/telegramDelivery.js';

export type ActorErrorCode =
  | 'lease_unavailable'
  | 'stale_lease'
  | 'run_inactive'
  | 'run_not_found'
  | 'not_member'
  | 'already_terminal'
  | 'contended'
  | 'poison'
  | 'invalid_payload';

export class ActorError extends Error {
  public readonly code: ActorErrorCode;

  constructor(code: ActorErrorCode, message: string) {
    super(message);
    this.name = 'ActorError';
    this.code = code;
  }
}

export type TurnOutcome =
  | { kind: 'completed'; replyText: string }
  | {
      kind: 'needs_input';
      question: string;
      intendedOperation: string;
      missingFields: string[];
      candidates?: unknown;
      pendingOperation?: unknown;
    }
  | { kind: 'continuation'; progressJson: string }
  | { kind: 'failed'; errorCode: string; errorMessage: string };

export interface TurnContext {
  db: D1Database;
  workspaceId: string;
  runId: string;
  /** The attempt executing this turn; receipts are stamped with it. */
  attemptId: string;
  /**
   * Aborted when the run is stopped. Providers stop spending on abort;
   * publishers refuse stale frames. Absent for handlers that predate it.
   */
  signal?: AbortSignal;
  /**
   * Fence claimed by this dispatch. Ledger mutations scoped to this run must
   * present it; the ledger guard validates it in the committing transaction.
   */
  fence: number;
  chatId: string;
  sourceMessageId: string | null;
  sourceJobId: string | null;
  sourceText: string;
  channel: string;
  sourceTrust?: 'member' | 'forwarded_client' | 'memory';
  /**
   * Records-page target frozen at acceptance. Overrides nothing by itself;
   * the agent's table tools stage into it (draft) or commit through it
   * (saved) instead of guessing scope from prose.
   */
  recordsContext?: RecordsContext;
  /** Durable answer from the resolved clarification, if this turn resumes one. */
  answerText: string | null;
  answerMessageId: string | null;
}

export interface TurnHandler {
  readonly name: string;
  runTurn(ctx: TurnContext): Promise<TurnOutcome>;
}

/**
 * In-isolate abort registry (F08): one AbortController per executing turn,
 * keyed by run id. Stop aborts the local controller so a mid-stream provider
 * fetch stops spending immediately; the D1 cancelled marking in stopRun
 * stays the cross-isolate authority (a stale completion still loses its
 * guarded writes). Entries are removed when the turn settles; aborting an
 * unknown or already-settled run is a no-op returning false.
 */
const inflightTurnControllers = new Map<string, AbortController>();

export function abortInflightTurn(runId: string): boolean {
  const controller = inflightTurnControllers.get(runId);
  if (!controller) return false;
  if (!controller.signal.aborted) controller.abort();
  return true;
}

/** Deterministic turn executor used until the agent gate lands. No model, no business writes. */
export const EchoHandler: TurnHandler = {
  name: 'echo',
  async runTurn(ctx: TurnContext): Promise<TurnOutcome> {
    return { kind: 'completed', replyText: `Echo: ${ctx.sourceText}` };
  },
};

export interface DispatchOptions {
  handler?: TurnHandler;
  /** Max outbox attempts before a run is declared poison. */
  maxAttempts?: number;
  leaseTtlSeconds?: number;
  /**
   * Execution-owned renewal cadence while a turn runs. Defaults to 60s
   * against the 120s TTL (one bounded D1 write per minute of execution).
   * Tests use a short cadence to prove renewal without waiting a minute.
   */
  leaseRenewIntervalMs?: number;
  nowIso?: string;
  /** Clock source; tests advance it to prove TTL enforcement mid-turn. */
  clock?: () => string;
  /**
   * Test-only pause points to prove stale dispatchers cannot touch a
   * successor's intent. Never set in production.
   */
  testHooks?: {
    beforePin?: (info: { attemptId: string; outboxId: string }) => Promise<void>;
    beforeIncrement?: (info: { attemptId: string; outboxId: string }) => Promise<void>;
    /**
     * Test-only renewal fault injection: runs around the authority read
     * (`check` phase) and the lease UPDATE (`write` phase) of each execution
     * renewal tick. Never set in production.
     */
    beforeRenewal?: (info: { attemptId: string; outboxId: string; phase: 'check' | 'write' }) => Promise<void>;
  };
}

export interface ResumeAnswer {
  text: string;
  messageId?: string | null;
  clarificationId?: string | null;
  authorUserId?: string | null;
  resolvedFields?: Record<string, unknown>;
}

export interface ResumeRunResult {
  resumed: boolean;
  replay?: boolean;
  clarificationId?: string | null;
  /**
   * Machine-readable failure reason when resumed is false. Lets callers tell
   * a dead question (terminal run, resolved/superseded) apart from a fixable
   * answer (ambiguous, invalid detail) instead of one blanket failure.
   */
  failureReason?:
    | 'run_missing'
    | 'run_not_waiting'
    | 'question_unknown'
    | 'question_ambiguous'
    | 'question_not_pending'
    | 'question_resolved'
    | 'answer_invalid';
  /** Run status observed when resume was refused; null when the run is gone. */
  runStatus?: string | null;
}

export interface DispatchResult {
  status:
    | 'completed'
    | 'waiting_for_input'
    | 'failed'
    | 'deferred'
    | 'contended'
    | 'already_done'
    | 'not_found';
  run_id: string | null;
  detail?: string;
}

export interface LoadedRun {
  id: string;
  workspace_id: string;
  chat_id: string;
  source_message_id: string | null;
  source_job_id: string | null;
  status: string;
  attempt_id: string | null;
  lease_fence: number;
}

async function loadRun(db: D1Database, workspaceId: string, runId: string): Promise<LoadedRun | null> {
  const row = await db
    .prepare(
      `SELECT id, workspace_id, chat_id, source_message_id, source_job_id, status, attempt_id, lease_fence
       FROM agent_runs WHERE id = ? AND workspace_id = ?`,
    )
    .bind(runId, workspaceId)
    .first<Record<string, unknown>>();
  if (!row) return null;
  return {
    id: String(row['id']),
    workspace_id: String(row['workspace_id']),
    chat_id: String(row['chat_id']),
    source_message_id: row['source_message_id'] ? String(row['source_message_id']) : null,
    source_job_id: row['source_job_id'] ? String(row['source_job_id']) : null,
    status: String(row['status']),
    attempt_id: row['attempt_id'] ? String(row['attempt_id']) : null,
    lease_fence: Number(row['lease_fence'] ?? 0),
  };
}

function isTerminal(status: string): boolean {
  return status === 'succeeded' || status === 'partial' || status === 'failed' || status === 'cancelled';
}

/** Fresh clock per operation (P0-2): a stale fixed timestamp can never pass a live expiry check. */
function makeNow(options: DispatchOptions): () => string {
  if (options.clock) return options.clock;
  if (options.nowIso) {
    const fixed = options.nowIso;
    return () => fixed;
  }
  return () => new Date().toISOString();
}

/**
 * Clarification consumption state. A recorded needs_input outcome is only
 * spent when a clarification was resolved and none is pending: sequential
 * questions (Q1 answered, Q2 pending) must not be collapsed.
 */
async function clarificationState(
  db: D1Database,
  runId: string,
): Promise<{ hasResolved: boolean; hasPending: boolean }> {
  const row = await db
    .prepare(
      `SELECT
         EXISTS(SELECT 1 FROM pending_clarifications WHERE run_id = ? AND status = 'resolved') AS has_resolved,
         EXISTS(SELECT 1 FROM pending_clarifications WHERE run_id = ? AND status = 'pending') AS has_pending`,
    )
    .bind(runId, runId)
    .first<{ has_resolved: number; has_pending: number }>();
  return {
    hasResolved: Number(row?.has_resolved ?? 0) === 1,
    hasPending: Number(row?.has_pending ?? 0) === 1,
  };
}

/** True while this attempt still owns a live lease on its running run. */
async function holderStillOwns(
  db: D1Database,
  runId: string,
  attemptId: string,
  nowIso: string,
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS ok
       FROM agent_runs r
       JOIN workspaces w ON w.id = r.workspace_id
       WHERE r.id = ? AND r.status = 'running' AND r.attempt_id = ?
         AND w.lease_owner = ? AND w.lease_attempt_id = ? AND w.lease_expires_at > ?`,
    )
    .bind(runId, attemptId, attemptId, attemptId, nowIso)
    .first();
  return row !== null;
}

/**
 * True while this attempt still owns a live, member-authorized turn. Uses
 * the same commit-guard predicate (run, attempt, fence, lease, membership)
 * as a read, so a renewal tick can stop provider spend the moment a turn is
 * stopped, stolen, or member-revoked — even while the lease itself looks
 * live. Read-only; never mutates.
 */
async function holderActiveForRenewal(
  db: D1Database,
  params: { runId: string; attemptId: string; fence: number; nowIso: string },
): Promise<boolean> {
  const row = await db
    .prepare(`SELECT 1 AS ok WHERE EXISTS ${holderGuardSql()}`)
    .bind(
      params.runId,
      params.attemptId,
      params.fence,
      params.fence,
      params.attemptId,
      params.attemptId,
      params.nowIso,
    )
    .first();
  return row !== null;
}

/** How an execution renewal tick interrupted its turn, if it did. */
type RenewalInterruption = 'lease_lost' | 'renewal_error' | 'stale';

/**
 * Requeues a run for retry, but only while this attempt still owns it.
 * Returns false (touching nothing) when a successor holds the run.
 */
export async function requeueAsHolder(
  db: D1Database,
  params: { workspaceId: string; runId: string; attemptId: string; outboxId: string; nowIso: string },
): Promise<boolean> {
  const guard = `(SELECT 1 FROM agent_runs WHERE id = ? AND status = 'running' AND attempt_id = ?)`;
  try {
    await db.batch([
      db
        .prepare(`INSERT INTO acceptance_guards (id, guard_ok) VALUES (?, ${guard}) ON CONFLICT(id) DO UPDATE SET guard_ok = excluded.guard_ok`)
        .bind(`guard_requeue_${params.runId}`, params.runId, params.attemptId),
      db
        .prepare(
          `UPDATE agent_runs SET status = 'queued', updated_at = ?
           WHERE id = ? AND status = 'running' AND attempt_id = ?`,
        )
        .bind(params.nowIso, params.runId, params.attemptId),
      db
        .prepare(
          `UPDATE outbox SET status = 'pending', updated_at = ? WHERE id = ? AND status = 'sending'
           AND (claimed_by IS NULL OR claimed_by = ?)`,
        )
        .bind(params.nowIso, params.outboxId, params.attemptId),
      db
        .prepare(`UPDATE messages_in SET status = 'queued', updated_at = ? WHERE id = (SELECT source_message_id FROM agent_runs WHERE id = ?)`)
        .bind(params.nowIso, params.runId),
      db
        .prepare(
          `UPDATE workspaces SET lease_owner = NULL, lease_attempt_id = NULL, lease_expires_at = NULL
           WHERE id = ? AND lease_owner = ? AND lease_attempt_id = ?`,
        )
        .bind(params.workspaceId, params.attemptId, params.attemptId),
    ]);
    return true;
  } catch (err) {
    if (isGuardFailure(err)) return false;
    throw err;
  }
}

function isGuardFailure(err: unknown): boolean {
  const s = String(err);
  return s.includes('SQLITE_CONSTRAINT') || s.includes('guard_ok') || s.includes('PRIMARY KEY');
}

/**
 * Pins a queued run to an attempt: conditional transition plus fence stamp.
 * The pin is atomic with step adoption and inbox marking, and it verifies
 * the caller still holds the workspace lease (owner/fence/expiry) so a
 * stale claimant that lost its lease between claim and pin cannot steal the
 * run from its successor. Returns false when the run is no longer queued
 * or the lease is no longer held (lost race).
 */
export async function pinRun(
  db: D1Database,
  run: LoadedRun,
  attemptId: string,
  fence: number,
  nowIso: string,
): Promise<boolean> {
  const guard = `(SELECT 1 FROM agent_runs r
    JOIN workspaces w ON w.id = r.workspace_id
    WHERE r.id = ? AND r.status = 'queued'
      AND w.id = ? AND w.lease_owner = ? AND w.lease_attempt_id = ?
      AND w.lease_fence = ? AND w.lease_expires_at > ?)`;
  const statements: D1PreparedStatement[] = [
    db
      .prepare(`INSERT INTO acceptance_guards (id, guard_ok) VALUES (?, ${guard}) ON CONFLICT(id) DO UPDATE SET guard_ok = excluded.guard_ok`)
      .bind(`guard_pin_${run.workspace_id}`, run.id, run.workspace_id, attemptId, attemptId, fence, nowIso),
    db
      .prepare(
        `UPDATE agent_runs SET status = 'running', attempt_id = ?, lease_fence = ?, updated_at = ?
         WHERE id = ? AND status = 'queued'`,
      )
      .bind(attemptId, fence, nowIso, run.id),
    db
      .prepare(
        `UPDATE run_steps SET attempt_id = ?, updated_at = ?
         WHERE run_id = ? AND status IN ('planned', 'running')`,
      )
      .bind(attemptId, nowIso, run.id),
  ];
  if (run.source_message_id) {
    statements.push(
      db
        .prepare(`UPDATE messages_in SET status = 'processing', updated_at = ? WHERE id = ?`)
        .bind(nowIso, run.source_message_id),
    );
  }
  try {
    await db.batch(statements);
    return true;
  } catch (err) {
    if (isGuardFailure(err)) return false;
    throw err;
  }
}

/** Guard fragment verifying the holder still owns the lease, fence, run, and membership. */
export function holderGuardSql(): string {
  return `(
    SELECT 1
    FROM agent_runs r
    JOIN workspaces w ON w.id = r.workspace_id
    LEFT JOIN messages_in m ON m.id = r.source_message_id
    LEFT JOIN system_jobs j ON j.id = r.source_job_id
    WHERE r.id = ? AND r.status = 'running' AND r.attempt_id = ? AND r.lease_fence = ?
      AND w.lease_fence = ? AND w.lease_owner = ? AND w.lease_attempt_id = ?
      AND w.lease_expires_at > ?
      AND (
        (r.source_message_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM workspace_users wu
          WHERE wu.workspace_id = r.workspace_id AND wu.user_id = m.user_id
        ))
        OR (r.source_job_id IS NOT NULL AND j.status IN ('pending', 'running'))
      )
  )`;
}

async function appendActivity(
  batch: D1PreparedStatement[],
  db: D1Database,
  params: {
    workspaceId: string;
    chatId: string;
    runId: string;
    cursorSelect: string;
    type: string;
    payload: unknown;
    nowIso: string;
    /** Deterministic ids let the committer broadcast the exact rows. */
    id?: string;
  },
): Promise<void> {
  batch.push(
    db
      .prepare(
        `INSERT INTO run_activity (id, workspace_id, chat_id, run_id, cursor, type, payload_json, created_at)
         VALUES (?, ?, ?, ?, ${params.cursorSelect}, ?, ?, ?)`,
      )
      .bind(
        params.id ?? `act_${crypto.randomUUID()}`,
        params.workspaceId,
        params.chatId,
        params.runId,
        params.chatId,
        params.type,
        JSON.stringify(params.payload),
        params.nowIso,
      ),
  );
}

/**
 * Builds the Telegram delivery statements for one run outcome. Returns []
 * for non-Telegram sources (web runs), disconnected identities, removed
 * bindings, or unresolvable destinations: buildTelegramDeliveryInserts
 * resolves the exact source binding and yields nothing when it cannot be
 * proven. Statements are pushed into the same fenced batch as the outcome
 * they carry, so a committed reply always has its durable delivery and a
 * rolled-back one never does.
 */
async function telegramDeliveryStatements(
  db: D1Database,
  params: {
    run: LoadedRun;
    kind: 'final' | 'question' | 'failure';
    key: string;
    text: string;
    clarificationId?: string | null;
    replyMarkup?: TelegramReplyMarkup | null;
  },
): Promise<D1PreparedStatement[]> {
  if (!params.run.source_message_id || !params.text) return [];
  const source = await db
    .prepare(`SELECT user_id, channel FROM messages_in WHERE id = ?`)
    .bind(params.run.source_message_id)
    .first<{ user_id: string | null; channel: string }>();
  if (!source || source.channel !== 'telegram' || !source.user_id) return [];
  return buildTelegramDeliveryInserts(db, {
    workspaceId: params.run.workspace_id,
    userId: String(source.user_id),
    chatId: params.run.chat_id,
    sourceMessageId: params.run.source_message_id,
    runId: params.run.id,
    kind: params.kind,
    key: params.key,
    text: params.text,
    clarificationId: params.clarificationId ?? null,
    replyMarkup: params.replyMarkup ?? null,
  });
}

/** Builds optional contextual action buttons for a completed Telegram run. */
async function buildFinalReplyMarkup(
  db: D1Database,
  workspaceId: string,
  runId: string,
): Promise<TelegramReplyMarkup | null> {
  const rows: Array<Array<{ text: string; callback_data?: string; url?: string }>> = [];
  const [undoCountRow, draftRows] = await db.batch([
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM action_receipts
         WHERE workspace_id = ? AND run_id = ? AND result_status = 'applied' AND command_name <> 'undo'`,
      )
      .bind(workspaceId, runId),
    db
      .prepare(
        `SELECT d.id, d.channel, d.recipient_address, d.content_text, d.status
         FROM action_receipts ar
         JOIN draft_projections d ON d.workspace_id = ar.workspace_id
           AND (d.id = json_extract(ar.result_json, '$.data.draft_id')
             OR d.id = json_extract(ar.result_json, '$.affected_resource_ids[0]'))
         WHERE ar.workspace_id = ? AND ar.run_id = ? AND ar.result_status = 'applied'
           AND ar.command_name IN ('record_draft', 'draft_message', 'update_draft')
           AND d.status <> 'member_confirmed_sent'
         LIMIT 3`,
      )
      .bind(workspaceId, runId),
  ]);
  const drafts = (draftRows?.results ?? []) as Array<{
    id: string;
    channel: string;
    recipient_address: string | null;
    content_text: string;
  }>;
  for (const draft of drafts) {
    const row: Array<{ text: string; callback_data?: string; url?: string }> = [];
    if (draft.channel === 'whatsapp' && draft.recipient_address) {
      const digits = draft.recipient_address.replace(/[^\d]/g, '');
      if (digits.length >= 7) {
        const waUrl = `https://wa.me/${digits}?text=${encodeURIComponent(draft.content_text || '')}`;
        if (waUrl.length <= 1024) {
          row.push({ text: 'WhatsApp ↗', url: waUrl });
        }
      }
    }
    const cbData = `cb:draft:sent:${draft.id}`;
    if (cbData.length <= 64) {
      row.push({ text: '✓ Mark as sent', callback_data: cbData });
    }
    if (row.length > 0) rows.push(row);
  }
  const undoCount = Number(((undoCountRow?.results ?? [])[0] as { n?: number } | undefined)?.n ?? 0);
  if (undoCount > 0) {
    rows.push([{ text: '↩ Undo', callback_data: 'cb:undo' }]);
  }
  return rows.length > 0 ? { inline_keyboard: rows } : null;
}

/** Concise user-facing failure copy; never stack traces or provider detail. */
function telegramFailureCopy(runStatus: 'failed' | 'partial', errorCode: string, committed = 0, unfinished: string[] = []): string {
  // Retrying the original run is pinned to the same model; a plain reply
  // starts a new run. Neither automatically fixes an unavailable model.
  // Give the member a model-independent recovery command and never imply
  // a partial mutation is safe to replay as a new message.
  if (errorCode === 'model_unavailable') {
    if (committed > 0 || runStatus === 'partial') {
      const saved = committed > 0 ? `I saved ${committed} change${committed === 1 ? '' : 's'}.` : 'Your message is saved.';
      return `${saved} The selected model became unavailable. Check what changed in Otis before continuing. Use /model to choose another model for new messages.`;
    }
    return 'Your message is saved, but the selected model is unavailable for this request. Use /model to choose an available model, then send your request again.';
  }

  if (committed > 0) {
    const names = unfinished.map((step) => step.replace(/_/g, ' ')).join(', ');
    const tail = names ? ` Couldn't finish: ${names}.` : '';
    const next = runStatus === 'partial'
      ? ' Open Otis to see what changed, or reply here to continue.'
      : " Reply here and I'll try again.";
    return `I saved ${committed} change${committed === 1 ? '' : 's'}.${tail}${next}`;
  }
  return runStatus === 'partial'
    ? 'I saved your message, but I could only finish part of that task. Open Otis to see what changed, or reply here to continue.'
    : 'I saved your message, but I couldn\u2019t finish that task. Reply here and I\u2019ll try again.';
}

/**
 * Receipt-backed outcome summary for failure copy: how many actions
 * committed vs which steps never finished. Read once on the terminal
 * failure path only; both queries are single-run scoped and bounded.
 */
async function summarizeRunOutcome(
  db: D1Database,
  workspaceId: string,
  runId: string,
): Promise<{ committed: number; unfinished: string[] }> {
  const applied = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM action_receipts WHERE workspace_id = ? AND run_id = ? AND result_status = 'applied'`,
    )
    .bind(workspaceId, runId)
    .first<{ n: number }>();
  const openSteps = await db
    .prepare(
      `SELECT tool_name FROM run_steps WHERE workspace_id = ? AND run_id = ? AND status IN ('planned', 'running', 'failed') ORDER BY step_index ASC LIMIT 3`,
    )
    .bind(workspaceId, runId)
    .all<{ tool_name: string }>();
  return {
    committed: Number(applied?.n ?? 0),
    unfinished: (openSteps.results ?? []).map((row) => String(row.tool_name)),
  };
}

/**
 * Fenced completion: system reply, activity, processed markers, outbox
 * delivery, and lease release commit atomically — or nothing commits.
 */
export async function completeRun(
  db: D1Database,
  params: {
    run: LoadedRun;
    attemptId: string;
    fence: number;
    replyText: string;
    channel: string;
    outboxId: string | null;
    nowIso: string;
  },
): Promise<void> {
  const { run } = params;
  const replyId = `reply_${run.id}`;

  const seqRow = await db
    .prepare(`SELECT COALESCE(MAX(sequence), 0) AS max_seq FROM chat_messages WHERE chat_id = ?`)
    .bind(run.chat_id)
    .first<{ max_seq: number }>();
  const nextSeq = (seqRow?.max_seq || 0) + 1;

  const batch: D1PreparedStatement[] = [
    db
      .prepare(`INSERT INTO acceptance_guards (id, guard_ok) VALUES (?, ${holderGuardSql()}) ON CONFLICT(id) DO UPDATE SET guard_ok = excluded.guard_ok`)
      .bind(
        `guard_holder_${run.workspace_id}`,
        run.id,
        params.attemptId,
        params.fence,
        params.fence,
        params.attemptId,
        params.attemptId,
        params.nowIso,
      ),
    db.prepare(`UPDATE agent_runs SET status = 'succeeded', updated_at = ? WHERE id = ?`).bind(params.nowIso, run.id),
    db
      .prepare(`UPDATE chats SET activity_cursor = activity_cursor + 2, last_activity_at = ?, updated_at = ? WHERE id = ?`)
      .bind(params.nowIso, params.nowIso, run.chat_id),
    db
      .prepare(
        `INSERT INTO chat_messages (id, workspace_id, chat_id, author_user_id, author_kind, channel, inbound_message_id, client_message_id, content_text, media_id, run_id, sequence, created_at, updated_at)
         VALUES (?, ?, ?, NULL, 'system', ?, NULL, NULL, ?, NULL, ?, ?, ?, ?)`,
      )
      .bind(replyId, run.workspace_id, run.chat_id, params.channel, params.replyText, run.id, nextSeq, params.nowIso, params.nowIso),
  ];
  const answerActIdx = batch.length;
  batch.push(
    db
      .prepare(
        `INSERT INTO run_activity (id, workspace_id, chat_id, run_id, cursor, type, payload_json, created_at)
         VALUES (?, ?, ?, ?, (SELECT activity_cursor - 1 FROM chats WHERE id = ?), ?, ?, ?)
         RETURNING id, cursor, type, payload_json`,
      )
      .bind(
        `act_${run.id}_answer`,
        run.workspace_id,
        run.chat_id,
        run.id,
        run.chat_id,
        'answer_saved',
        JSON.stringify({
          message_id: replyId,
          sequence: nextSeq,
          text: params.replyText,
          text_truncated: params.replyText.length > 16_000,
          channel: params.channel,
        }),
        params.nowIso,
      ),
  );
  const finishedActIdx = batch.length;
  batch.push(
    db
      .prepare(
        `INSERT INTO run_activity (id, workspace_id, chat_id, run_id, cursor, type, payload_json, created_at)
         VALUES (?, ?, ?, ?, (SELECT activity_cursor FROM chats WHERE id = ?), ?, ?, ?)
         RETURNING id, cursor, type, payload_json`,
      )
      .bind(
        `act_${run.id}_finished`,
        run.workspace_id,
        run.chat_id,
        run.id,
        run.chat_id,
        'run_finished',
        JSON.stringify({ status: 'succeeded', message_id: replyId }),
        params.nowIso,
      ),
  );
  if (run.source_message_id) {
    batch.push(
      db
        .prepare(`UPDATE messages_in SET status = 'processed', updated_at = ? WHERE id = ?`)
        .bind(params.nowIso, run.source_message_id),
    );
  }
  if (params.outboxId) {
    batch.push(
      db
        .prepare(
          `UPDATE outbox SET status = 'delivered', last_attempt_at = ?, updated_at = ? WHERE id = ?
           AND (claimed_by IS NULL OR claimed_by = ?)`,
        )
        .bind(params.nowIso, params.nowIso, params.outboxId, params.attemptId),
    );
  }
  batch.push(
    db
      .prepare(
        `UPDATE workspaces SET lease_owner = NULL, lease_attempt_id = NULL, lease_expires_at = NULL
         WHERE id = ? AND lease_owner = ? AND lease_attempt_id = ?`,
      )
      .bind(run.workspace_id, params.attemptId, params.attemptId),
  );
  if (params.channel === 'telegram') {
    const finalMarkup = await buildFinalReplyMarkup(db, run.workspace_id, run.id).catch(() => null);
    batch.push(
      ...(await telegramDeliveryStatements(db, {
        run,
        kind: 'final',
        key: run.id,
        text: params.replyText,
        replyMarkup: finalMarkup,
      })),
    );
  }

  let batchResults: D1Result[];
  try {
    batchResults = await db.batch(batch);
  } catch (err) {
    if (isGuardFailure(err)) {
      throw await classifyCommitFailure(db, run, params.attemptId);
    }
    throw err;
  }

  // The commit is durable: publish the terminal events directly from the
  // RETURNING rows (falling back to a SELECT only when a harness drops them).
  let committedRows: Record<string, unknown>[] = [
    ...((batchResults[answerActIdx]?.results ?? []) as Record<string, unknown>[]),
    ...((batchResults[finishedActIdx]?.results ?? []) as Record<string, unknown>[]),
  ];
  if (committedRows.length === 0) {
    const committed = await db
      .prepare(`SELECT id, cursor, type, payload_json FROM run_activity WHERE id IN (?, ?) AND workspace_id = ?`)
      .bind(`act_${run.id}_answer`, `act_${run.id}_finished`, run.workspace_id)
      .all<Record<string, unknown>>();
    committedRows = committed.results ?? [];
  }
  for (const row of committedRows) {
    const cursor = Number(row['cursor']);
    if (!Number.isSafeInteger(cursor) || cursor <= 0) continue;
    const type = String(row['type']);
    let payload: unknown = null;
    try {
      payload = JSON.parse(String(row['payload_json'] ?? 'null'));
    } catch {
      continue;
    }
    liveChatBus.broadcast(run.workspace_id, run.chat_id, {
      name: 'activity',
      id: cursor,
      data: {
        schema_version: 1,
        id: String(row['id']),
        cursor,
        workspace_id: run.workspace_id,
        chat_id: run.chat_id,
        run_id: run.id,
        created_at: params.nowIso,
        type,
        payload,
      },
    });
  }
}

async function classifyCommitFailure(db: D1Database, run: LoadedRun, attemptId: string): Promise<ActorError> {
  const current = await loadRun(db, run.workspace_id, run.id);
  if (!current) return new ActorError('run_not_found', `Run '${run.id}' disappeared.`);
  if (current.status === 'succeeded') {
    return new ActorError('already_terminal', `Run '${run.id}' already completed.`);
  }
  if (current.status === 'cancelled') {
    return new ActorError('run_inactive', `Run '${run.id}' was cancelled.`);
  }
  if (current.attempt_id !== attemptId) {
    return new ActorError('stale_lease', 'Another attempt holds this run; this holder is stale.');
  }
  return new ActorError('stale_lease', 'Lease, fence, or membership no longer valid; holder is stale.');
}

/**
 * Fenced terminal failure. Used for poison inputs and deterministic handler
 * failures. The transition is guarded on the observed run status and attempt
 * so a stale attempt can never fail its successor's run. Returns false when
 * the observed state no longer holds (nothing was written).
 */
export async function failRunTerminal(
  db: D1Database,
  params: {
    run: LoadedRun;
    expectedStatus: string;
    expectedAttemptId: string | null;
    errorCode: string;
    errorMessage: string;
    outboxId: string | null;
    runStatus: 'failed' | 'partial';
    nowIso: string;
  },
): Promise<boolean> {
  const { run } = params;
  // Explicit null handling: build the attempt predicate literally rather than
  // relying on `IS ?` parameter binding.
  const attemptPredicate = params.expectedAttemptId === null ? `attempt_id IS NULL` : `attempt_id = ?`;
  const guardPredicate = `(SELECT 1 FROM agent_runs WHERE id = ? AND status = ? AND ${attemptPredicate})`;
  const guardBinds: Array<string | number | null> = [run.id, params.expectedStatus];
  if (params.expectedAttemptId !== null) guardBinds.push(params.expectedAttemptId);
  // Receipt-backed copy: the failure activity and the Telegram notice name
  // what actually committed, instead of a blanket "couldn't finish".
  const outcome = await summarizeRunOutcome(db, run.workspace_id, run.id);
  const batch: D1PreparedStatement[] = [
    db
      .prepare(`INSERT INTO acceptance_guards (id, guard_ok) VALUES (?, ${guardPredicate}) ON CONFLICT(id) DO UPDATE SET guard_ok = excluded.guard_ok`)
      .bind(`guard_fail_${run.workspace_id}`, ...guardBinds),
    db
      .prepare(
        `UPDATE agent_runs SET status = ?, error_code = ?, error_message = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(params.runStatus, params.errorCode, params.errorMessage, params.nowIso, run.id),
  ];
  await appendActivity(batch, db, {
    workspaceId: run.workspace_id,
    chatId: run.chat_id,
    runId: run.id,
    cursorSelect: `(SELECT activity_cursor + 1 FROM chats WHERE id = ?)`,
    type: 'partial_failure',
    payload: {
      error_code: params.errorCode,
      error_message: params.errorMessage,
      committed_actions: outcome.committed,
      unfinished_steps: outcome.unfinished,
    },
    nowIso: params.nowIso,
  });
  batch.push(
    db
      .prepare(`UPDATE chats SET activity_cursor = activity_cursor + 1, last_activity_at = ?, updated_at = ? WHERE id = ?`)
      .bind(params.nowIso, params.nowIso, run.chat_id),
  );
  if (run.source_message_id) {
    batch.push(
      db
        .prepare(`UPDATE messages_in SET status = 'failed', error_message = ?, updated_at = ? WHERE id = ?`)
        .bind(params.errorMessage, params.nowIso, run.source_message_id),
    );
  }
  if (params.outboxId) {
    if (params.expectedAttemptId) {
      batch.push(
        db
          .prepare(
            `UPDATE outbox SET status = 'failed_known', last_error = ?, last_attempt_at = ?, updated_at = ? WHERE id = ?
             AND (claimed_by IS NULL OR claimed_by = ?)`,
          )
          .bind(params.errorMessage, params.nowIso, params.nowIso, params.outboxId, params.expectedAttemptId),
      );
    } else {
      batch.push(
        db
          .prepare(
            `UPDATE outbox SET status = 'failed_known', last_error = ?, last_attempt_at = ?, updated_at = ? WHERE id = ?`,
          )
          .bind(params.errorMessage, params.nowIso, params.nowIso, params.outboxId),
      );
    }
  }
  if (params.expectedAttemptId) {
    batch.push(
      db
        .prepare(
          `UPDATE workspaces SET lease_owner = NULL, lease_attempt_id = NULL, lease_expires_at = NULL
           WHERE id = ? AND lease_owner = ? AND lease_attempt_id = ?`,
        )
        .bind(run.workspace_id, params.expectedAttemptId, params.expectedAttemptId),
    );
  }
  const failureMarkup: TelegramReplyMarkup =
    params.errorCode === 'model_unavailable'
      ? { inline_keyboard: [[{ text: 'Switch model', callback_data: 'cb:model:list' }]] }
      : { inline_keyboard: [[{ text: '↻ Retry', callback_data: `cb:retry:${run.id}` }]] };
  batch.push(
    ...(await telegramDeliveryStatements(db, {
      run,
      kind: 'failure',
      key: run.id,
      text: telegramFailureCopy(params.runStatus, params.errorCode, outcome.committed, outcome.unfinished),
      replyMarkup: failureMarkup,
    })),
  );
  try {
    await db.batch(batch);
    return true;
  } catch (err) {
    if (isGuardFailure(err)) return false;
    throw err;
  }
}

/**
 * Parks a run waiting for human input and releases the workspace slot.
 * Other members continue; the answer resumes via resumeRun.
 */
async function waitForInput(
  db: D1Database,
  params: {
    run: LoadedRun;
    attemptId: string;
    fence: number;
    question: string;
    intendedOperation: string;
    missingFields: string[];
    candidates: unknown;
    pendingOperation?: unknown;
    requesterUserId: string;
    outboxId: string | null;
    nowIso: string;
  },
): Promise<void> {
  const { run } = params;
  const revRow = await db
    .prepare(`SELECT business_revision FROM workspaces WHERE id = ?`)
    .bind(run.workspace_id)
    .first<{ business_revision: number }>();
  // Idempotent: a redispatch that reuses a recorded question must not create
  // a duplicate pending clarification or a duplicate question activity. The
  // canonical pending row is resolved in both branches so the question
  // delivery always targets the actual pending clarification.
  const existingPending = await db
    .prepare(`SELECT id FROM pending_clarifications WHERE run_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1`)
    .bind(run.id)
    .first<{ id: string }>();
  const alreadyPending = existingPending !== null;
  const clarificationId = existingPending ? String(existingPending.id) : `clr_${crypto.randomUUID()}`;

  const batch: D1PreparedStatement[] = [
    db
      .prepare(`INSERT INTO acceptance_guards (id, guard_ok) VALUES (?, ${holderGuardSql()}) ON CONFLICT(id) DO UPDATE SET guard_ok = excluded.guard_ok`)
      .bind(
        `guard_input_${run.workspace_id}`,
        run.id,
        params.attemptId,
        params.fence,
        params.fence,
        params.attemptId,
        params.attemptId,
        params.nowIso,
      ),
    db
      .prepare(`UPDATE agent_runs SET status = 'waiting_for_input', updated_at = ? WHERE id = ?`)
      .bind(params.nowIso, run.id),
  ];
  if (!alreadyPending) {
    batch.push(
      db
        .prepare(
          `INSERT INTO pending_clarifications
             (id, workspace_id, chat_id, run_id, source_message_id, requester_user_id, question,
              intended_operation, missing_fields, candidates_json, operation_payload_json, source_revision, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        )
        .bind(
          clarificationId,
          run.workspace_id,
          run.chat_id,
          run.id,
          run.source_message_id,
          params.requesterUserId,
          params.question,
          params.intendedOperation,
          JSON.stringify(params.missingFields),
          params.candidates === undefined ? null : JSON.stringify(params.candidates),
          params.pendingOperation === undefined ? null : JSON.stringify(params.pendingOperation),
          Number(revRow?.business_revision ?? 0),
          params.nowIso,
          params.nowIso,
        ),
    );
    await appendActivity(batch, db, {
      workspaceId: run.workspace_id,
      chatId: run.chat_id,
      runId: run.id,
      cursorSelect: `(SELECT activity_cursor + 1 FROM chats WHERE id = ?)`,
      type: 'clarification_required',
      payload: { question: params.question, missing_fields: params.missingFields },
      nowIso: params.nowIso,
    });
    batch.push(
      db
        .prepare(`UPDATE chats SET activity_cursor = activity_cursor + 1, last_activity_at = ?, updated_at = ? WHERE id = ?`)
        .bind(params.nowIso, params.nowIso, run.chat_id),
    );
  }
  if (run.source_message_id) {
    batch.push(
      db
        .prepare(`UPDATE messages_in SET status = 'waiting_for_input', updated_at = ? WHERE id = ?`)
        .bind(params.nowIso, run.source_message_id),
    );
  }
  if (params.outboxId) {
    // Dispatch of this item is complete; the answer schedules a continuation.
    // Only our own intent is marked delivered.
    batch.push(
      db
        .prepare(
          `UPDATE outbox SET status = 'delivered', last_attempt_at = ?, updated_at = ? WHERE id = ?
           AND (claimed_by IS NULL OR claimed_by = ?)`,
        )
        .bind(params.nowIso, params.nowIso, params.outboxId, params.attemptId),
    );
  }
  // The parked question gets its delivery once, in the same parking
  // transition, targeting the canonical pending clarification. A redispatch
  // reuses the identical delivery key, so nothing is sent twice.
  // Attach compact index-based inline buttons (<=64 bytes) when 2-6 string candidates exist.
  let questionMarkup: TelegramReplyMarkup | null = null;
  if (Array.isArray(params.candidates)) {
    const strCandidates = params.candidates
      .filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
      .slice(0, 6);
    if (strCandidates.length >= 2) {
      const btnRows: Array<Array<{ text: string; callback_data: string }>> = [];
      for (let i = 0; i < strCandidates.length; i += 2) {
        btnRows.push(
          strCandidates.slice(i, i + 2).map((label, offset) => ({
            text: label.trim().slice(0, 32),
            callback_data: `cb:cl:${clarificationId}:${i + offset}`,
          })),
        );
      }
      questionMarkup = { inline_keyboard: btnRows };
    }
  }
  batch.push(
    ...(await telegramDeliveryStatements(db, {
      run,
      kind: 'question',
      key: clarificationId,
      text: params.question,
      clarificationId,
      replyMarkup: questionMarkup,
    })),
  );
  batch.push(
    db
      .prepare(
        `UPDATE workspaces SET lease_owner = NULL, lease_attempt_id = NULL, lease_expires_at = NULL
         WHERE id = ? AND lease_owner = ? AND lease_attempt_id = ?`,
      )
      .bind(run.workspace_id, params.attemptId, params.attemptId),
  );

  try {
    await db.batch(batch);
  } catch (err) {
    if (isGuardFailure(err)) {
      throw await classifyCommitFailure(db, run, params.attemptId);
    }
    throw err;
  }
}

/**
 * Dispatches one pending outbox item: claims it, pins its run under a fresh
 * lease, executes one bounded turn, and commits exactly once.
 */
export async function dispatchOutboxItem(
  db: D1Database,
  outboxId: string,
  workspaceId: string,
  options: DispatchOptions & { prefetchedItem?: Record<string, unknown> } = {},
): Promise<DispatchResult> {
  const handler = options.handler ?? EchoHandler;
  const maxAttempts = options.maxAttempts ?? 3;
  const now = makeNow(options);
  const attemptId = `att_${crypto.randomUUID()}`;

  const item =
    options.prefetchedItem ??
    (await db
      .prepare(
        `SELECT id, payload_json, status, attempt_count, max_attempts
         FROM outbox WHERE id = ? AND workspace_id = ?`,
      )
      .bind(outboxId, workspaceId)
      .first<Record<string, unknown>>());
  if (!item) {
    return { status: 'not_found', run_id: null };
  }
  if (String(item['status']) === 'sending') {
    // Owned by a live dispatch; a duplicate delivery backs off.
    return { status: 'contended', run_id: null };
  }
  if (String(item['status']) !== 'pending') {
    // delivered, failed_known, or cancelled: the recorded outcome stands.
    return { status: 'already_done', run_id: null };
  }

  const claim = await db
    .prepare(
      `UPDATE outbox SET status = 'sending', claimed_by = ?, last_attempt_at = ?, updated_at = ?
       WHERE id = ? AND status = 'pending'`,
    )
    .bind(attemptId, now(), now(), outboxId)
    .run();
  if ((claim.meta.changes ?? 0) !== 1) {
    return { status: 'contended', run_id: null };
  }

  let payload: { run_id?: string };
  try {
    payload = JSON.parse(String(item['payload_json'])) as { run_id?: string };
  } catch {
    await db
      .prepare(`UPDATE outbox SET status = 'failed_known', last_error = ?, updated_at = ? WHERE id = ?`)
      .bind('Outbox payload is not valid JSON.', now(), outboxId)
      .run();
    return { status: 'failed', run_id: null, detail: 'poison' };
  }

  if (!payload.run_id) {
    await db
      .prepare(`UPDATE outbox SET status = 'failed_known', last_error = ?, updated_at = ? WHERE id = ?`)
      .bind('Outbox payload has no run_id.', now(), outboxId)
      .run();
    return { status: 'failed', run_id: null, detail: 'poison' };
  }

  // Batch run metadata, pending transcription check, source message actor,
  // membership check, source text, and clarification answer in ONE D1 roundtrip.
  const loadBatch = await db.batch([
    db
      .prepare(
        `SELECT id, workspace_id, chat_id, source_message_id, source_job_id, status, attempt_id, lease_fence
         FROM agent_runs WHERE id = ? AND workspace_id = ?`,
      )
      .bind(payload.run_id, workspaceId),
    db
      .prepare(
        `SELECT 1 AS pending FROM media_transcriptions t
         JOIN chat_messages m ON m.media_id = t.media_id
         WHERE m.run_id = ? AND t.route = 'groq_stt' AND t.state IN ('pending', 'running') LIMIT 1`,
      )
      .bind(payload.run_id),
    db
      .prepare(
        `SELECT m.user_id, m.raw_payload,
                EXISTS (SELECT 1 FROM workspace_users wu WHERE wu.workspace_id = ? AND wu.user_id = m.user_id) AS is_member
         FROM agent_runs r
         JOIN messages_in m ON m.id = r.source_message_id
         WHERE r.id = ? AND r.workspace_id = ?`,
      )
      .bind(workspaceId, payload.run_id, workspaceId),
    db
      .prepare(
        `SELECT content_text, channel, author_kind FROM chat_messages
         WHERE run_id = ? ORDER BY sequence ASC LIMIT 1`,
      )
      .bind(payload.run_id),
    db
      .prepare(
        `SELECT resolution_response, answer_message_id FROM pending_clarifications
         WHERE run_id = ? AND status = 'resolved' AND resolution_response IS NOT NULL
         ORDER BY resolved_at DESC LIMIT 1`,
      )
      .bind(payload.run_id),
  ]);
  const rawRun = ((loadBatch[0]?.results ?? [])[0] as Record<string, unknown> | undefined) ?? null;
  const run: LoadedRun | null = rawRun
    ? {
        id: String(rawRun['id']),
        workspace_id: String(rawRun['workspace_id']),
        chat_id: String(rawRun['chat_id']),
        source_message_id: rawRun['source_message_id'] ? String(rawRun['source_message_id']) : null,
        source_job_id: rawRun['source_job_id'] ? String(rawRun['source_job_id']) : null,
        status: String(rawRun['status']),
        attempt_id: rawRun['attempt_id'] ? String(rawRun['attempt_id']) : null,
        lease_fence: Number(rawRun['lease_fence'] ?? 0),
      }
    : null;
  if (!run) {
    await db
      .prepare(`UPDATE outbox SET status = 'failed_known', last_error = ?, updated_at = ? WHERE id = ?`)
      .bind(`Run '${payload.run_id}' not found.`, now(), outboxId)
      .run();
    return { status: 'failed', run_id: payload.run_id, detail: 'run_not_found' };
  }
  if (isTerminal(run.status)) {
    await db
      .prepare(`UPDATE outbox SET status = 'delivered', updated_at = ? WHERE id = ?`)
      .bind(now(), outboxId)
      .run();
    return { status: 'already_done', run_id: run.id };
  }
  if (run.status !== 'queued') {
    // Held or waiting elsewhere; leave the item for its owner/recovery.
    // Lease contention and non-queued states never consume the execution
    // budget: attempt_count is only incremented once this dispatch actually
    // pins and begins execution below. Only reset our own claim; a successor's
    // row is never touched.
    await db
      .prepare(
        `UPDATE outbox SET status = 'pending', updated_at = ? WHERE id = ? AND status = 'sending'
         AND (claimed_by IS NULL OR claimed_by = ?)`,
      )
      .bind(now(), outboxId, attemptId)
      .run();
    return { status: 'deferred', run_id: run.id };
  }

  // A voice run waits for its durable transcript.
  const transcriptPending = ((loadBatch[1]?.results ?? [])[0] ?? null) !== null;
  if (transcriptPending) {
    await db
      .prepare(
        `UPDATE outbox SET status = 'pending', updated_at = ? WHERE id = ? AND status = 'sending'
         AND (claimed_by IS NULL OR claimed_by = ?)`,
      )
      .bind(now(), outboxId, attemptId)
      .run();
    return { status: 'deferred', run_id: run.id, detail: 'transcript_pending' };
  }

  // Revoked membership denies dispatch: the actor is gone, so the run fails
  // visibly instead of executing without authority.
  const actorRow = (loadBatch[2]?.results ?? [])[0] as { user_id?: string | null; raw_payload?: string | null; is_member?: number } | undefined;
  const actorUserId = actorRow?.user_id ? String(actorRow.user_id) : null;
  if (actorUserId && Number(actorRow?.is_member ?? 0) !== 1) {
    const failed = await failRunTerminal(db, {
      run,
      expectedStatus: 'queued',
      expectedAttemptId: run.attempt_id,
      errorCode: 'member_removed',
      errorMessage: 'Run actor is no longer a workspace member.',
      outboxId,
      runStatus: 'failed',
      nowIso: now(),
    });
    return failed
      ? { status: 'failed', run_id: run.id, detail: 'member_removed' }
      : { status: 'deferred', run_id: run.id, detail: 'stale_attempt' };
  }
  const prefetchedMsgRow = (loadBatch[3]?.results ?? [])[0] as Record<string, unknown> | undefined;
  const prefetchedAnswerRow = (loadBatch[4]?.results ?? [])[0] as { resolution_response?: string | null; answer_message_id?: string | null } | undefined;
  const prefetchedSource = (() => {
    if (!run.source_message_id) return { text: '', channel: 'system', sourceTrust: 'member' as const };
    if (!prefetchedMsgRow) return { text: '', channel: 'web', sourceTrust: 'member' as const };
    const authorKind = prefetchedMsgRow['author_kind'];
    const sourceTrust: 'member' | 'forwarded_client' | 'memory' = authorKind === 'member' ? 'member' : 'forwarded_client';
    let recordsContext: RecordsContext | undefined;
    try {
      if (actorRow?.raw_payload) {
        const canonical = JSON.parse(actorRow.raw_payload) as { records_context?: unknown };
        if (typeof canonical.records_context === 'string') {
          const parsed: unknown = JSON.parse(canonical.records_context);
          const check = validateRecordsContext(parsed);
          if (check.valid) recordsContext = parsed as RecordsContext;
        }
      }
    } catch {
      recordsContext = undefined;
    }
    return {
      text: String(prefetchedMsgRow['content_text'] ?? ''),
      channel: String(prefetchedMsgRow['channel'] ?? 'web'),
      sourceTrust,
      ...(recordsContext ? { recordsContext } : {}),
    };
  })();
  const prefetchedAnswer = prefetchedAnswerRow?.resolution_response
    ? {
        text: String(prefetchedAnswerRow.resolution_response),
        messageId: prefetchedAnswerRow.answer_message_id ? String(prefetchedAnswerRow.answer_message_id) : null,
      }
    : null;

  const lease = await claimWorkspaceLease(db, {
    workspaceId,
    attemptId,
    ttlSeconds: options.leaseTtlSeconds,
    nowIso: now(),
  });
  if (!lease) {
    // Lease contention defers without consuming the execution budget.
    // Only our own claim is reset; a successor's intent is never touched.
    await db
      .prepare(
        `UPDATE outbox SET status = 'pending', updated_at = ? WHERE id = ? AND status = 'sending'
         AND (claimed_by IS NULL OR claimed_by = ?)`,
      )
      .bind(now(), outboxId, attemptId)
      .run();
    return { status: 'deferred', run_id: run.id };
  }

  const pinned = await (async () => {
    if (options.testHooks?.beforePin) {
      await options.testHooks.beforePin({ attemptId, outboxId });
    }
    return pinRun(db, run, attemptId, lease.fence, now());
  })();
  if (!pinned) {
    await releaseWorkspaceLease(db, { workspaceId, attemptId });
    // Lost the pinning race (run no longer queued or lease no longer held):
    // defer without consuming budget and without touching a successor's row.
    await db
      .prepare(
        `UPDATE outbox SET status = 'pending', updated_at = ? WHERE id = ? AND status = 'sending'
         AND (claimed_by IS NULL OR claimed_by = ?)`,
      )
      .bind(now(), outboxId, attemptId)
      .run();
    return { status: 'deferred', run_id: run.id };
  }

  // Execution budget is consumed only once this dispatch actually begins
  // execution (lease held + run pinned). The counter is owned: a paused
  // dispatcher that lost its intent to a successor affects zero rows and
  // aborts instead of inflating the successor's failure budget.
  if (options.testHooks?.beforeIncrement) {
    await options.testHooks.beforeIncrement({ attemptId, outboxId });
  }
  const countedBatch = await db.batch([
    db
      .prepare(
        `UPDATE outbox SET attempt_count = attempt_count + 1, last_attempt_at = ?, updated_at = ? WHERE id = ?
         AND status = 'sending' AND (claimed_by IS NULL OR claimed_by = ?)
         RETURNING attempt_count, max_attempts`,
      )
      .bind(now(), now(), outboxId, attemptId),
  ]);
  const countedRow = ((countedBatch[0]?.results ?? [])[0] as { attempt_count?: number; max_attempts?: number | null } | undefined) ?? null;
  if (!countedRow && (countedBatch[0]?.meta?.changes ?? 0) !== 1) {
    // Intent no longer ours (recovery + successor took over between pin and
    // count): stop without running the handler. The pinned run is still ours,
    // so requeue it for a clean retry rather than leaking a running owner.
    await requeueAsHolder(db, { workspaceId, runId: run.id, attemptId, outboxId, nowIso: now() });
    return { status: 'deferred', run_id: run.id, detail: 'stale_attempt' };
  }
  const attempts = Number(countedRow?.attempt_count ?? 1);
  const itemMax = Number(countedRow?.max_attempts ?? item['max_attempts'] ?? maxAttempts);
  if (attempts > itemMax) {
    const failed = await failRunTerminal(db, {
      run: await loadRun(db, workspaceId, run.id).then((r) => r ?? run),
      expectedStatus: 'running',
      expectedAttemptId: attemptId,
      errorCode: 'poison',
      errorMessage: `Run exceeded ${itemMax} dispatch attempts.`,
      outboxId,
      runStatus: 'failed',
      nowIso: now(),
    });
    return failed
      ? { status: 'failed', run_id: run.id, detail: 'poison' }
      : { status: 'deferred', run_id: run.id, detail: 'stale_attempt' };
  }

  // Persist the logical turn step BEFORE executing: a replay finds the
  // receipt and never re-runs the handler for the same source. Receipts are
  // attempt-owned, so a successor's records can never be overwritten.
  const stepArgs = { source_message_id: run.source_message_id, source_job_id: run.source_job_id };
  let outcome: TurnOutcome;
  let leaseExpiresAtMs = Date.parse(lease.expires_at);
  const turnSourceChannel = prefetchedSource.channel;
  // Classified by the execution renewal tick when it interrupts its turn;
  // consulted by the post-turn handoff before believing an aborted outcome.
  let renewalInterrupted: RenewalInterruption | null = null;
  try {
    const persisted = await persistStep(db, {
      runId: run.id,
      workspaceId,
      stepIndex: 0,
      toolName: `turn:${handler.name}`,
      args: stepArgs,
      attemptId,
      fence: lease.fence,
      nowIso: now(),
      initialStatus: 'running',
    });
    let recorded: TurnOutcome | null = null;
    if (persisted.replay && persisted.step.status === 'succeeded' && persisted.step.result_json) {
      // Attempt-owned turn receipts: only the attempt that recorded an
      // outcome may replay it, so duplicate deliveries never re-run the
      // handler for the same source. A successor attempt (retry, recovery,
      // resumed answer) always re-executes: replaying a predecessor's
      // recorded failure would loop a retried run on its old outcome, and
      // tool-level receipts already keep the re-execution side-effect free.
      if (persisted.step.attempt_id === null || persisted.step.attempt_id === attemptId) {
        recorded = JSON.parse(persisted.step.result_json) as TurnOutcome;
      }
    }
    // A recorded continuation always re-executes: progress lives in the
    // checkpoint steps, and replaying the receipt would loop forever.
    // A recorded question re-executes only once its clarification is spent
    // (resolved, with nothing pending).
    let reusable = false;
    if (recorded !== null) {
      if (recorded.kind === 'continuation') {
        reusable = false;
      } else if (recorded.kind === 'needs_input') {
        const clar = await clarificationState(db, run.id);
        reusable = !(clar.hasResolved && !clar.hasPending);
      } else {
        reusable = true;
      }
    }
    if (reusable && recorded !== null) {
      outcome = recorded;
    } else {
      if (persisted.replay) {
        if (persisted.step.attempt_id !== null && persisted.step.attempt_id !== attemptId) {
          // Re-executing a predecessor's spent receipt: adopt it first so the
          // successor owns the row it is about to rewrite.
          await adoptStep(db, persisted.step.id, attemptId, { fence: lease.fence, nowIso: now() });
        }
        await markStepRunning(db, persisted.step.id, attemptId, { fence: lease.fence, nowIso: now() });
      }
      const source = prefetchedSource;
      const answer = prefetchedAnswer;
      const turnAbort = new AbortController();
      inflightTurnControllers.set(run.id, turnAbort);
      // Execution-owned coarse lease renewal: a two-round slice with retries
      // and backoff can legitimately outlast the 120s TTL before the
      // post-turn renewal below. Renew serially about once a minute with the
      // real clock while the turn executes. Every interruption is classified:
      // 'lease_lost' (authority gone), 'renewal_error' (transient write
      // failure, authority unknown), or 'stale' (stopped, stolen, or
      // member-revoked while the lease looks live). The post-turn handoff
      // re-verifies ownership and routes through holder-scoped requeue before
      // believing an aborted outcome — a renewal interruption is never a user
      // Stop. One bounded D1 write per minute of actual execution, plus one
      // ownership read per tick. Never renew from token/preview/SSE callbacks.
      const LEASE_RENEW_INTERVAL_MS = options.leaseRenewIntervalMs ?? 60_000;
      let leaseRenewTimer: ReturnType<typeof setInterval> | null = null;
      let leaseRenewChain: Promise<void> = Promise.resolve();
      renewalInterrupted = null;
      const stopLeaseRenewal = async (): Promise<void> => {
        if (leaseRenewTimer) {
          clearInterval(leaseRenewTimer);
          leaseRenewTimer = null;
        }
        await leaseRenewChain;
      };
      leaseRenewTimer = setInterval(() => {
        leaseRenewChain = leaseRenewChain
          .then(async () => {
            if (turnAbort.signal.aborted) return;
            const tickNow = new Date().toISOString();
            // Ownership first: a stopped, stolen, or member-revoked turn must
            // not keep spending on provider work, even while its lease looks
            // live. Commit guards would refuse its writes; this stops the
            // spend itself.
            let active: boolean | null = null;
            try {
              if (options.testHooks?.beforeRenewal) {
                await options.testHooks.beforeRenewal({ attemptId, outboxId, phase: 'check' });
              }
              active = await holderActiveForRenewal(db, { runId: run.id, attemptId, fence: lease.fence, nowIso: tickNow });
            } catch {
              // Authority unverified: a failed run/membership read must not
              // let execution continue on an unproven lease, even if the
              // UPDATE below would succeed. Classify the interruption and
              // abort; the post-turn handoff re-verifies ownership before
              // believing the aborted outcome. Commit guards keep protecting
              // business writes.
              renewalInterrupted = 'renewal_error';
              if (!turnAbort.signal.aborted) turnAbort.abort();
              return;
            }
            if (active === false) {
              renewalInterrupted = 'stale';
              if (!turnAbort.signal.aborted) turnAbort.abort();
              return;
            }
            try {
              if (options.testHooks?.beforeRenewal) {
                await options.testHooks.beforeRenewal({ attemptId, outboxId, phase: 'write' });
              }
              const renewedLease = await renewWorkspaceLease(db, {
                workspaceId,
                attemptId,
                ttlSeconds: options.leaseTtlSeconds,
                nowIso: tickNow,
              });
              leaseExpiresAtMs = Date.parse(renewedLease.expires_at);
            } catch (err) {
              // LeaseError means authority is gone; any other failure is a
              // transient write error with unknown authority. Both abort
              // provider spend; the post-turn handoff re-verifies ownership
              // before believing the aborted outcome.
              renewalInterrupted = err instanceof LeaseError ? 'lease_lost' : 'renewal_error';
              if (!turnAbort.signal.aborted) turnAbort.abort();
            }
          })
          .catch(() => {
            // Unreachable in practice (every step above is guarded), but a
            // renewal interruption must never surface as an unhandled
            // rejection: fail closed into ownership-checked recovery.
            if (renewalInterrupted === null) renewalInterrupted = 'renewal_error';
            if (!turnAbort.signal.aborted) turnAbort.abort();
          });
      }, LEASE_RENEW_INTERVAL_MS);
      try {
        outcome = await handler.runTurn({
          db,
          workspaceId,
          runId: run.id,
          attemptId,
          fence: lease.fence,
          chatId: run.chat_id,
          sourceMessageId: run.source_message_id,
          sourceJobId: run.source_job_id,
          sourceText: source.text,
          channel: source.channel,
          sourceTrust: source.sourceTrust,
          recordsContext: source.recordsContext,
          answerText: answer?.text ?? null,
          answerMessageId: answer?.messageId ?? null,
          signal: turnAbort.signal,
        });
      } finally {
        if (inflightTurnControllers.get(run.id) === turnAbort) {
          inflightTurnControllers.delete(run.id);
        }
        await stopLeaseRenewal();
      }
      await completeStep(db, persisted.step.id, attemptId, {
        resultJson: JSON.stringify(outcome),
        fence: lease.fence,
        nowIso: now(),
      });
    }
  } catch (err) {
    if (err instanceof StepError) {
      // If the lease expired mid-turn while this attempt still owns the run,
      // requeue as holder so the turn can retry with a fresh lease.
      // If the run was stopped or stolen by another attempt, touch nothing.
      const runRow = await db
        .prepare(`SELECT attempt_id, status FROM agent_runs WHERE id = ?`)
        .bind(run.id)
        .first<{ attempt_id: string | null; status: string }>();
      if (runRow?.status === 'running' && runRow.attempt_id === attemptId) {
        const requeued = await requeueAsHolder(db, {
          workspaceId,
          runId: run.id,
          attemptId,
          outboxId,
          nowIso: now(),
        });
        if (requeued) {
          return { status: 'deferred', run_id: run.id, detail: 'lease_lost' };
        }
      }
      return { status: 'deferred', run_id: run.id, detail: err.code };
    }
    // Unexpected handler failure: requeue while attempts remain, else poison.
    // Every write is gated on this attempt still owning the run.
    if (attempts >= itemMax) {
      const anySucceeded = await db
        .prepare(`SELECT 1 FROM run_steps WHERE run_id = ? AND status = 'succeeded' LIMIT 1`)
        .bind(run.id)
        .first();
      const failed = await failRunTerminal(db, {
        run,
        expectedStatus: 'running',
        expectedAttemptId: attemptId,
        errorCode: 'handler_error',
        errorMessage: err instanceof Error ? err.message : String(err),
        outboxId,
        runStatus: anySucceeded ? 'partial' : 'failed',
        nowIso: now(),
      });
      return failed
        ? { status: 'failed', run_id: run.id, detail: 'handler_error' }
        : { status: 'deferred', run_id: run.id, detail: 'stale_attempt' };
    }
    const requeued = await requeueAsHolder(db, {
      workspaceId,
      runId: run.id,
      attemptId,
      outboxId,
      nowIso: now(),
    });
    return requeued
      ? { status: 'deferred', run_id: run.id, detail: 'retry' }
      : { status: 'deferred', run_id: run.id, detail: 'stale_attempt' };
  }

  // A renewal interruption aborts provider spend mid-turn, so the handler
  // outcome that follows may be spurious — e.g. a transient D1 write error
  // while the lease stayed live. Re-verify ownership and route through the
  // holder-scoped requeue before committing a terminal failure. The requeue
  // guard only fires while this attempt still owns a running run: a real
  // user Stop (cancelled) or a successor's takeover falls through to the
  // guarded commits below, which refuse stale writes. Renewal interruption
  // is therefore never reported as an explicit user Stop, and never revives
  // expired or stolen authority.
  if (renewalInterrupted && outcome.kind === 'failed') {
    const requeued = await requeueAsHolder(db, {
      workspaceId,
      runId: run.id,
      attemptId,
      outboxId,
      nowIso: now(),
    });
    if (requeued) {
      return {
        status: 'deferred',
        run_id: run.id,
        detail: renewalInterrupted === 'lease_lost' ? 'lease_lost' : 'retry',
      };
    }
  }

  // Renew before committing when custom clock/TTL is active or <30s remain on
  // the lease. With default live clock and >30s left, the atomic holderGuardSql
  // inside completeRun/waitForInput already verifies w.lease_expires_at > nowIso.
  const canSkipPreCommitRenew =
    options.leaseTtlSeconds === undefined &&
    options.clock === undefined &&
    options.nowIso === undefined &&
    Number.isFinite(leaseExpiresAtMs) &&
    leaseExpiresAtMs - Date.now() > 30_000;
  if (!canSkipPreCommitRenew) {
    try {
      await renewWorkspaceLease(db, { workspaceId, attemptId, ttlSeconds: options.leaseTtlSeconds, nowIso: now() });
    } catch {
      // Lost the lease mid-turn: requeue only if this attempt still owns the
      // run; a successor's state is never clobbered.
      const requeued = await requeueAsHolder(db, {
        workspaceId,
        runId: run.id,
        attemptId,
        outboxId,
        nowIso: now(),
      });
      return { status: 'deferred', run_id: run.id, detail: requeued ? 'lease_lost' : 'stale_attempt' };
    }
  }

  try {
    if (outcome.kind === 'completed') {
      await completeRun(db, {
        run,
        attemptId,
        fence: lease.fence,
        replyText: outcome.replyText,
        channel: turnSourceChannel,
        outboxId,
        nowIso: now(),
      });
      return { status: 'completed', run_id: run.id };
    }
    if (outcome.kind === 'needs_input') {
      const requester = await db
        .prepare(`SELECT user_id FROM messages_in WHERE id = ?`)
        .bind(run.source_message_id)
        .first<{ user_id: string | null }>();
      await waitForInput(db, {
        run,
        attemptId,
        fence: lease.fence,
        question: outcome.question,
        intendedOperation: outcome.intendedOperation,
        missingFields: outcome.missingFields,
        candidates: outcome.candidates,
        pendingOperation: outcome.pendingOperation,
        requesterUserId: requester?.user_id ?? '',
        outboxId,
        nowIso: now(),
      });
      return { status: 'waiting_for_input', run_id: run.id };
    }
    if (outcome.kind === 'continuation') {
      // Bounded slice: only a current holder may checkpoint and requeue.
      if (!(await holderStillOwns(db, run.id, attemptId, now()))) {
        return { status: 'deferred', run_id: run.id, detail: 'stale_attempt' };
      }
      const checkpointIndex = await nextStepIndex(db, run.id);
      const persisted = await persistStep(db, {
        runId: run.id,
        workspaceId,
        stepIndex: checkpointIndex,
        toolName: 'checkpoint',
        args: { progress: outcome.progressJson },
        attemptId,
        fence: lease.fence,
        nowIso: now(),
      });
      if (!persisted.replay && persisted.step.attempt_id === attemptId) {
        await completeStep(db, persisted.step.id, attemptId, {
          resultJson: outcome.progressJson,
          fence: lease.fence,
          nowIso: now(),
        });
      }
      const requeued = await requeueAsHolder(db, {
        workspaceId,
        runId: run.id,
        attemptId,
        outboxId,
        nowIso: now(),
      });
      if (requeued) {
        // A planned continuation is not a failed attempt: refund the claim
        // so long checkpoint chains are not mistaken for poison. Only refund
        // our own intent.
        await db
          .prepare(
            `UPDATE outbox SET attempt_count = attempt_count - 1, updated_at = ? WHERE id = ? AND status = 'pending'
             AND (claimed_by IS NULL OR claimed_by = ?)`,
          )
          .bind(now(), outboxId, attemptId)
          .run();
      }
      return { status: 'deferred', run_id: run.id, detail: requeued ? 'checkpoint' : 'stale_attempt' };
    }
    const appliedReceipt = await db
      .prepare(`SELECT 1 FROM action_receipts WHERE workspace_id = ? AND run_id = ? AND result_status = 'applied' LIMIT 1`)
      .bind(run.workspace_id, run.id)
      .first();
    const finalRunStatus = appliedReceipt !== null ? 'partial' : 'failed';

    const failed = await failRunTerminal(db, {
      run,
      expectedStatus: 'running',
      expectedAttemptId: attemptId,
      errorCode: outcome.errorCode,
      errorMessage: outcome.errorMessage,
      outboxId,
      runStatus: finalRunStatus,
      nowIso: now(),
    });
    return failed
      ? { status: 'failed', run_id: run.id, detail: outcome.errorCode }
      : { status: 'deferred', run_id: run.id, detail: 'stale_attempt' };
  } catch (err) {
    if (err instanceof ActorError && (err.code === 'stale_lease' || err.code === 'run_inactive')) {
      return { status: 'deferred', run_id: run.id, detail: err.code };
    }
    if (err instanceof ActorError && err.code === 'already_terminal') {
      return { status: 'already_done', run_id: run.id };
    }
    throw err;
  }
}

/**
 * Dispatches pending outbox items for a workspace, oldest first, within a
 * bounded budget. Queue wake-up order never defines business order: the
 * oldest pending item wins regardless of arrival order.
 */
export async function dispatchWorkspace(
  db: D1Database,
  workspaceId: string,
  options: DispatchOptions & { budget?: number } = {},
): Promise<{ processed: number; results: DispatchResult[] }> {
  const budget = options.budget ?? 5;
  workerDebug('dispatch', 'workspace slice starting', { workspaceId, budget });
  const results: DispatchResult[] = [];
  for (let i = 0; i < budget; i++) {
    const next = await db
      .prepare(
        `SELECT id, payload_json, status, attempt_count, max_attempts FROM outbox
         WHERE workspace_id = ? AND destination = 'workspace_actor' AND status = 'pending'
         ORDER BY created_at ASC, id ASC LIMIT 1`,
      )
      .bind(workspaceId)
      .first<Record<string, unknown>>();
    if (!next) break;
    const nextId = String(next['id']);
    const result = await dispatchOutboxItem(db, nextId, workspaceId, { ...options, prefetchedItem: next });
    results.push(result);
    workerDebug('dispatch', 'outbox item settled', {
      workspaceId,
      outboxId: nextId,
      run_id: result.run_id,
      status: result.status,
      ...(result.detail ? { detail: result.detail } : {}),
    });
    if (result.status === 'deferred' || result.status === 'contended') break;
  }
  workerDebug('dispatch', 'workspace slice complete', { workspaceId, processed: results.length });
  return { processed: results.length, results };
}

/**
 * Aborting answer authorization: the answer source must still exist in this
 * workspace, still belong to the requesting member, and that member must
 * still hold membership — rechecked inside the committing transaction. Used
 * by standard resumption and by every cancellation path, so a removal
 * between the fast precheck and the commit fails the whole batch.
 */
const answerGuardSql = `(SELECT 1 FROM agent_runs r
   JOIN pending_clarifications c ON c.run_id = r.id
   JOIN messages_in am ON am.id = ?
   WHERE r.id = ? AND r.workspace_id = ? AND r.status = 'waiting_for_input'
     AND c.id = ? AND c.workspace_id = ? AND c.status = 'pending'
     AND am.workspace_id = r.workspace_id
     AND am.user_id = c.requester_user_id
     AND (c.chat_id IS NULL OR am.chat_id IS NULL OR am.chat_id = c.chat_id)
     AND EXISTS (
       SELECT 1 FROM workspace_users wu
       WHERE wu.workspace_id = r.workspace_id AND wu.user_id = am.user_id
     ))`;

function answerGuardInsert(
  db: D1Database,
  params: { workspaceId: string; runId: string; clarificationId: string; answerMessageId: string },
): D1PreparedStatement {
  return db
    .prepare(`INSERT INTO acceptance_guards (id, guard_ok) VALUES (?, ${answerGuardSql}) ON CONFLICT(id) DO UPDATE SET guard_ok = excluded.guard_ok`)
    .bind(
      `guard_answer_${params.workspaceId}`,
      params.answerMessageId,
      params.runId,
      params.workspaceId,
      params.clarificationId,
      params.workspaceId,
    );
}

/**
 * Resumes a run parked in waiting_for_input. The member's answer is stored
 * durably on the clarification row (response text + optional source message)
 * so a restarted handler receives the actual answer, not the original
 * request. Committed steps are never repeated thanks to step receipts.
 *
 * Specificity & Duplication:
 * - If clarificationId is given, targets that exact question; otherwise the
 *   run must have exactly one total clarification (single-question flow).
 *   Multi-question runs require an explicit clarificationId so a delayed or
 *   retried answer to Q1 can never resolve Q2.
 * - If answer.messageId was already recorded on a resolved clarification, returns replay outcome.
 * - The specific clarificationId is guarded in the transaction guard so an answer to Q1 cannot resolve Q2.
 * - When the clarification carries an operation payload from @otis/ledger, coordinates with
 *   resumePendingClarification to execute the ledger command atomically in the same batch.
 */
export async function resumeRun(
  db: D1Database,
  params: {
    workspaceId: string;
    runId: string;
    answer: ResumeAnswer;
    nowIso?: string;
    testHooks?: { afterPrecheck?: (info: { clarId: string; authorUserId: string }) => Promise<void> };
  },
): Promise<ResumeRunResult> {
  const nowIso = params.nowIso ?? new Date().toISOString();

  // 1. Check duplicate delivery by answer message ID
  if (params.answer.messageId) {
    const existingAnswer = await db
      .prepare(
        `SELECT id, status FROM pending_clarifications
         WHERE workspace_id = ? AND answer_message_id = ? AND status = 'resolved'`,
      )
      .bind(params.workspaceId, params.answer.messageId)
      .first<Record<string, unknown>>();
    if (existingAnswer) {
      return { resumed: false, replay: true, ...(params.answer.clarificationId ? { clarificationId: String(existingAnswer['id']) } : {}) };
    }
  }

  const run = await loadRun(db, params.workspaceId, params.runId);
  if (!run) {
    // The run is gone: any named question for it can never be answered, so
    // retire it instead of leaving a permanently failing question behind.
    if (params.answer.clarificationId) {
      await db
        .prepare(`UPDATE pending_clarifications SET status = 'superseded', updated_at = ? WHERE id = ? AND workspace_id = ? AND status = 'pending'`)
        .bind(nowIso, params.answer.clarificationId, params.workspaceId)
        .run();
    }
    return { resumed: false, failureReason: 'run_missing', runStatus: null };
  }
  if (run.status !== 'waiting_for_input') {
    if (isTerminal(run.status)) {
      // A terminal run can never consume its pending questions: supersede
      // them so answers stop failing forever against a dead question.
      await db
        .prepare(`UPDATE pending_clarifications SET status = 'superseded', updated_at = ? WHERE run_id = ? AND workspace_id = ? AND status = 'pending'`)
        .bind(nowIso, params.runId, params.workspaceId)
        .run();
    }
    return { resumed: false, failureReason: 'run_not_waiting', runStatus: run.status };
  }

  // 2. Locate target clarification
  let clar: Record<string, unknown> | null = null;
  if (params.answer.clarificationId) {
    clar = await db
      .prepare(
        `SELECT id, workspace_id, chat_id, run_id, requester_user_id, status, missing_fields, operation_payload_json, answer_message_id
         FROM pending_clarifications WHERE id = ? AND workspace_id = ? AND run_id = ?`,
      )
      .bind(params.answer.clarificationId, params.workspaceId, params.runId)
      .first<Record<string, unknown>>();
    if (!clar) return { resumed: false, failureReason: 'question_unknown' };
    if (clar['status'] !== 'pending') {
      if (clar['status'] === 'resolved' && params.answer.messageId && clar['answer_message_id'] === params.answer.messageId) {
        return { resumed: false, replay: true, ...(params.answer.clarificationId ? { clarificationId: String(clar['id']) } : {}) };
      }
      if (clar['status'] === 'resolved') {
        return { resumed: false, failureReason: 'question_resolved', clarificationId: String(clar['id']) };
      }
      return { resumed: false, failureReason: 'question_not_pending', clarificationId: String(clar['id']) };
    }
  } else {
    // No explicit question: only safe for single-question runs. If this run
    // ever asked more than one question, the caller must name which one the
    // answer resolves; otherwise a retried Q1 delivery could resolve Q2.
    const total = await db
      .prepare(`SELECT COUNT(*) AS n FROM pending_clarifications WHERE run_id = ? AND workspace_id = ?`)
      .bind(params.runId, params.workspaceId)
      .first<{ n: number }>();
    if (Number(total?.n ?? 0) !== 1) {
      return { resumed: false, failureReason: 'question_ambiguous' };
    }
    clar = await db
      .prepare(
        `SELECT id, workspace_id, chat_id, run_id, requester_user_id, status, missing_fields, operation_payload_json, answer_message_id
         FROM pending_clarifications WHERE run_id = ? AND workspace_id = ? AND status = 'pending'
         ORDER BY created_at DESC LIMIT 1`,
      )
      .bind(params.runId, params.workspaceId)
      .first<Record<string, unknown>>();
    if (!clar) return { resumed: false, failureReason: 'question_not_pending' };
  }

  const clarId = String(clar['id']);
  const requesterUserId = clar['requester_user_id'] ? String(clar['requester_user_id']) : null;

  // 3. Answer provenance: a persisted answer source is required. Its author is
  // derived server-side from messages_in, never trusted from the caller. The
  // source must belong to this workspace, match the clarification chat when
  // both carry one, and come from the requesting member. Membership is checked
  // here for a fast reject and repeated inside the committing transaction.
  if (!params.answer.messageId) {
    return { resumed: false, failureReason: 'answer_invalid' };
  }
  const answerMsg = await db
    .prepare(`SELECT workspace_id, chat_id, user_id FROM messages_in WHERE id = ?`)
    .bind(params.answer.messageId)
    .first<Record<string, unknown>>();
  if (!answerMsg || !answerMsg['user_id']) {
    return { resumed: false, failureReason: 'answer_invalid' };
  }
  if (String(answerMsg['workspace_id'] ?? '') !== params.workspaceId) {
    return { resumed: false, failureReason: 'answer_invalid' };
  }
  if (
    clar['chat_id'] &&
    answerMsg['chat_id'] &&
    String(answerMsg['chat_id']) !== String(clar['chat_id'])
  ) {
    return { resumed: false, failureReason: 'answer_invalid' };
  }
  const authorUserId = String(answerMsg['user_id']);
  if (params.answer.authorUserId && String(params.answer.authorUserId) !== authorUserId) {
    return { resumed: false, failureReason: 'answer_invalid' };
  }
  if (requesterUserId && authorUserId !== requesterUserId) {
    return { resumed: false, failureReason: 'answer_invalid' };
  }
  {
    const member = await db
      .prepare(`SELECT 1 FROM workspace_users WHERE workspace_id = ? AND user_id = ?`)
      .bind(params.workspaceId, authorUserId)
      .first();
    if (!member) return { resumed: false, failureReason: 'answer_invalid' };
  }

  if (params.testHooks?.afterPrecheck) {
    await params.testHooks.afterPrecheck({ clarId, authorUserId });
  }

  // 4. If clarification has a ledger operation_payload_json, execute ledger resumption.
  // Non-ledger control clarifications (such as bulk_operation confirmation) route to
  // standard resumption in section 5 so the agent loop can resume with approved scope.
  let isLedgerCommand = false;
  let pendingOpActionId: string | null = null;
  if (clar['operation_payload_json']) {
    try {
      const op = JSON.parse(String(clar['operation_payload_json']));
      if (op && typeof op === 'object' && op.command_name) {
        if (op.command_name !== 'bulk_operation') {
          isLedgerCommand = true;
        }
        if (op.action_id) {
          pendingOpActionId = String(op.action_id);
        }
      }
    } catch {
      // ignore
    }
  }

  // Continuation intents shared by every resume path below: exactly one
  // live execute_run wake plus source requeue, created only when none live.
  const outboxStmt = db
    .prepare(
      `INSERT INTO outbox (id, workspace_id, destination, topic, payload_json, status, created_at, updated_at)
       SELECT ?, ?, 'workspace_actor', 'execute_run', ?, 'pending', ?, ?
       WHERE NOT EXISTS (
         SELECT 1 FROM outbox WHERE workspace_id = ? AND status IN ('pending', 'sending')
           AND json_extract(payload_json, '$.run_id') = ?
       )`,
    )
    .bind(
      `out_${crypto.randomUUID()}`,
      params.workspaceId,
      JSON.stringify({ run_id: params.runId, resumed: true }),
      nowIso,
      nowIso,
      params.workspaceId,
      params.runId,
    );

  const msgInStmt = db
    .prepare(
      `UPDATE messages_in SET status = 'queued', updated_at = ?
       WHERE id = (SELECT source_message_id FROM agent_runs WHERE id = ?)`,
    )
    .bind(nowIso, params.runId);

  // 4b. Legacy fallback intent compatibility: pre-batch agent questions
  // stored {command: 'set_fields', params} without a versioned operation.
  // An explicit member answer normalizes the stored intent into a versioned
  // batch op instead of resolving the old question and rerunning the tool
  // from scratch. Declines cancel, anything ambiguous leaves the original
  // question pending, and verified already-committed children are excluded
  // before anything runs. Never upgrades arbitrary JSON into authority.
  let resolvedFieldsOverride: Record<string, unknown> | null = null;
  let normalizedOperation: PendingOperationPayload | null = null;
  let normalizedMissing: string[] | null = null;
  let questionDisposition: 'resolved' | 'cancelled' | null = null;
  if (!isLedgerCommand && clar['operation_payload_json']) {
    let fallback: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(String(clar['operation_payload_json'])) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !parsed['command_name'] && parsed['command'] === 'set_fields') {
        fallback = parsed;
      }
    } catch {
      fallback = null;
    }
    const fallbackParams = fallback?.['params'] as Record<string, unknown> | undefined;
    const fallbackFields = fallbackParams?.['fields'];
    if (fallback && typeof fallbackParams?.['entity_id'] === 'string' && Array.isArray(fallbackFields)) {
      const answerText = (params.answer.text || '').trim().toLowerCase();
      const entityId = String(fallbackParams['entity_id']);
      const items = (fallbackFields as Record<string, unknown>[]).filter(
        (f) => f && typeof f === 'object' && typeof f['field_name'] === 'string',
      );
      // Verified already-committed children (exact old payload hash under
      // this run) are excluded before anything runs.
      const committedHashes = new Set(
        (
          await db
            .prepare(
              `SELECT payload_hash FROM action_receipts
               WHERE workspace_id = ? AND run_id = ? AND command_name = 'set_field'
                 AND result_status IN ('applied', 'already_applied') LIMIT 50`,
            )
            .bind(params.workspaceId, params.runId)
            .all<{ payload_hash: string }>()
        ).results.map((r) => String(r.payload_hash)),
      );
      const remaining: { field_name: string; value: unknown; provenance: unknown }[] = [];
      for (const item of items) {
        const childHash = await sha256(
          JSON.stringify({
            commandName: 'set_field',
            args: {
              entity_id: entityId,
              field_name: String(item['field_name']),
              value: item['value'],
              provenance: item['provenance'],
            },
          }),
        );
        if (!committedHashes.has(childHash)) {
          remaining.push({
            field_name: String(item['field_name']),
            value: item['value'],
            provenance: item['provenance'],
          });
        }
      }
      const compatActionId = `act_compat_${clarId}`;
      const compatRev = await db
        .prepare(`SELECT business_revision FROM workspaces WHERE id = ?`)
        .bind(params.workspaceId)
        .first<{ business_revision: number }>();
      if (STATUS_DECLINE_WORDS.has(answerText)) {
        const saveable = remaining.filter((item) => item.field_name !== 'status');
        if (saveable.length === 0) {
          // Status-only decline: guarded plain cancel, no effects at all.
          try {
            await db.batch([
              answerGuardInsert(db, {
                workspaceId: params.workspaceId,
                runId: params.runId,
                clarificationId: clarId,
                answerMessageId: params.answer.messageId,
              }),
              db
                .prepare(
                  `UPDATE pending_clarifications
                   SET status = 'cancelled', resolution_response = ?, answer_message_id = ?, resolved_at = ?, updated_at = ?
                   WHERE id = ? AND status = 'pending'`,
                )
                .bind(params.answer.text, params.answer.messageId, nowIso, nowIso, clarId),
              db
                .prepare(
                  `UPDATE agent_runs SET status = 'queued', updated_at = ?
                   WHERE id = ? AND workspace_id = ? AND status = 'waiting_for_input'`,
                )
                .bind(nowIso, params.runId, params.workspaceId),
              outboxStmt,
              msgInStmt,
            ]);
          } catch (err) {
            if (isGuardFailure(err)) return { resumed: false, failureReason: 'answer_invalid' };
            throw err;
          }
          return { resumed: true, ...(params.answer.clarificationId ? { clarificationId: clarId } : {}) };
        }
        // Decline with independent facts: save the validated remainder
        // through the guarded writer while cancelling only the status.
        normalizedOperation = {
          version: 1,
          command_name: 'set_fields',
          action_id: compatActionId,
          args: { entity_id: entityId, fields: saveable, explicit_status_indexes: [] },
          missing_fields: [],
          source_revision: Number(compatRev?.business_revision ?? 0),
        };
        normalizedMissing = [];
        questionDisposition = 'cancelled';
        isLedgerCommand = true;
        pendingOpActionId = compatActionId;
        resolvedFieldsOverride = {};
      } else if (!STATUS_CONFIRM_WORDS.has(answerText)) {
        return { resumed: false, failureReason: 'answer_invalid' };
      } else if (remaining.length > 0) {
        // Affirmative: keep every field, approve every status in it.
        // Normalization stays in memory; the row sync commits inside the
        // same guarded transaction as the effects, so a rolled-back
        // approval can never arm a later answer.
        normalizedOperation = {
          version: 1,
          command_name: 'set_fields',
          action_id: compatActionId,
          args: {
            entity_id: entityId,
            fields: remaining,
            explicit_status_indexes: remaining
              .map((item, index) => (item.field_name === 'status' ? index : -1))
              .filter((index) => index >= 0),
          },
          missing_fields: [],
          source_revision: Number(compatRev?.business_revision ?? 0),
        };
        normalizedMissing = [];
        isLedgerCommand = true;
        pendingOpActionId = compatActionId;
        resolvedFieldsOverride = {};
      }
      // Fully committed already: fall through to the standard resolve path.
    }
  }

  if (isLedgerCommand) {
    let resolvedFields = resolvedFieldsOverride ?? params.answer.resolvedFields;
    if (!resolvedFields) {
      let missingList: string[] = [];
      if (clar['missing_fields']) {
        try {
          const parsed = JSON.parse(String(clar['missing_fields']));
          if (Array.isArray(parsed)) missingList = parsed.map(String);
        } catch {
          missingList = [];
        }
      }
      const firstMissing = missingList[0];
      if (firstMissing) {
        resolvedFields = { [firstMissing]: params.answer.text };
      } else {
        resolvedFields = {};
      }
    }

    if (resolvedFields && typeof resolvedFields['due'] === 'string') {
      const settings = await db.prepare(`SELECT brief_timezone, interpretation_timezone FROM member_settings WHERE workspace_id = ? AND user_id = ?`).bind(params.workspaceId, authorUserId).first<{ brief_timezone: string | null; interpretation_timezone: string | null }>();
      const zone = settings?.interpretation_timezone || settings?.brief_timezone || null;
      const due = resolveDateAnswer(resolvedFields['due'], nowIso, zone);
      if (due === undefined) return { resumed: false, failureReason: 'answer_invalid' };
      resolvedFields = { ...resolvedFields, due };
    }

    const setAnswerMsgStmt = db
      .prepare(`UPDATE pending_clarifications SET answer_message_id = ? WHERE id = ?`)
      .bind(params.answer.messageId, clarId);

    const wsMeta = await db
      .prepare(`SELECT business_revision, membership_revision FROM workspaces WHERE id = ?`)
      .bind(params.workspaceId)
      .first<{ business_revision: number; membership_revision: number }>();

    const ledgerRes = await resumePendingClarification(
      db,
      {
        workspace_id: params.workspaceId,
        action_id: pendingOpActionId ? `${pendingOpActionId}:resumed` : `act_resume_${crypto.randomUUID()}`,
        actor: { kind: 'member', user_id: authorUserId },
        membership_revision: Number(wsMeta?.membership_revision ?? 0),
        request_id: `req_resume_${crypto.randomUUID()}`,
        expected_business_revision: Number(wsMeta?.business_revision ?? 0),
        source_message_id: params.answer.messageId,
        run_id: params.runId,
        chat_id: clar['chat_id'] ? String(clar['chat_id']) : undefined,
        resuming_clarification_id: clarId,
      },
      {
        clarification_id: clarId,
        resolved_fields: resolvedFields,
        resolution_response: params.answer.text,
        ...(normalizedOperation
          ? {
              normalizedOperation,
              normalizedMissingFields: normalizedMissing ?? [],
              ...(questionDisposition ? { questionDisposition } : {}),
            }
          : {}),
      },
      undefined,
      [outboxStmt, msgInStmt, setAnswerMsgStmt],
    );

    if (ledgerRes.status === 'applied' || ledgerRes.status === 'already_applied') {
      return { resumed: true, ...(params.answer.clarificationId ? { clarificationId: clarId } : {}) };
    }
    // An explicit decline answers the question with nothing to execute: park
    // it as cancelled (never a 422 failure) and requeue the run so the
    // member gets a reply. Anything else keeps the retryable 422.
    if (ledgerRes.status === 'rejected' && ledgerRes.error?.code === 'cancelled_by_member') {
      await db.batch([
        db
          .prepare(
            `UPDATE pending_clarifications
             SET status = 'cancelled', resolution_response = ?, answer_message_id = ?, resolved_at = ?, updated_at = ?
             WHERE id = ? AND status = 'pending'`,
          )
          .bind(params.answer.text, params.answer.messageId, nowIso, nowIso, clarId),
        db
          .prepare(
            `UPDATE agent_runs SET status = 'queued', updated_at = ?
             WHERE id = ? AND workspace_id = ? AND status = 'waiting_for_input'`,
          )
          .bind(nowIso, params.runId, params.workspaceId),
        outboxStmt,
        msgInStmt,
      ]);
      return { resumed: true, ...(params.answer.clarificationId ? { clarificationId: clarId } : {}) };
    }
    // Late-commit race (revision moved between precheck and commit): no
    // failureReason, so the route keeps the generic retryable 422.
    return { resumed: false };
  }

  try {
    await db.batch([
      answerGuardInsert(db, {
        workspaceId: params.workspaceId,
        runId: params.runId,
        clarificationId: clarId,
        answerMessageId: params.answer.messageId,
      }),
      db
        .prepare(`UPDATE agent_runs SET status = 'queued', updated_at = ? WHERE id = ? AND status = 'waiting_for_input'`)
        .bind(nowIso, params.runId),
      db
        .prepare(
          `UPDATE pending_clarifications
           SET status = 'resolved', resolution_response = ?, answer_message_id = ?, resolved_at = ?, updated_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .bind(params.answer.text, params.answer.messageId, nowIso, nowIso, clarId),
      // One continuation intent, created only when none is live.
      db
        .prepare(
          `INSERT INTO outbox (id, workspace_id, destination, topic, payload_json, status, created_at, updated_at)
           SELECT ?, ?, 'workspace_actor', 'execute_run', ?, 'pending', ?, ?
           WHERE NOT EXISTS (
             SELECT 1 FROM outbox WHERE workspace_id = ? AND status IN ('pending', 'sending')
               AND json_extract(payload_json, '$.run_id') = ?
           )`,
        )
        .bind(
          `out_${crypto.randomUUID()}`,
          params.workspaceId,
          JSON.stringify({ run_id: params.runId, resumed: true }),
          nowIso,
          nowIso,
          params.workspaceId,
          params.runId,
        ),
      db
        .prepare(
          `UPDATE messages_in SET status = 'queued', updated_at = ?
           WHERE id = (SELECT source_message_id FROM agent_runs WHERE id = ?)`,
        )
        .bind(nowIso, params.runId),
    ]);
  } catch (err) {
    // Guard lost to a concurrent commit: generic retryable 422, no reason.
    if (isGuardFailure(err)) return { resumed: false };
    throw err;
  }
  return { resumed: true, ...(params.answer.clarificationId ? { clarificationId: clarId } : {}) };
}

/**
 * Retries a terminally failed run: requeues it for a fresh attempt while
 * preserving every completed receipt and step, so the continuation resumes
 * without repeating business effects. Only the chat author may retry their
 * run; terminal success, cancellation, and live runs are refused
 * truthfully instead of forked. The wake reuses the existing outbox owner
 * (same execute_run shape as clarification resume), so no new dispatch
 * loop is implied.
 */
export async function retryRun(
  db: D1Database,
  params: { workspaceId: string; runId: string; actorUserId: string; nowIso?: string },
): Promise<{ retried: boolean; status: string }> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const run = await loadRun(db, params.workspaceId, params.runId);
  if (!run) {
    throw new ActorError('run_not_found', `Run '${params.runId}' not found.`);
  }
  const chat = await db
    .prepare(`SELECT author_user_id FROM chats WHERE id = ? AND workspace_id = ?`)
    .bind(run.chat_id, params.workspaceId)
    .first<{ author_user_id: string }>();
  if (!chat || chat.author_user_id !== params.actorUserId) {
    throw new ActorError('run_inactive', 'Only the chat author can retry this run.');
  }
  if (run.status !== 'failed' && run.status !== 'partial') {
    return { retried: false, status: run.status };
  }

  // One atomic batch: the guard pins the observed terminal status, so a
  // concurrent transition wins cleanly instead of double-queueing. Receipts
  // and steps are deliberately untouched: pin adoption and action-id
  // idempotency make the fresh attempt resume, never repeat. The lease
  // release is scoped to this run's own stale attempt so a live holder
  // elsewhere in the workspace is never disturbed.
  const guard = `(SELECT 1 FROM agent_runs WHERE id = ? AND status IN ('failed', 'partial'))`;
  try {
    await db.batch([
      db
        .prepare(`INSERT INTO acceptance_guards (id, guard_ok) VALUES (?, ${guard}) ON CONFLICT(id) DO UPDATE SET guard_ok = excluded.guard_ok`)
        .bind(`guard_retry_${run.workspace_id}`, run.id),
      db
        .prepare(
          `UPDATE agent_runs SET status = 'queued', attempt_id = NULL, error_code = NULL, error_message = NULL, updated_at = ?
           WHERE id = ? AND status IN ('failed', 'partial')`,
        )
        .bind(nowIso, run.id),
      db
        .prepare(`UPDATE messages_in SET status = 'queued', error_message = NULL, updated_at = ? WHERE id = ?`)
        .bind(nowIso, run.source_message_id),
      db
        .prepare(
          `UPDATE workspaces SET lease_owner = NULL, lease_attempt_id = NULL, lease_expires_at = NULL
           WHERE id = ? AND lease_owner = ? AND lease_attempt_id = ?`,
        )
        .bind(params.workspaceId, run.attempt_id, run.attempt_id),
    ]);
  } catch (err) {
    if (isGuardFailure(err)) {
      const current = await loadRun(db, params.workspaceId, params.runId);
      return { retried: false, status: current?.status ?? run.status };
    }
    throw err;
  }
  // Durable wake through the existing owner: revive this run's outbox row,
  // or insert a fresh wake only when no live row carries this run (mirrors
  // clarification resume; the NOT EXISTS keeps late duplicates singular).
  // Stale 'sending' rows belong to the settled attempt by definition — the
  // run is terminal, so no live dispatch owns them — and the claim resets
  // so redispatch can claim cleanly.
  const revived = await db
    .prepare(
      `UPDATE outbox SET status = 'pending', claimed_by = NULL, attempt_count = 0, last_error = NULL, updated_at = ?
       WHERE workspace_id = ? AND status IN ('sending', 'failed_known') AND json_extract(payload_json, '$.run_id') = ?`,
    )
    .bind(nowIso, params.workspaceId, run.id)
    .run();
  if ((revived.meta.changes ?? 0) === 0) {
    await db
      .prepare(
        `INSERT INTO outbox (id, workspace_id, destination, topic, payload_json, status, created_at, updated_at)
         SELECT ?, ?, 'workspace_actor', 'execute_run', ?, 'pending', ?, ?
         WHERE NOT EXISTS (
           SELECT 1 FROM outbox WHERE workspace_id = ? AND status IN ('pending', 'sending')
             AND json_extract(payload_json, '$.run_id') = ?
         )`,
      )
      .bind(
        `out_${crypto.randomUUID()}`,
        params.workspaceId,
        JSON.stringify({ run_id: run.id, retried: true }),
        nowIso,
        nowIso,
        params.workspaceId,
        run.id,
      )
      .run();
  }
  return { retried: true, status: 'queued' };
}
export async function stopRun(
  db: D1Database,
  params: { workspaceId: string; runId: string; actorUserId: string; nowIso?: string },
): Promise<{ stopped: boolean; status: string }> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const run = await loadRun(db, params.workspaceId, params.runId);
  if (!run) {
    throw new ActorError('run_not_found', `Run '${params.runId}' not found.`);
  }
  const chat = await db
    .prepare(`SELECT author_user_id FROM chats WHERE id = ? AND workspace_id = ?`)
    .bind(run.chat_id, params.workspaceId)
    .first<{ author_user_id: string }>();
  if (!chat || chat.author_user_id !== params.actorUserId) {
    throw new ActorError('run_inactive', 'Only the chat author can stop this run.');
  }
  if (isTerminal(run.status)) {
    return { stopped: false, status: run.status };
  }

  // Stop in-flight spend first: aborting a settled or foreign-isolate run is
  // a harmless no-op, and a concurrent completion still wins cleanly through
  // the guarded batch below (P1-5). The D1 cancelled marking stays the
  // authority every isolate honors.
  abortInflightTurn(run.id);

  // One atomic batch: the guard pins the observed active status, so a
  // concurrent completion wins cleanly instead of leaving the run succeeded
  // while its input is marked cancelled (P1-5).
  const guard = `(SELECT 1 FROM agent_runs WHERE id = ? AND status IN ('queued', 'running', 'waiting_for_input'))`;
  try {
    await db.batch([
      db
        .prepare(`INSERT INTO acceptance_guards (id, guard_ok) VALUES (?, ${guard}) ON CONFLICT(id) DO UPDATE SET guard_ok = excluded.guard_ok`)
        .bind(`guard_stop_${run.workspace_id}`, run.id),
      db
        .prepare(
          `UPDATE agent_runs SET status = 'cancelled', error_code = 'stopped', updated_at = ?
           WHERE id = ? AND status IN ('queued', 'running', 'waiting_for_input')`,
        )
        .bind(nowIso, run.id),
      db
        .prepare(
          `UPDATE outbox SET status = 'cancelled', updated_at = ?
           WHERE workspace_id = ? AND status IN ('pending', 'sending')
             AND json_extract(payload_json, '$.run_id') = ?`,
        )
        .bind(nowIso, params.workspaceId, run.id),
      db
        .prepare(`UPDATE messages_in SET status = 'cancelled', updated_at = ? WHERE id = ?`)
        .bind(nowIso, run.source_message_id),
      db
        .prepare(
          `UPDATE pending_clarifications SET status = 'cancelled', updated_at = ?
           WHERE run_id = ? AND status = 'pending'`,
        )
        .bind(nowIso, run.id),
      db
        .prepare(
          `UPDATE workspaces SET lease_owner = NULL, lease_attempt_id = NULL, lease_expires_at = NULL
           WHERE id = ? AND lease_attempt_id = (SELECT attempt_id FROM agent_runs WHERE id = ?)`,
        )
        .bind(params.workspaceId, run.id),
    ]);
  } catch (err) {
    if (isGuardFailure(err)) {
      const current = await loadRun(db, params.workspaceId, params.runId);
      return { stopped: false, status: current?.status ?? 'unknown' };
    }
    throw err;
  }
  return { stopped: true, status: 'cancelled' };
}

/**
 * Discovers workspaces needing recovery or dispatch without relying on
 * existing outbox rows: an accepted-but-never-dispatched run has no pending
 * outbox (P1-3). Paginated and bounded.
 */
export async function listWorkspacesNeedingRecovery(
  db: D1Database,
  options: { pageSize?: number; maxPages?: number } = {},
): Promise<string[]> {
  const pageSize = Math.min(options.pageSize ?? 25, 100);
  const maxPages = options.maxPages ?? 4;
  const ids: string[] = [];
  const seen = new Set<string>();
  for (let page = 0; page < maxPages; page++) {
    const { results } = await db
      .prepare(
        `SELECT workspace_id FROM (
           SELECT DISTINCT workspace_id FROM outbox
           WHERE destination = 'workspace_actor' AND status IN ('pending', 'sending')
           UNION
           SELECT DISTINCT workspace_id FROM agent_runs
           WHERE status IN ('queued', 'running')
         )
         ORDER BY workspace_id ASC LIMIT ? OFFSET ?`,
      )
      .bind(pageSize, page * pageSize)
      .all<{ workspace_id: string }>();
    const rows = results ?? [];
    for (const row of rows) {
      if (!seen.has(row.workspace_id)) {
        seen.add(row.workspace_id);
        ids.push(row.workspace_id);
      }
    }
    if (rows.length < pageSize) break;
  }
  return ids;
}

/**
 * Recovery sweep for one workspace: expired leases, stale sending items,
 * orphaned queued runs, and cancelled leftovers. Returns what moved.
 */
export async function recoverWorkspace(
  db: D1Database,
  workspaceId: string,
  options: { nowIso?: string; sendingStaleSeconds?: number; maxAttempts?: number } = {},
): Promise<{ requeuedRuns: number; resetOutbox: number; failedPoison: number; createdOutbox: number }> {
  const nowIso = options.nowIso ?? new Date().toISOString();
  const staleCutoff = new Date(new Date(nowIso).getTime() - (options.sendingStaleSeconds ?? 300) * 1000).toISOString();
  const summary = { requeuedRuns: 0, resetOutbox: 0, failedPoison: 0, createdOutbox: 0 };

  // 1. No live lease: no holder can commit (every commit re-verifies a live
  // lease), so every running run is definitionally stale. Requeue them all,
  // reset their dispatch intents, and clear the dead lease.
  const lease = await db
    .prepare(
      `SELECT lease_owner, lease_attempt_id, lease_fence, lease_expires_at FROM workspaces WHERE id = ?`,
    )
    .bind(workspaceId)
    .first<Record<string, unknown>>();
  const expired =
    !lease ||
    !lease['lease_owner'] ||
    !lease['lease_expires_at'] ||
    String(lease['lease_expires_at']) <= nowIso;
  if (expired) {
    const deadAttempt = lease?.['lease_attempt_id'] ? String(lease['lease_attempt_id']) : null;
    const stuck = await db
      .prepare(`SELECT id, source_message_id FROM agent_runs WHERE workspace_id = ? AND status = 'running'`)
      .bind(workspaceId)
      .all<Record<string, unknown>>();
    for (const row of stuck.results ?? []) {
      const runId = String(row['id']);
      // Requeue atomically in a single guarded batch: only while the run's
      // own attempt has no live lease. A successor that claimed and pinned
      // in the meantime causes the guard to fail, leaving its state intact.
      const guard = `(
        SELECT 1 FROM agent_runs r
        WHERE r.id = ? AND r.status = 'running'
          AND NOT EXISTS (
            SELECT 1 FROM workspaces w
            WHERE w.id = r.workspace_id
              AND w.lease_owner IS NOT NULL
              AND w.lease_expires_at > ?
              AND w.lease_attempt_id = r.attempt_id
          )
      )`;
      const statements: D1PreparedStatement[] = [
        db
          .prepare(`INSERT INTO acceptance_guards (id, guard_ok) VALUES (?, ${guard}) ON CONFLICT(id) DO UPDATE SET guard_ok = excluded.guard_ok`)
          .bind(`guard_recover_${workspaceId}`, runId, nowIso),
        db
          .prepare(`UPDATE agent_runs SET status = 'queued', updated_at = ? WHERE id = ? AND status = 'running'`)
          .bind(nowIso, runId),
      ];
      if (row['source_message_id']) {
        statements.push(
          db
            .prepare(`UPDATE messages_in SET status = 'queued', updated_at = ? WHERE id = ?`)
            .bind(nowIso, String(row['source_message_id'])),
        );
      }
      statements.push(
        db
          .prepare(
            `UPDATE outbox SET status = 'pending', updated_at = ?
             WHERE workspace_id = ? AND status = 'sending' AND json_extract(payload_json, '$.run_id') = ?`,
          )
          .bind(nowIso, workspaceId, runId),
      );
      try {
        await db.batch(statements);
        summary.requeuedRuns++;
      } catch (err) {
        if (!isGuardFailure(err)) throw err;
      }
    }
    if (deadAttempt) {
      await db
        .prepare(
          `UPDATE workspaces SET lease_owner = NULL, lease_attempt_id = NULL, lease_expires_at = NULL
           WHERE id = ? AND lease_attempt_id = ?`,
        )
        .bind(workspaceId, deadAttempt)
        .run();
    }
  }

  // 2. Stale sending outbox without a live holder: retry or declare poison.
  // A live holder (running run + live lease for its attempt) is never reset.
  const stale = await db
    .prepare(
      `SELECT id, payload_json, attempt_count, max_attempts FROM outbox
       WHERE workspace_id = ? AND destination = 'workspace_actor' AND status = 'sending'
         AND (last_attempt_at IS NULL OR last_attempt_at <= ?)`,
    )
    .bind(workspaceId, staleCutoff)
    .all<Record<string, unknown>>();
  for (const row of stale.results ?? []) {
    const outboxId = String(row['id']);
    const attempts = Number(row['attempt_count'] ?? 0);
    const max = Number(row['max_attempts'] ?? options.maxAttempts ?? 3);
    let runId: string | null = null;
    try {
      runId = (JSON.parse(String(row['payload_json'])) as { run_id?: string }).run_id ?? null;
    } catch {
      runId = null;
    }
    if (runId) {
      const live = await db
        .prepare(
          `SELECT 1 AS ok FROM agent_runs r JOIN workspaces w ON w.id = r.workspace_id
           WHERE r.id = ? AND r.workspace_id = ? AND r.status = 'running'
             AND r.attempt_id IS NOT NULL
             AND w.lease_attempt_id = r.attempt_id AND w.lease_expires_at > ?`,
        )
        .bind(runId, workspaceId, nowIso)
        .first();
      if (live) continue;
    }
    if (attempts >= max) {
      const run = runId ? await loadRun(db, workspaceId, runId) : null;
      if (run && !isTerminal(run.status)) {
        const failed = await failRunTerminal(db, {
          run,
          expectedStatus: run.status,
          expectedAttemptId: run.attempt_id,
          errorCode: 'poison',
          errorMessage: 'Dispatch attempts exhausted during recovery.',
          outboxId,
          runStatus: 'failed',
          nowIso,
        });
        if (failed) summary.failedPoison++;
      } else {
        await db
          .prepare(`UPDATE outbox SET status = 'failed_known', last_error = ?, updated_at = ? WHERE id = ?`)
          .bind('Dispatch attempts exhausted during recovery.', nowIso, outboxId)
          .run();
        summary.failedPoison++;
      }
    } else {
      await db
        .prepare(
          `UPDATE outbox SET status = 'pending', updated_at = ? WHERE id = ? AND status = 'sending'
           AND (last_attempt_at IS NULL OR last_attempt_at <= ?)`,
        )
        .bind(nowIso, outboxId, staleCutoff)
        .run();
      summary.resetOutbox++;
    }
  }

  // 3. Queued runs with no live outbox (crash between acceptance and
  // dispatch): recreate the dispatch intent. D1 is authoritative.
  const orphans = await db
    .prepare(
      `SELECT r.id FROM agent_runs r
       WHERE r.workspace_id = ? AND r.status = 'queued'
         AND NOT EXISTS (
           SELECT 1 FROM outbox o
           WHERE o.workspace_id = r.workspace_id AND o.status IN ('pending', 'sending')
             AND json_extract(o.payload_json, '$.run_id') = r.id
         )`,
    )
    .bind(workspaceId)
    .all<{ id: string }>();
  for (const row of orphans.results ?? []) {
    await db
      .prepare(
        `INSERT INTO outbox (id, workspace_id, destination, topic, payload_json, status, created_at, updated_at)
         VALUES (?, ?, 'workspace_actor', 'execute_run', ?, 'pending', ?, ?)`,
      )
      .bind(
        `out_${crypto.randomUUID()}`,
        workspaceId,
        JSON.stringify({ run_id: row.id, recovered: true }),
        nowIso,
        nowIso,
      )
      .run();
    summary.createdOutbox++;
  }

  // 4. Cancelled runs must not keep live dispatch intents.
  await db
    .prepare(
      `UPDATE outbox SET status = 'cancelled', updated_at = ?
       WHERE workspace_id = ? AND status IN ('pending', 'sending')
         AND EXISTS (
           SELECT 1 FROM agent_runs r
           WHERE r.workspace_id = outbox.workspace_id
             AND json_extract(outbox.payload_json, '$.run_id') = r.id
             AND r.status = 'cancelled'
         )`,
    )
    .bind(nowIso, workspaceId)
    .run();

  return summary;
}
