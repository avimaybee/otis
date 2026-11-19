/**
 * Workspace Records routes:
 * GET  /api/workspaces/:workspaceId/records
 * POST /api/workspaces/:workspaceId/records
 *
 * Connects the "Your information" records spreadsheet/card views directly
 * to the authoritative D1 ledger tables through executeLedgerCommand with
 * atomic conditional D1 batch guards.
 *
 * In accordance with plans/editable-records.md Sections 6, 8, and 12 (Slice B).
 */

import { jsonError, jsonSuccess } from '../middleware/errors.js';
import { readJsonBody, requireWorkspaceScope } from './scope.js';
import { formatRecordValueDisplay, readRecordsPage } from '../records/read.js';
import type { Env } from '../index.js';
import { publishRetrievalHint } from '../retrieval/index.js';
import { liveChatBus } from '../chat/liveBus.js';
import { checkMembership, extractSessionToken, verifySession } from '@otis/identity';
import {
  executeLedgerCommand,
  getWorkspaceRevision,
  handleRecordsBatch,
} from '@otis/ledger';
import type {
  ColumnType,
  RecordCell,
  RecordColumn,
  RecordEdit,
  RecordHistoryItem,
  RecordList,
  RecordRef,
  RecordRow,
  RecordsConflictDetail,
  RecordsPresenceEntry,
  RecordsResponse,
  RecordsSaveRequest,
  RecordsSaveResponse,
  RecordsStreamAffectedValue,
  RecordsStreamChangeEvent,
  RecordsStreamEventName,
  RecordsViewQuery,
  RecordValue,
} from '@otis/contracts';
import { ACTIVITY_BOUNDS, validateRecordsSaveRequest } from '@otis/contracts';

const sseEncoder = new TextEncoder();

export interface RecordsStreamOptions {
  workspaceId: string;
  sessionToken: string;
  userId: string;
  now?: () => number;
  maxStreamMs?: number;
  heartbeatMs?: number;
  requestId?: string;
}

function formatRecordsSseEvent(name: RecordsStreamEventName, data: unknown): Uint8Array {
  return sseEncoder.encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
}

async function verifyRecordsStreamMembership(
  db: D1Database,
  options: RecordsStreamOptions,
  cache: { sessionVerifiedAt: number; sessionValid: boolean; membershipVerifiedAt: number; membershipValid: boolean },
  nowMs: number,
): Promise<boolean> {
  if (!options.sessionToken) return false;
  if (!cache.sessionValid || nowMs - cache.sessionVerifiedAt > 30_000) {
    const verified = await verifySession(db, options.sessionToken);
    if (!verified || verified.user.id !== options.userId) {
      cache.sessionValid = false;
      return false;
    }
    cache.sessionValid = true;
    cache.sessionVerifiedAt = nowMs;
  }
  if (!cache.membershipValid || nowMs - cache.membershipVerifiedAt > 30_000) {
    const membership = await checkMembership(db, options.workspaceId, options.userId);
    if (!membership) {
      cache.membershipValid = false;
      return false;
    }
    cache.membershipValid = true;
    cache.membershipVerifiedAt = nowMs;
  }
  return true;
}

/**
 * Zero-polling in-memory SSE stream for live records changes. Subscribes directly
 * to liveChatBus and rechecks membership via 30s-cached reads on heartbeat ticks.
 */
