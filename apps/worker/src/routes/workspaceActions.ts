/**
 * Workspace interactive action routes backed by authoritative ledger commands:
 * - POST /api/workspaces/:workspaceId/drafts/:draftId/mark-sent
 * - POST /api/workspaces/:workspaceId/tasks/:taskId/quick-action
 * - GET  /api/workspaces/:workspaceId/memory
 * - POST /api/workspaces/:workspaceId/memory/actions
 *
 * Every mutation rechecks active workspace membership, CSRF/Origin, and writes
 * exclusively through executeLedgerCommand so History/Undo and replay invariants
 * hold identically to conversational tool calls.
 */

import type { WorkspaceMemoryItem, WorkspaceMemoryListResponse } from '@otis/contracts';
import {
  DEFAULT_COMMAND_HANDLERS,
  executeLedgerCommand,
} from '@otis/ledger';
import { sha256 } from '@otis/identity';
import type { Env } from '../index.js';
import { jsonError, jsonSuccess } from '../middleware/errors.js';
import { readJsonBody, requireWorkspaceScope } from './scope.js';
import { notifyActorChatActivity } from '../dispatchHint.js';

async function currentBusinessRevision(db: D1Database, workspaceId: string): Promise<number> {
  const row = await db
    .prepare(`SELECT business_revision FROM workspaces WHERE id = ?`)
    .bind(workspaceId)
    .first<{ business_revision: number }>();
  return Number(row?.business_revision ?? 0);
}

async function runQuickLedgerCommand(
  env: Env,
  workspaceId: string,
  userId: string,
  requestId: string,
  command: string,
  args: Record<string, unknown>,
  operationId: string,
  expectedRevision?: number,
): Promise<Response> {
  const inputId = `quick_${operationId}`;
  const payload = JSON.stringify({
    text: `Explicit UI action: ${command}`,
    command,
    args,
  });
  const fingerprint = await sha256(payload);
  const now = new Date().toISOString();

  await env.DB.prepare(
    `INSERT INTO messages_in(id, workspace_id, user_id, channel, external_id, payload_fingerprint, raw_payload, status, created_at, updated_at)
     VALUES (?, ?, ?, 'web', ?, ?, ?, 'processed', ?, ?) ON CONFLICT(id) DO NOTHING`,
  )
    .bind(inputId, workspaceId, userId, inputId, fingerprint, payload, now, now)
    .run();

  const accepted = await env.DB.prepare(
    `SELECT workspace_id, user_id, payload_fingerprint FROM messages_in WHERE id = ?`,
  )
    .bind(inputId)
    .first<{ workspace_id: string; user_id: string; payload_fingerprint: string }>();
  if (
    accepted?.workspace_id !== workspaceId ||
    accepted.user_id !== userId ||
    accepted.payload_fingerprint !== fingerprint
  ) {
    return jsonError(409, 'operation_changed', 'This retry ID belongs to a different action.', requestId);
  }

  const handler = DEFAULT_COMMAND_HANDLERS[command];
  if (!handler) {
    return jsonError(400, 'unknown_command', `Unsupported action '${command}'.`, requestId);
  }

  let attempts = 0;
  let result = await executeLedgerCommand(
    env.DB,
    {
      workspace_id: workspaceId,
      actor: { kind: 'member', user_id: userId },
      membership_revision: 1,
      source_message_id: inputId,
      request_id: requestId,
      action_id: operationId,
      expected_business_revision: expectedRevision ?? (await currentBusinessRevision(env.DB, workspaceId)),
    },
    command,
    args,
    handler,
  );

  while (expectedRevision === undefined && result.status === 'conflict' && result.error?.code === 'revision_conflict' && attempts < 2) {
    attempts += 1;
    result = await executeLedgerCommand(
      env.DB,
      {
        workspace_id: workspaceId,
        actor: { kind: 'member', user_id: userId },
        membership_revision: 1,
        source_message_id: inputId,
        request_id: requestId,
        action_id: operationId,
        expected_business_revision: await currentBusinessRevision(env.DB, workspaceId),
      },
      command,
      args,
      handler,
    );
  }

  if (result.status === 'conflict' || result.status === 'rejected') {
    return jsonError(
      result.status === 'conflict' ? 409 : 400,
      result.error?.code ?? 'action_rejected',
      result.error?.message ?? 'This action could not be saved.',
      requestId,
      false,
      result.data,
    );
  }

  await notifyActorChatActivity(env, workspaceId, '').catch(() => undefined);
  return jsonSuccess(result, 200, { 'x-request-id': requestId, 'cache-control': 'no-store' });
}