export function createRecordsStream(db: D1Database, options: RecordsStreamOptions): Response {
  const now = options.now ?? (() => Date.now());
  const maxStreamMs = options.maxStreamMs ?? ACTIVITY_BOUNDS.MAX_STREAM_MS;
  const heartbeatMs = options.heartbeatMs ?? ACTIVITY_BOUNDS.HEARTBEAT_MS;

  let closed = false;
  let currentRevision = 0;
  const startedAt = now();
  const sessionCache = {
    sessionVerifiedAt: 0,
    sessionValid: false,
    membershipVerifiedAt: 0,
    membershipValid: false,
  };
  let unsubscribeRecords: (() => void) | undefined;
  let unsubscribePresence: (() => void) | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(sseEncoder.encode('retry: 2000\n\n'));

      const cleanup = () => {
        closed = true;
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        unsubscribeRecords?.();
        unsubscribePresence?.();
        liveChatBus.removeRecordsPresence(options.workspaceId, options.userId);
      };

      const isMember = await verifyRecordsStreamMembership(db, options, sessionCache, now());
      if (!isMember) {
        controller.enqueue(formatRecordsSseEvent('membership_revoked', { workspace_id: options.workspaceId }));
        cleanup();
        controller.close();
        return;
      }

      let initializing = true;
      const buffered: RecordsStreamChangeEvent[] = [];
      unsubscribeRecords = liveChatBus.subscribeRecords(options.workspaceId, (event) => {
        if (closed) return;
        if (initializing) {
          if (buffered.length < 100) buffered.push(event);
          return;
        }
        if (event.revision > currentRevision) currentRevision = event.revision;
        try {
          controller.enqueue(formatRecordsSseEvent('records_changed', event));
        } catch {
          cleanup();
        }
      });

      unsubscribePresence = liveChatBus.subscribeRecordsPresence(options.workspaceId, (presenceEvent) => {
        if (closed || initializing) return;
        try {
          controller.enqueue(formatRecordsSseEvent('records_presence', presenceEvent));
        } catch {
          cleanup();
        }
      });

      const wsMeta = await getWorkspaceRevision(db, options.workspaceId);
      currentRevision = wsMeta?.business_revision ?? 0;
      initializing = false;

      if (closed) {
        cleanup();
        return;
      }

      controller.enqueue(
        formatRecordsSseEvent('ready', {
          workspace_id: options.workspaceId,
          revision: currentRevision,
          occurred_at: new Date(now()).toISOString(),
        }),
      );

      const currentPeers = liveChatBus.getRecordsPresence(options.workspaceId);
      if (currentPeers.length > 0) {
        controller.enqueue(
          formatRecordsSseEvent('records_presence', {
            workspace_id: options.workspaceId,
            peers: currentPeers,
          }),
        );
      }

      for (const queued of buffered) {
        if (queued.revision === 0 || queued.revision > currentRevision) {
          if (queued.revision > currentRevision) currentRevision = queued.revision;
          controller.enqueue(formatRecordsSseEvent('records_changed', queued));
        }
      }

      heartbeatTimer = setInterval(async () => {
        if (closed) {
          if (heartbeatTimer) clearInterval(heartbeatTimer);
          return;
        }
        if (now() - startedAt >= maxStreamMs) {
          cleanup();
          try {
            controller.close();
          } catch {
            // already closed
          }
          return;
        }
        try {
          const valid = await verifyRecordsStreamMembership(db, options, sessionCache, now());
          if (!valid) {
            cleanup();
            controller.enqueue(formatRecordsSseEvent('membership_revoked', { workspace_id: options.workspaceId }));
            controller.close();
            return;
          }
          controller.enqueue(
            formatRecordsSseEvent('heartbeat', {
              workspace_id: options.workspaceId,
              revision: currentRevision,
            }),
          );
        } catch {
          cleanup();
        }
      }, heartbeatMs);
    },
    cancel() {
      closed = true;
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      unsubscribeRecords?.();
      unsubscribePresence?.();
      liveChatBus.removeRecordsPresence(options.workspaceId, options.userId);
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'x-request-id': options.requestId ?? crypto.randomUUID(),
    },
  });
}

async function readMembershipRevision(db: D1Database, workspaceId: string): Promise<number> {
  const row = await db
    .prepare(`SELECT membership_revision FROM workspaces WHERE id = ?`)
    .bind(workspaceId)
    .first<{ membership_revision: number }>();
  return row?.membership_revision ?? 0;
}