/**
 * POST /api/workspaces/:workspaceId/drafts/:draftId/mark-sent
 * Explicit member confirmation that an outward draft was sent (D18).
 */
export async function handleMarkDraftSent(
  request: Request,
  env: Env,
  workspaceId: string,
  draftId: string,
  requestId: string,
): Promise<Response> {
  const scope = await requireWorkspaceScope(request, env.DB, workspaceId, requestId, { csrf: true });
  if (scope instanceof Response) return scope;

  const parsed = await readJsonBody(request);
  const body = parsed.ok ? parsed.body : {};
  const operationId =
    typeof body.operation_id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(body.operation_id)
      ? body.operation_id
      : `ms_${crypto.randomUUID()}`;

  const draft = await env.DB.prepare(
    `SELECT id FROM draft_projections WHERE workspace_id = ? AND id = ?`,
  )
    .bind(workspaceId, draftId)
    .first<{ id: string }>();
  if (!draft) {
    return jsonError(404, 'not_found', 'Draft not found in this workspace.', requestId);
  }

  return runQuickLedgerCommand(
    env,
    workspaceId,
    scope.user.id,
    requestId,
    'mark_message_sent',
    { draft_id: draftId, confirmed_by_user_id: scope.user.id },
    operationId,
  );
}

/**
 * POST /api/workspaces/:workspaceId/tasks/:taskId/quick-action
 * Authoritative quick Done / Reopen / Snooze for interactive brief items and dossiers.
 */
export async function handleTaskQuickAction(
  request: Request,
  env: Env,
  workspaceId: string,
  taskId: string,
  requestId: string,
): Promise<Response> {
  const scope = await requireWorkspaceScope(request, env.DB, workspaceId, requestId, { csrf: true });
  if (scope instanceof Response) return scope;

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return jsonError(400, 'invalid_body', 'Expected a JSON object.', requestId);
  const body = parsed.body;
  const action = typeof body.action === 'string' ? body.action : '';
  const operationId =
    typeof body.operation_id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(body.operation_id)
      ? body.operation_id
      : `ta_${crypto.randomUUID()}`;

  const taskRow = await env.DB.prepare(
    `SELECT id, revision FROM tasks WHERE workspace_id = ? AND id = ?`,
  )
    .bind(workspaceId, taskId)
    .first<{ id: string; revision: number }>();
  if (!taskRow) {
    return jsonError(404, 'not_found', 'Task not found in this workspace.', requestId);
  }

  let args: Record<string, unknown>;
  if (action === 'done') {
    args = { task_id: taskId, status: 'done', expected_revision: taskRow.revision };
  } else if (action === 'reopen') {
    args = { task_id: taskId, status: 'open', expected_revision: taskRow.revision };
  } else if (action === 'snooze') {
    const snoozeUntil = typeof body.snooze_until === 'string' ? body.snooze_until.trim() : '';
    if (!snoozeUntil || Number.isNaN(Date.parse(snoozeUntil))) {
      return jsonError(400, 'invalid_snooze', 'A valid snooze_until ISO timestamp is required.', requestId);
    }
    args = { task_id: taskId, snooze_until: snoozeUntil, expected_revision: taskRow.revision };
  } else {
    return jsonError(400, 'invalid_action', "action must be 'done', 'reopen', or 'snooze'.", requestId);
  }

  return runQuickLedgerCommand(
    env,
    workspaceId,
    scope.user.id,
    requestId,
    'update_task',
    args,
    operationId,
  );
}

/**
 * GET /api/workspaces/:workspaceId/memory
 * Lists active workspace memory notes, entity context notes, and the acting member's own notes.
 */