function isAssigneeColumnId(columnId: string | undefined): boolean {
  if (!columnId) return false;
  const normalized = columnId.toLowerCase().replace(/^[^:]+:/, '');
  return (
    normalized === 'assignee' ||
    normalized === 'assignee_user_id' ||
    normalized === 'assigned_user_id' ||
    normalized === 'owner'
  );
}

async function readWorkspaceMemberMap(db: D1Database, workspaceId: string): Promise<Record<string, string>> {
  const res = await db
    .prepare(
      `SELECT u.id, u.display_name FROM users u JOIN workspace_users wu ON wu.user_id = u.id WHERE wu.workspace_id = ?`,
    )
    .bind(workspaceId)
    .all<{ id: string; display_name: string | null }>();
  const map: Record<string, string> = {};
  for (const row of res.results ?? []) {
    map[row.id] = row.display_name || 'Teammate';
  }
  return map;
}

function formatCellOrAssigneeDisplay(
  columnId: string | undefined,
  value: RecordValue | undefined,
  memberMap: Record<string, string> | null,
): string | undefined {
  if (value === undefined) return undefined;
  if (isAssigneeColumnId(columnId) && memberMap) {
    if (value === null || value === '') return '';
    if (typeof value === 'string') {
      return value === 'Disputed' ? 'Disputed' : (memberMap[value] ?? 'Teammate');
    }
  }
  return formatRecordValueDisplay(value, undefined, memberMap ?? undefined);
}

async function computeHash(data: string): Promise<string> {
  const encoder = new TextEncoder();
  const buffer = await crypto.subtle.digest('SHA-256', encoder.encode(data));
  const hashArray = Array.from(new Uint8Array(buffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Re-export contract types for backward compatibility
export type {
  ColumnType,
  RecordCell,
  RecordColumn,
  RecordEdit,
  RecordHistoryItem,
  RecordList,
  RecordRef,
  RecordRow,
  RecordsResponse,
  RecordsSaveRequest,
  RecordsSaveResponse,
  RecordsViewQuery,
  RecordValue,
};

export async function handleGetRecords(
  request: Request,
  env: Env,
  workspaceId: string,
  requestId: string,
): Promise<Response> {
  try {
    const scope = await requireWorkspaceScope(request, env.DB, workspaceId, requestId);
    if (scope instanceof Response) return scope;


    const url = new URL(request.url);
    if (url.searchParams.get('stream') === 'sse') {
      const token = extractSessionToken(request);
      if (!token) {
        return jsonError(401, 'unauthorized', 'Session token missing or expired.', requestId);
      }
      if (env.WORKSPACE_ACTOR) {
        const actorId = env.WORKSPACE_ACTOR.idFromName(workspaceId);
        const stub = env.WORKSPACE_ACTOR.get(actorId);
        return stub.fetch(request);
      }
      return createRecordsStream(env.DB, {
        workspaceId,
        sessionToken: token,
        userId: scope.user.id,
        requestId,
      });
    }

    const payload = await readRecordsPage(env.DB, workspaceId, {
      list: url.searchParams.get('list') || url.searchParams.get('list_id') || undefined,
      limit: Math.min(Math.max(1, Number(url.searchParams.get('limit')) || 50), 100),
      cursor: url.searchParams.get('cursor') || undefined,
      search: (url.searchParams.get('search') || url.searchParams.get('q') || '').trim(),
      sortParam: (url.searchParams.get('sort') || '').trim(),
      status: (url.searchParams.get('status') || '').trim() || undefined,
    });
    return jsonSuccess(payload, 200, {
      'x-request-id': requestId,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.stack || err.message : String(err);
    console.error('[otis:records get error]:', msg);
    return jsonError(500, 'internal_error', 'Unable to load records. Retry from the list; the saved data is unchanged.', requestId);
  }
}


export async function handleSaveRecords(
  request: Request,
  env: Env,
  workspaceId: string,
  requestId: string,
  ctx?: ExecutionContext,
): Promise<Response> {
  const scope = await requireWorkspaceScope(request, env.DB, workspaceId, requestId, {
    csrf: true,
  });
  if (scope instanceof Response) return scope;

  const parsed = await readJsonBody(request);
  if (!parsed.ok) {
    return jsonError(400, 'bad_request', 'Invalid JSON body.', requestId);
  }
  const body = parsed.body as {
    listId?: string;
    list_id?: string;
    save_id?: string;
    action_id?: string;
    chunk_index?: number;
    chunk_count?: number;
    expected_revision?: number;
    operations?: RecordEdit[];
    dirtyCells?: Record<string, { columnId?: string; currentValue?: unknown; baseValue?: unknown }>;
    addedRows?: Array<{ id?: string; source?: string; cells: Record<string, unknown> }>;
    deletedRowIds?: string[];
  };

  const listId = body.list_id || body.listId;
  if (!listId) {
    return jsonError(400, 'bad_request', 'Invalid save payload: listId is required.', requestId);
  }

  const saveId = body.save_id || `save_${crypto.randomUUID()}`;
  const actionId = body.action_id || `act_rec_${crypto.randomUUID()}`;

  // 1. Convert payload into RecordEdit[] union
  const operations: RecordEdit[] = [];

  if (Array.isArray(body.operations)) {
    operations.push(...body.operations);
  } else {
    const isTask = listId === 'tasks';
    const isDraft = listId === 'drafts';
    const isNotes = listId === 'notes';
    const defaultKind = isTask ? 'task' : isDraft ? 'draft' : isNotes ? 'interaction' : (listId === 'leads' ? 'entity' : 'custom');

    // Deletions
    if (body.deletedRowIds && body.deletedRowIds.length > 0) {
      for (const delId of body.deletedRowIds) {
        operations.push({
          op: 'row.remove',
          op_id: `op_del_${delId}`,
          row_ref: { kind: defaultKind, id: delId },
        });
      }
    }

    // Additions
    if (body.addedRows && body.addedRows.length > 0) {
      for (const row of body.addedRows) {
        const rowId = row.id || `row_${crypto.randomUUID()}`;
        operations.push({
          op: 'row.create',
          op_id: `op_add_${rowId}`,
          row_ref: { kind: defaultKind, id: rowId },
          list_id: listId,
          initial_values: row.cells as Record<string, RecordValue>,
        });
      }
    }

    // Cell updates. Legacy keys are `${rowId}:${columnId}`; row ids are
    // server-generated and never contain a colon, while column ids may
    // (e.g. `leads:name`), so the row id ends at the FIRST colon. New
    // clients send the operations union directly and skip this parsing.
    if (body.dirtyCells) {
      for (const [cellKey, dirty] of Object.entries(body.dirtyCells)) {
        if (!dirty) continue;
        const separator = cellKey.indexOf(':');
        if (separator <= 0) continue;
        const rowId = cellKey.slice(0, separator);
        const colId = cellKey.slice(separator + 1);
        if (!colId) continue;
        operations.push({
          op: 'cell.set',
          op_id: `op_set_${rowId}_${colId}`,
          row_ref: { kind: defaultKind, id: rowId },
          column_id: colId,
          value: (dirty.currentValue as RecordValue) ?? null,
          base_token: dirty.baseValue !== undefined && dirty.baseValue !== null ? String(dirty.baseValue) : undefined,
        });
      }
    }
  }

  // 2. Validate bounds and the whole envelope before any effect. The ledger
  // handler re-validates; this boundary rejection keeps malformed saves out
  // with the offending op identified. Chunks stay small so the whole guarded
  // invocation (hydration reads, events, projections, receipt, quota) fits
  // Cloudflare Free D1 limits (100 bindings/statement, 50 statements/invocation):
  // larger pastes arrive as serial atomic chunks with stable action ids.
  if (operations.length > 30) {
    return jsonError(422, 'validation_error', 'Records save chunk cannot exceed 30 operations. Split larger pastes into serial atomic chunks.', requestId);
  }

  if (operations.length === 0) {
    return jsonSuccess({
      saved: true,
      status: 'already_applied',
      save_id: saveId,
      action_id: actionId,
      affected_count: 0,
      affectedCount: 0,
    }, 200, { 'x-request-id': requestId });
  }

  const envelopeCheck = validateRecordsSaveRequest({
    schema_version: 1,
    save_id: saveId,
    action_id: actionId,
    list_id: listId,
    operations,
  });
  if (!envelopeCheck.valid) {
    return jsonError(400, envelopeCheck.code, envelopeCheck.op_id ? `[op ${envelopeCheck.op_id}] ${envelopeCheck.message}` : envelopeCheck.message, requestId);
  }

  // 3. Pre-validate row existence and workspace ownership on edits and
  // deletions: one batched read per touched kind, never one query per op.
  // Rows created in this same chunk are excluded: the composing handler
  // creates and remaps them, so an early existence check must not reject a
  // new row before its creation commits. Collision and ownership checks stay
  // inside the handler. An exact retry carries a committed receipt: replay it
  // through the executor before reporting removed targets as missing.
  const priorReceipt = await env.DB.prepare(
    `SELECT 1 AS one FROM action_receipts WHERE workspace_id = ? AND action_id = ?`,
  ).bind(workspaceId, actionId).first<{ one: number }>();
  if (!priorReceipt) {
    const createdIds = new Set<string>();
    for (const op of operations) {
      if (op.op === 'row.create') createdIds.add(`${op.row_ref.kind}:${op.row_ref.id}`);
    }
    const idsByKind = new Map<string, Set<string>>();
    const labelFor = (kind: string): string =>
      kind === 'entity' ? 'Entity' : kind === 'task' ? 'Task' : kind === 'draft' ? 'Draft'
        : kind === 'interaction' ? 'Interaction' : 'Row';
    for (const op of operations) {
      const ref = op.op === 'cell.set' || op.op === 'cell.clear' || op.op === 'row.remove' ? op.row_ref
        : op.op === 'item.edit' || op.op === 'item.remove' ? op.source_ref : null;
      if (!ref) continue;
      if (createdIds.has(`${ref.kind}:${ref.id}`)) continue;
      let ids = idsByKind.get(ref.kind);
      if (!ids) {
        ids = new Set();
        idsByKind.set(ref.kind, ids);
      }
      ids.add(ref.id);
    }
    const tableFor: Record<string, { table: string; column: string }> = {
      entity: { table: 'entities', column: 'id' },
      task: { table: 'tasks', column: 'id' },
      draft: { table: 'draft_projections', column: 'id' },
      interaction: { table: 'interaction_state', column: 'root_event_id' },
      custom: { table: 'records_rows', column: 'id' },
    };
    const checks: Array<Promise<{ kind: string; found: Set<string> }>> = [];
    for (const [kind, ids] of idsByKind) {
      const mapping = tableFor[kind];
      // Definitions, lists, and memory refs resolve inside the handler.
      if (!mapping) continue;
      const idList = [...ids];
      // Bound each statement to 40 ids (41 bindings with workspace_id) so the
      // 100-bindings-per-statement limit holds with margin.
      for (let i = 0; i < idList.length; i += 40) {
        const chunk = idList.slice(i, i + 40);
        const placeholders = chunk.map(() => '?').join(',');
        checks.push(
          (async () => {
            try {
              const res = await env.DB.prepare(
                `SELECT ${mapping.column} AS id FROM ${mapping.table} WHERE workspace_id = ? AND ${mapping.column} IN (${placeholders})`,
              ).bind(workspaceId, ...chunk).all<{ id: string }>();
              return { kind, found: new Set((res.results || []).map((r) => r.id)) };
            } catch (err) {
              // Pre-records databases have no custom-row table: every custom
              // ref is then unknown, which the handler reports as not_found.
              if (!String(err).includes('no such table')) throw err;
              return { kind, found: new Set<string>() };
            }
          })(),
        );
      }
    }
    const settled = await Promise.all(checks);
    const foundByKind = new Map<string, Set<string>>();
    for (const { kind, found } of settled) {
      let acc = foundByKind.get(kind);
      if (!acc) {
        acc = new Set();
        foundByKind.set(kind, acc);
      }
      for (const id of found) acc.add(id);
    }
    for (const [kind, ids] of idsByKind) {
      const found = foundByKind.get(kind) ?? new Set<string>();
      for (const id of ids) {
        if (!found.has(id)) {
          return jsonError(404, 'not_found', `${labelFor(kind)} '${id}' not found in this workspace.`, requestId);
        }
      }
    }
  }

  // 4. Inbound message tracking for ledger provenance (inserted inside the guarded batch)
  const now = new Date().toISOString();
  const msgId = `min_${crypto.randomUUID()}`;
  const msgFingerprint = await computeHash(JSON.stringify({ save_id: saveId, action_id: actionId, list_id: listId }));
  const extraStatements = [
    env.DB.prepare(
      `INSERT INTO messages_in (id, workspace_id, user_id, channel, external_id, payload_fingerprint, raw_payload, status, created_at, updated_at)
       VALUES (?, ?, ?, 'web', ?, ?, ?, 'processed', ?, ?)`,
    ).bind(
      msgId,
      workspaceId,
      scope.user.id,
      `records_save_${actionId}`,
      msgFingerprint,
      JSON.stringify({ save_id: saveId, action_id: actionId, list_id: listId, op_count: operations.length }),
      now,
      now,
    ),
  ];

  // 6. Read workspace revision and execute guarded ledger command.
  // When no explicit expected_revision was supplied, retry transient
  // workspace revision races up to 2 times so concurrent edits to unrelated
  // columns resolve against per-cell versions instead of throwing false 409s.
  const explicitRevision = body.expected_revision !== undefined;
  const maxAttempts = explicitRevision ? 1 : 3;
  let result!: Awaited<ReturnType<typeof executeLedgerCommand>>;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const wsMeta = await getWorkspaceRevision(env.DB, workspaceId);
    if (!wsMeta) {
      return jsonError(404, 'workspace_not_found', 'Workspace not found.', requestId);
    }
    const expectedRevision = body.expected_revision ?? wsMeta.business_revision;
    const membershipRevision = await readMembershipRevision(env.DB, workspaceId);

    const commandContext = {
      workspace_id: workspaceId,
      action_id: actionId,
      expected_business_revision: expectedRevision,
      actor: { kind: 'member' as const, user_id: scope.user.id },
      membership_revision: membershipRevision,
      request_id: requestId,
      source_channel: 'web' as const,
      source_message_id: msgId,
    };

    result = await executeLedgerCommand(
      env.DB,
      commandContext,
      'records_batch',
      {
        save_id: saveId,
        action_id: actionId,
        list_id: listId,
        chunk_index: body.chunk_index ?? 0,
        chunk_count: body.chunk_count ?? 1,
        operations,
      },
      handleRecordsBatch,
      extraStatements,
      { extrasBeforeGuard: true },
    );

    if (
      result.status === 'conflict' &&
      result.error?.code === 'revision_conflict' &&
      !explicitRevision &&
      attempt + 1 < maxAttempts
    ) {
      continue;
    }
    break;
  }

  if (result.status === 'conflict') {
    const rawConflict = (result as unknown as { data?: { conflict?: RecordsConflictDetail }; summary?: string })?.data?.conflict;
    let conflictDetail: RecordsConflictDetail | string | undefined =
      rawConflict ?? (result as unknown as { summary?: string })?.summary;

    if (rawConflict && typeof rawConflict === 'object') {
      let resolvedValue = rawConflict.current_value;
      if (
        resolvedValue === undefined &&
        rawConflict.target_ref?.kind === 'interaction' &&
        rawConflict.current_token
      ) {
        try {
          const evRow = await env.DB.prepare(
            `SELECT payload_json FROM events WHERE workspace_id = ? AND id = ? LIMIT 1`,
          )
            .bind(workspaceId, rawConflict.current_token)
            .first<{ payload_json: string }>();
          if (evRow?.payload_json) {
            const p = JSON.parse(evRow.payload_json) as Record<string, unknown>;
            if (typeof p['amount'] === 'number' && typeof p['currency'] === 'string') {
              resolvedValue = {
                amount: p['amount'],
                currency: p['currency'].toUpperCase(),
                role: p['role'] === 'expected' ? 'expected' : 'offered',
              };
            } else if (typeof (p['text'] ?? p['summary'] ?? p['notes']) === 'string') {
              resolvedValue = String(p['text'] ?? p['summary'] ?? p['notes']);
            }
          }
        } catch {
          // Return conflict details without payload enrichment on malformed JSON.
        }
      }
      const conflictMemberMap =
        resolvedValue !== undefined && isAssigneeColumnId(rawConflict.column_id)
          ? await readWorkspaceMemberMap(env.DB, workspaceId)
          : null;
      const currentDisplay = formatCellOrAssigneeDisplay(
        rawConflict.column_id,
        resolvedValue,
        conflictMemberMap,
      );
      conflictDetail = {
        ...rawConflict,
        ...(resolvedValue !== undefined ? { current_value: resolvedValue } : {}),
        ...(currentDisplay !== undefined ? { current_display: currentDisplay } : {}),
      };
    }

    return jsonError(409, 'conflict', result.error?.message || result.summary || 'Conflict detected.', requestId, false, {
      conflict: conflictDetail,
    });
  }

  if (result.status === 'rejected') {
    return jsonError(400, result.error?.code || 'rejected', result.error?.message || 'Operation rejected.', requestId);
  }

  if (result.status === 'needs_clarification') {
    return jsonError(422, 'needs_clarification', result.summary || 'This save needs a missing detail before it can commit.', requestId);
  }

  const resultData = (result.data || {}) as {
    affected_count?: number;
    affected_values?: Array<{ row_ref: RecordRef; column_id: string; value: RecordValue; version: string }>;
    id_mappings?: Record<string, string>;
  };
  const affectedCount = resultData.affected_count ?? 0;

  let committedRevision = result.committed_revision;
  if (committedRevision === undefined) {
    const refreshed = await getWorkspaceRevision(env.DB, workspaceId);
    committedRevision = refreshed?.business_revision;
  }

  const hasAssigneeValues = resultData.affected_values?.some((entry) => isAssigneeColumnId(entry.column_id)) ?? false;
  const affectedMemberMap = hasAssigneeValues ? await readWorkspaceMemberMap(env.DB, workspaceId) : null;
  const enrichedAffectedValues: RecordsStreamAffectedValue[] | undefined = resultData.affected_values?.map((entry) => ({
    ...entry,
    display: formatCellOrAssigneeDisplay(entry.column_id, entry.value, affectedMemberMap) ?? '',
  }));

  const responsePayload: RecordsSaveResponse & { saved: boolean; affectedCount: number } = {
    saved: true,
    status: result.status as 'applied' | 'already_applied',
    save_id: saveId,
    action_id: actionId,
    affected_count: affectedCount,
    affectedCount,
    affected_values: enrichedAffectedValues,
    id_mappings: resultData.id_mappings,
    committed_revision: committedRevision,
  };

  if (result.status === 'applied') {
    publishRetrievalHint(undefined, env, workspaceId);

    const requiresRefresh = operations.some(
      (op) =>
        op.op === 'row.create' ||
        op.op === 'row.remove' ||
        op.op === 'row.restore' ||
        op.op === 'field.create' ||
        op.op === 'field.update' ||
        op.op === 'field.archive' ||
        op.op === 'field.restore' ||
        op.op === 'list.create' ||
        op.op === 'list.update' ||
        op.op === 'list.archive' ||
        op.op === 'list.restore' ||
        op.op === 'calculation.define',
    );
    const changeEvent: RecordsStreamChangeEvent = {
      workspace_id: workspaceId,
      revision: committedRevision ?? 0,
      source: 'records_batch',
      save_id: saveId,
      actor_user_id: scope.user.id,
      target_list_ids: [listId],
      ...(enrichedAffectedValues && enrichedAffectedValues.length > 0
        ? { affected_values: enrichedAffectedValues }
        : {}),
      requires_refresh: requiresRefresh,
      occurred_at: new Date().toISOString(),
    };
    liveChatBus.publishRecordsChange(workspaceId, changeEvent);
    if (env.WORKSPACE_ACTOR) {
      const actorId = env.WORKSPACE_ACTOR.idFromName(workspaceId);
      const stub = env.WORKSPACE_ACTOR.get(actorId);
      const notifyPromise = stub
        .fetch(
          new Request('https://workspace-actor.internal/records-notify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              action: 'records_notify',
              workspace_id: workspaceId,
              event: changeEvent,
            }),
          }),
        )
        .catch(() => undefined);
      if (ctx) ctx.waitUntil(notifyPromise);
      else await notifyPromise;
    }
  }

  return jsonSuccess(responsePayload, 200, {
    'x-request-id': requestId,
  });
}

/**
 * Ephemeral soft multiplayer presence for "Your information" (0 D1 writes).
 * Broadcasts active cell focus/editing state through WorkspaceActor DO RAM.
 */
export async function handleUpdateRecordsPresence(
  request: Request,
  env: Env,
  workspaceId: string,
  requestId: string,
  ctx?: ExecutionContext,
): Promise<Response> {
  const scope = await requireWorkspaceScope(request, env.DB, workspaceId, requestId, { csrf: true });
  if (scope instanceof Response) return scope;

  const parsed = await readJsonBody(request);
  const body = parsed.ok ? parsed.body : {};
  const listId = typeof body.list_id === 'string' && body.list_id.trim() ? body.list_id.trim().slice(0, 128) : '';
  const leaving = body.leaving === true || !listId;

  if (leaving) {
    liveChatBus.removeRecordsPresence(workspaceId, scope.user.id);
    if (env.WORKSPACE_ACTOR) {
      const stub = env.WORKSPACE_ACTOR.get(env.WORKSPACE_ACTOR.idFromName(workspaceId));
      const p = stub.fetch(new Request('https://workspace-actor.internal/records-presence', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'records_presence', workspace_id: workspaceId, remove_user_id: scope.user.id }),
      })).catch(() => undefined);
      if (ctx) ctx.waitUntil(p); else await p;
    }
    return jsonSuccess({ ok: true }, 200, { 'x-request-id': requestId });
  }

  const entry: RecordsPresenceEntry = {
    user_id: scope.user.id,
    display_name: scope.user.display_name || scope.user.email || 'Teammate',
    list_id: listId,
    row_id: typeof body.row_id === 'string' && body.row_id.trim() ? body.row_id.trim().slice(0, 128) : null,
    column_id: typeof body.column_id === 'string' && body.column_id.trim() ? body.column_id.trim().slice(0, 128) : null,
    editing: body.editing === true,
    updated_at: new Date().toISOString(),
  };

  liveChatBus.updateRecordsPresence(workspaceId, entry);
  if (env.WORKSPACE_ACTOR) {
    const stub = env.WORKSPACE_ACTOR.get(env.WORKSPACE_ACTOR.idFromName(workspaceId));
    const p = stub.fetch(new Request('https://workspace-actor.internal/records-presence', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'records_presence', workspace_id: workspaceId, entry }),
    })).catch(() => undefined);
    if (ctx) ctx.waitUntil(p); else await p;
  }

  return jsonSuccess({ ok: true, peers: liveChatBus.getRecordsPresence(workspaceId) }, 200, { 'x-request-id': requestId });
}