export async function handleListWorkspaceMemory(
  request: Request,
  env: Env,
  workspaceId: string,
  requestId: string,
): Promise<Response> {
  const scope = await requireWorkspaceScope(request, env.DB, workspaceId, requestId);
  if (scope instanceof Response) return scope;

  const url = new URL(request.url);
  const scopeFilter = url.searchParams.get('scope');
  const queryText = (url.searchParams.get('q') ?? '').trim().toLowerCase();

  const [rev, rowsRes] = await Promise.all([
    currentBusinessRevision(env.DB, workspaceId),
    env.DB.prepare(
      `SELECT m.id, m.scope, m.subject_id, m.category, m.content, m.provenance,
              m.author_user_id, m.source_message_id, m.observed_at, m.created_at AS updated_at,
              u.display_name AS author_name,
              e.name AS entity_name,
              su.display_name AS subject_user_name,
              mi.chat_id AS source_chat_id
       FROM memory_entries m
       LEFT JOIN users u ON u.id = m.author_user_id
       LEFT JOIN entities e ON m.scope = 'entity' AND e.workspace_id = m.workspace_id AND e.id = m.subject_id
       LEFT JOIN users su ON m.scope = 'member_in_workspace' AND su.id = m.subject_id
       LEFT JOIN messages_in mi ON mi.id = m.source_message_id AND mi.workspace_id = m.workspace_id
       WHERE m.workspace_id = ?
         AND m.status = 'active'
         AND (m.scope IN ('workspace', 'entity') OR (m.scope = 'member_in_workspace' AND m.subject_id = ?))
       ORDER BY m.observed_at DESC, m.id DESC
       LIMIT 200`,
    )
      .bind(workspaceId, scope.user.id)
      .all<Record<string, unknown>>(),
  ]);

  let items: WorkspaceMemoryItem[] = (rowsRes.results ?? []).map((row) => {
    const itemScope = String(row['scope']) as WorkspaceMemoryItem['scope'];
    const subjectName =
      itemScope === 'entity'
        ? (row['entity_name'] ? String(row['entity_name']) : null)
        : itemScope === 'member_in_workspace'
          ? (row['subject_user_name'] ? String(row['subject_user_name']) : 'Personal')
          : 'Workspace';
    return {
      id: String(row['id']),
      scope: itemScope,
      subject_id: row['subject_id'] ? String(row['subject_id']) : null,
      subject_name: subjectName,
      category: String(row['category']),
      content: String(row['content']),
      provenance: row['provenance'] === 'inferred' ? 'inferred' : 'stated',
      author_user_id: row['author_user_id'] ? String(row['author_user_id']) : null,
      author_name: row['author_name'] ? String(row['author_name']) : null,
      source_message_id: row['source_message_id'] ? String(row['source_message_id']) : null,
      source_chat_id: row['source_chat_id'] ? String(row['source_chat_id']) : null,
      observed_at: String(row['observed_at']),
      updated_at: String(row['updated_at']),
    };
  });

  if (scopeFilter && ['workspace', 'entity', 'member_in_workspace'].includes(scopeFilter)) {
    items = items.filter((item) => item.scope === scopeFilter);
  }
  if (queryText) {
    items = items.filter(
      (item) =>
        item.content.toLowerCase().includes(queryText) ||
        (item.subject_name ?? '').toLowerCase().includes(queryText) ||
        item.category.toLowerCase().includes(queryText),
    );
  }

  const response: WorkspaceMemoryListResponse = {
    items,
    total: items.length,
    as_of_business_revision: rev,
  };
  return jsonSuccess(response, 200, { 'x-request-id': requestId, 'cache-control': 'no-store' });
}

/**
 * POST /api/workspaces/:workspaceId/memory/actions
 * Supports `remember_context` (add or supersede/edit) and `forget_memory`.
 */
export async function handleWorkspaceMemoryAction(
  request: Request,
  env: Env,
  workspaceId: string,
  requestId: string,
): Promise<Response> {
  const scope = await requireWorkspaceScope(request, env.DB, workspaceId, requestId, { csrf: true });
  if (scope instanceof Response) return scope;

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return jsonError(400, 'invalid_body', 'Expected a JSON object.', requestId);
  const body = parsed.body;
  const command = typeof body.command === 'string' ? body.command : '';
  if (command !== 'remember_context' && command !== 'forget_memory') {
    return jsonError(400, 'invalid_command', "command must be 'remember_context' or 'forget_memory'.", requestId);
  }
  const args = body.args && typeof body.args === 'object' && !Array.isArray(body.args)
    ? ({ ...(body.args as Record<string, unknown>) })
    : null;
  if (!args) {
    return jsonError(400, 'invalid_args', 'args must be an object.', requestId);
  }
  if (command === 'remember_context' && args.scope === 'member_in_workspace') {
    // Member-scoped personal notes are always bound to the authenticated caller.
    args.subject_id = scope.user.id;
  }
  const operationId =
    typeof body.operation_id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(body.operation_id)
      ? body.operation_id
      : `mem_${crypto.randomUUID()}`;
  const expectedRevision =
    typeof body.expected_revision === 'number' && Number.isSafeInteger(body.expected_revision) && body.expected_revision >= 0
      ? body.expected_revision
      : undefined;

  return runQuickLedgerCommand(
    env,
    workspaceId,
    scope.user.id,
    requestId,
    command,
    args,
    operationId,
    expectedRevision,
  );
}
