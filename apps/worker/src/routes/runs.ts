/**
 * Run routes: authoritative run status, and the author-scoped stop control.
 * Stop cancels future steps and continuations; already committed actions are
 * preserved (stop is not undo).
 */

import type {
  MemorySourceReference,
  PendingClarification,
  PublicActivity,
  RunActionSummary,
  RunBatchResponse,
  RunDetailResponse,
  RunDraftSummary,
  RunEvidenceReference,
  RunStepSummary,
  RunUsageSummary,
} from '@otis/contracts';
import type { AgentRun } from '@otis/contracts';
import { DOMAIN_BOUNDS } from '@otis/contracts';
import { retryRun, stopRun, ActorError } from '../actor/dispatch.js';
import { publishDispatchHint } from '../dispatchHint.js';
import type { Env } from '../index.js';
import { jsonError, jsonSuccess } from '../middleware/errors.js';
import { publicActivityFromRow } from '../chat/activity.js';
import { requireWorkspaceScope } from './scope.js';

function parseRun(row: Record<string, unknown>): AgentRun {
  return {
    id: String(row['id']),
    workspace_id: String(row['workspace_id']),
    chat_id: row['chat_id'] ? String(row['chat_id']) : null,
    source_message_id: row['source_message_id'] ? String(row['source_message_id']) : null,
    source_job_id: row['source_job_id'] ? String(row['source_job_id']) : null,
    executor_kind: String(row['executor_kind']) as AgentRun['executor_kind'],
    status: String(row['status']) as AgentRun['status'],
    model_key: row['model_key'] ? String(row['model_key']) : null,
    attempt_id: row['attempt_id'] ? String(row['attempt_id']) : null,
    lease_fence: Number(row['lease_fence'] ?? 0),
    error_code: row['error_code'] ? String(row['error_code']) : null,
    error_message: row['error_message'] ? String(row['error_message']) : null,
    created_at: String(row['created_at']),
    updated_at: String(row['updated_at']),
  };
}

function mapStepRow(row: Record<string, unknown>): RunStepSummary {
  return {
    step_index: Number(row['step_index']),
    tool_name: String(row['tool_name']),
    status: String(row['status']) as RunStepSummary['status'],
    action_id: row['action_id'] ? String(row['action_id']) : null,
    // `update_preference` stores MemberSettings rather than a CommandResult;
    // the owner boundary normalizes both into one displayable value.
    result: decodeToolResult(row['result_json']),
    created_at: String(row['created_at']),
    updated_at: String(row['updated_at']),
  };
}

function mapActionRow(row: Record<string, unknown>): RunActionSummary {
  return {
    action_id: String(row['action_id']),
    command_name: String(row['command_name']),
    result_status: String(row['result_status']),
    committed_revision: Number(row['committed_revision']),
    summary: readSummary(row['result_json']),
    created_at: String(row['created_at']),
  };
}

function mapClarificationRow(row: Record<string, unknown>): PendingClarification {
  return {
    id: String(row['id']),
    workspace_id: String(row['workspace_id']),
    chat_id: String(row['chat_id']),
    run_id: String(row['run_id']),
    source_message_id: String(row['source_message_id']),
    requester_user_id: String(row['requester_user_id']),
    question: String(row['question']),
    intended_operation: String(row['intended_operation']),
    missing_fields: parseStringArray(row['missing_fields']),
    candidates_json: row['candidates_json'] ? String(row['candidates_json']) : null,
    source_revision: Number(row['source_revision']),
    status: String(row['status']) as 'pending',
    resolution_response: row['resolution_response'] ? String(row['resolution_response']) : null,
    resolved_at: row['resolved_at'] ? String(row['resolved_at']) : null,
    created_at: String(row['created_at']),
    updated_at: String(row['updated_at']),
  };
}

/** Memory ids referenced by memory-tool step results, at most 12 per run. */
function collectMemoryIds(steps: RunStepSummary[]): string[] {
  const memoryIds: string[] = [];
  const seen = new Set<string>();
  for (const step of steps) {
    if (!['search_memory', 'get_memory', 'remember_context', 'forget_memory'].includes(step.tool_name)) continue;
    const res = step.result as Record<string, unknown> | null;
    const data = res?.['data'] ?? res;
    for (const entry of Array.isArray(data) ? data : data ? [data] : []) {
      if (!entry || typeof entry !== 'object') continue;
      const entryObj = entry as Record<string, unknown>;
      const id = typeof entryObj['id'] === 'string'
        ? entryObj['id']
        : typeof entryObj['memory_id'] === 'string'
        ? entryObj['memory_id']
        : typeof entryObj['entry_id'] === 'string'
        ? entryObj['entry_id']
        : null;
      if (id && !seen.has(id) && memoryIds.length < 12) {
        seen.add(id);
        memoryIds.push(id);
      }
    }
  }
  return memoryIds;
}

function mapSourceRow(row: { id: string; provenance: 'stated' | 'inferred'; observed_at: string; display_name: string | null }): MemorySourceReference {
  return {
    memory_id: row.id,
    provenance: row.provenance ?? 'stated',
    label: `${row.display_name ?? 'Workspace'} · ${row.observed_at ? row.observed_at.slice(0, 10) : 'Note'}`,
  };
}

/** Collects draft IDs and grounded non-memory references directly from persisted run steps. */
function collectRunStepRefs(steps: RunStepSummary[]): {
  draftIds: Array<{ draftId: string; actionId: string }>;
  entityIds: string[];
  messageRefs: Array<{ messageId: string; chatId: string | null; label: string }>;
  documentRefs: Array<{ documentId: string; label: string }>;
} {
  const draftIds: Array<{ draftId: string; actionId: string }> = [];
  const seenDrafts = new Set<string>();
  const entityIds: string[] = [];
  const seenEntities = new Set<string>();
  const messageRefs: Array<{ messageId: string; chatId: string | null; label: string }> = [];
  const seenMessages = new Set<string>();
  const documentRefs: Array<{ documentId: string; label: string }> = [];
  const seenDocs = new Set<string>();

  const addEntity = (id: unknown) => {
    if (typeof id === 'string' && id.trim() && !seenEntities.has(id) && entityIds.length < 10) {
      seenEntities.add(id);
      entityIds.push(id);
    }
  };

  for (const step of steps) {
    const res = step.result as Record<string, unknown> | null;
    if (!res || typeof res !== 'object') continue;
    const data = (res['data'] && typeof res['data'] === 'object' ? res['data'] : res) as Record<string, unknown>;

    if (
      step.tool_name === 'record_draft' ||
      step.tool_name === 'draft_message' ||
      step.tool_name === 'update_draft' ||
      step.tool_name === 'mark_message_sent'
    ) {
      const draftId =
        typeof data['draft_id'] === 'string'
          ? data['draft_id']
          : Array.isArray(res['affected_resource_ids']) && typeof res['affected_resource_ids'][0] === 'string'
            ? String(res['affected_resource_ids'][0])
            : null;
      if (draftId && !seenDrafts.has(draftId)) {
        seenDrafts.add(draftId);
        draftIds.push({ draftId, actionId: step.action_id ?? '' });
      }
      addEntity(data['entity_id']);
      continue;
    }

    if (
      step.tool_name === 'create_entity' ||
      step.tool_name === 'upsert_entity' ||
      step.tool_name === 'rename_entity' ||
      step.tool_name === 'set_field' ||
      step.tool_name === 'set_fields' ||
      step.tool_name === 'change_contact' ||
      step.tool_name === 'log_event' ||
      step.tool_name === 'create_task' ||
      step.tool_name === 'resolve_conflict'
    ) {
      addEntity(data['entity_id']);
      const affected = res['affected_resource_ids'];
      if (Array.isArray(affected)) {
        for (const item of affected) {
          if (typeof item === 'string' && item.startsWith('ent_')) addEntity(item);
        }
      }
      continue;
    }

    if (step.tool_name === 'find_entities') {
      const candidates = Array.isArray(data['candidates']) ? data['candidates'] : [];
      for (const cand of (candidates as Array<Record<string, unknown>>).slice(0, 6)) {
        if (cand && typeof cand === 'object' && typeof cand['id'] === 'string') {
          addEntity(cand['id']);
        }
      }
      continue;
    }

    if (step.tool_name === 'query') {
      const entityObj = data['entity'] as Record<string, unknown> | undefined;
      if (entityObj && typeof entityObj === 'object') addEntity(entityObj['id']);
      const rows = Array.isArray(data['rows']) ? data['rows'] : Array.isArray(data['items']) ? data['items'] : [];
      for (const row of (rows as Array<Record<string, unknown>>).slice(0, 6)) {
        if (!row || typeof row !== 'object') continue;
        if (typeof row['entity_id'] === 'string') addEntity(row['entity_id']);
        else if (typeof row['id'] === 'string' && row['id'].startsWith('ent_')) addEntity(row['id']);
      }
      continue;
    }

    if (step.tool_name === 'read_source') {
      const msg = (data['message'] && typeof data['message'] === 'object' ? data['message'] : data) as Record<string, unknown>;
      const msgId = typeof msg['message_id'] === 'string' ? msg['message_id'] : typeof msg['id'] === 'string' ? msg['id'] : null;
      if (msgId && !seenMessages.has(msgId) && messageRefs.length < 6) {
        seenMessages.add(msgId);
        const chatId = typeof msg['chat_id'] === 'string' ? msg['chat_id'] : null;
        const author = typeof msg['author_name'] === 'string' && msg['author_name'] ? msg['author_name'] : 'Chat message';
        const datePart = typeof msg['created_at'] === 'string' ? msg['created_at'].slice(0, 10) : '';
        messageRefs.push({ messageId: msgId, chatId, label: datePart ? `${author} · ${datePart}` : author });
      }
      continue;
    }

    if (step.tool_name === 'read_document' || step.tool_name === 'document_publish') {
      const docObj = (data['document'] && typeof data['document'] === 'object' ? data['document'] : data) as Record<string, unknown>;
      const docId = typeof docObj['id'] === 'string' ? docObj['id'] : typeof data['document_id'] === 'string' ? data['document_id'] : null;
      if (docId && !seenDocs.has(docId) && documentRefs.length < 6) {
        seenDocs.add(docId);
        const title = typeof docObj['title'] === 'string' && docObj['title'].trim()
          ? docObj['title'].trim()
          : typeof docObj['filename'] === 'string' && docObj['filename'].trim()
            ? docObj['filename'].trim()
            : 'Document';
        documentRefs.push({ documentId: docId, label: title });
      }
    }
  }

  return { draftIds, entityIds, messageRefs, documentRefs };
}

async function hydrateRunDrafts(
  db: D1Database,
  workspaceId: string,
  pairs: Array<{ draftId: string; actionId: string }>,
): Promise<Map<string, RunDraftSummary>> {
  const map = new Map<string, RunDraftSummary>();
  if (pairs.length === 0) return map;
  const uniqueIds = [...new Set(pairs.map((p) => p.draftId))];
  const actionByDraft = new Map(pairs.map((p) => [p.draftId, p.actionId]));
  for (let offset = 0; offset < uniqueIds.length; offset += 90) {
    const group = uniqueIds.slice(offset, offset + 90);
    const placeholders = group.map(() => '?').join(',');
    const rows = (
      await db
        .prepare(
          `SELECT d.id, d.entity_id, d.channel, d.recipient_address, d.content_text, d.status, d.updated_at,
                  e.name AS entity_name
           FROM draft_projections d
           LEFT JOIN entities e ON e.workspace_id = d.workspace_id AND e.id = d.entity_id
           WHERE d.workspace_id = ? AND d.id IN (${placeholders})`,
        )
        .bind(workspaceId, ...group)
        .all<Record<string, unknown>>()
    ).results || [];
    for (const row of rows) {
      const draftId = String(row['id']);
      const isSent = row['status'] === 'member_confirmed_sent';
      map.set(draftId, {
        draft_id: draftId,
        action_id: actionByDraft.get(draftId) ?? '',
        channel: String(row['channel'] ?? 'whatsapp'),
        recipient_address: row['recipient_address'] ? String(row['recipient_address']) : null,
        language: null,
        content_text: String(row['content_text'] ?? ''),
        entity_id: row['entity_id'] ? String(row['entity_id']) : null,
        entity_name: row['entity_name'] ? String(row['entity_name']) : null,
        status: isSent ? 'member_confirmed_sent' : 'draft',
        sent_at: isSent && row['updated_at'] ? String(row['updated_at']) : null,
      });
    }
  }
  return map;
}

async function hydrateEntityNames(
  db: D1Database,
  workspaceId: string,
  entityIds: string[],
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const unique = [...new Set(entityIds)];
  if (unique.length === 0) return map;
  for (let offset = 0; offset < unique.length; offset += 90) {
    const group = unique.slice(offset, offset + 90);
    const placeholders = group.map(() => '?').join(',');
    const rows = (
      await db
        .prepare(`SELECT id, name FROM entities WHERE workspace_id = ? AND id IN (${placeholders})`)
        .bind(workspaceId, ...group)
        .all<{ id: string; name: string }>()
    ).results || [];
    for (const row of rows) map.set(row.id, row.name);
  }
  return map;
}

function buildRunReferences(
  collected: ReturnType<typeof collectRunStepRefs>,
  entityNames: Map<string, string>,
  sources: MemorySourceReference[],
): RunEvidenceReference[] {
  const refs: RunEvidenceReference[] = [];
  for (const entityId of collected.entityIds) {
    const name = entityNames.get(entityId);
    if (!name) continue;
    refs.push({ kind: 'entity', id: entityId, label: name, entity_id: entityId });
  }
  for (const doc of collected.documentRefs) {
    refs.push({ kind: 'document', id: doc.documentId, label: doc.label, document_id: doc.documentId });
  }
  for (const msg of collected.messageRefs) {
    refs.push({ kind: 'message', id: msg.messageId, label: msg.label, chat_id: msg.chatId, message_id: msg.messageId });
  }
  for (const src of sources) {
    refs.push({ kind: 'memory', id: src.memory_id, label: src.label, provenance: src.provenance });
  }
  return refs;
}

/**
 * GET /api/workspaces/:workspaceId/runs/:runId
 */
export async function handleGetRun(
  request: Request,
  env: Env,
  workspaceId: string,
  runId: string,
  requestId: string,
): Promise<Response> {
  const scope = await requireWorkspaceScope(request, env.DB, workspaceId, requestId);
  if (scope instanceof Response) return scope;

  const runRow = await env.DB
    .prepare(
      `SELECT id, workspace_id, chat_id, source_message_id, source_job_id, executor_kind, status,
              model_key, attempt_id, lease_fence, error_code, error_message, agent_progress_json, created_at, updated_at
       FROM agent_runs WHERE id = ? AND workspace_id = ?`,
    )
    .bind(runId, workspaceId)
    .first<Record<string, unknown>>();

  if (!runRow) {
    return jsonError(404, 'run_not_found', 'Run not found in this workspace.', requestId);
  }
  const run = parseRun(runRow);

  const detailBatch = await env.DB.batch([
    env.DB
      .prepare(
        `SELECT step_index, tool_name, status, action_id, result_json, created_at, updated_at
         FROM run_steps WHERE run_id = ? AND workspace_id = ?
         ORDER BY step_index ASC`,
      )
      .bind(runId, workspaceId),
    env.DB
      .prepare(
        `SELECT action_id, command_name, result_status, committed_revision, result_json, created_at
         FROM action_receipts WHERE workspace_id = ? AND (run_id = ? OR source_message_id = ?)
         ORDER BY created_at ASC, action_id ASC`,
      )
      .bind(workspaceId, runId, run.source_message_id),
    env.DB
      .prepare(
        `SELECT id, workspace_id, chat_id, run_id, source_message_id, requester_user_id, question,
                intended_operation, missing_fields, candidates_json, source_revision, status,
                resolution_response, resolved_at, created_at, updated_at
         FROM pending_clarifications WHERE run_id = ? AND workspace_id = ? AND status = 'pending'
         ORDER BY created_at DESC LIMIT 1`,
      )
      .bind(runId, workspaceId),
    ...(run.chat_id
      ? [
          env.DB
            .prepare(
              `SELECT id, workspace_id, chat_id, run_id, cursor, type, payload_json, created_at
               FROM run_activity WHERE workspace_id = ? AND chat_id = ? AND run_id = ?
               ORDER BY cursor DESC LIMIT 200`,
            )
            .bind(workspaceId, run.chat_id, runId),
        ]
      : []),
  ]);

  const steps: RunStepSummary[] = ((detailBatch[0]?.results ?? []) as Record<string, unknown>[]).map(mapStepRow);
  const actions: RunActionSummary[] = ((detailBatch[1]?.results ?? []) as Record<string, unknown>[]).map(mapActionRow);
  const clarification = ((detailBatch[2]?.results ?? [])[0] as Record<string, unknown> | undefined) ?? null;
  const activities: PublicActivity[] = run.chat_id
    ? (((detailBatch[3]?.results ?? []) as Record<string, unknown>[]).slice().reverse().map(publicActivityFromRow))
    : [];

  const body: RunDetailResponse = {
    run,
    steps,
    actions,
    activities,
    pending_clarification: clarification ? mapClarificationRow(clarification) : null,
    status: run.status,
    usage: summarizeRunUsage(runRow['agent_progress_json']),
  };
  const memoryIds = collectMemoryIds(steps);
  const stepRefs = collectRunStepRefs(steps);
  const [sourceRows, draftMap, entityNames] = await Promise.all([
    memoryIds.length > 0
      ? env.DB
          .prepare(
            `SELECT m.id, m.provenance, m.observed_at, u.display_name
             FROM memory_entries m
             LEFT JOIN users u ON u.id = m.author_user_id
             WHERE m.workspace_id = ? AND m.id IN (${memoryIds.map(() => '?').join(',')})`,
          )
          .bind(workspaceId, ...memoryIds)
          .all<{ id: string; provenance: 'stated' | 'inferred'; observed_at: string; display_name: string | null }>()
          .then((res) => res.results ?? [])
      : Promise.resolve([]),
    hydrateRunDrafts(env.DB, workspaceId, stepRefs.draftIds),
    hydrateEntityNames(env.DB, workspaceId, stepRefs.entityIds),
  ]);
  const sourceById = new Map(sourceRows.map((row) => [row.id, mapSourceRow(row)]));
  body.sources = memoryIds
    .map((id) => sourceById.get(id))
    .filter((s): s is MemorySourceReference => Boolean(s));
  const drafts = stepRefs.draftIds
    .map((p) => draftMap.get(p.draftId))
    .filter((d): d is RunDraftSummary => Boolean(d));
  if (drafts.length > 0) body.drafts = drafts;
  const refs = buildRunReferences(stepRefs, entityNames, body.sources);
  if (refs.length > 0) body.references = refs;

  return jsonSuccess(body, 200, { 'x-request-id': requestId });
}

/**
 * GET /api/workspaces/:workspaceId/runs?ids=a,b,c
 *
 * One batched page of the same RunDetailResponse shapes as the single-run
 * route, in request order, omitting unknown ids. Snapshot and older-page
 * loads use this instead of one HTTP roundtrip per run.
 */
export async function handleListRuns(
  request: Request,
  env: Env,
  workspaceId: string,
  requestId: string,
): Promise<Response> {
  const scope = await requireWorkspaceScope(request, env.DB, workspaceId, requestId);
  if (scope instanceof Response) return scope;

  const seen = new Set<string>();
  const ids: string[] = [];
  const requested = new URL(request.url).searchParams.get('ids') ?? '';
  for (const raw of requested.split(',')) {
    const id = raw.trim();
    if (!id || id.length > 128 || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length >= DOMAIN_BOUNDS.MAX_TRANSCRIPT_PAGE) break;
  }
  const runs = await loadRunDetailsBatch(env.DB, workspaceId, ids);
  return jsonSuccess({ runs } satisfies RunBatchResponse, 200, { 'x-request-id': requestId });
}

/**
 * Shared batched run hydration used by both GET /runs?ids=... and
 * GET /chats/:chatId/snapshot. Batches steps, activities, and pending
 * clarifications into one roundtrip instead of serial queries.
 */
export async function loadRunDetailsBatch(
  db: D1Database,
  workspaceId: string,
  rawIds: string[],
): Promise<RunDetailResponse[]> {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const raw of rawIds) {
    const id = raw.trim();
    if (!id || id.length > 128 || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length >= DOMAIN_BOUNDS.MAX_TRANSCRIPT_PAGE) break;
  }
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => '?').join(',');

  const runRows = (
    await db
      .prepare(
        `SELECT id, workspace_id, chat_id, source_message_id, source_job_id, executor_kind, status,
                model_key, attempt_id, lease_fence, error_code, error_message, agent_progress_json, created_at, updated_at
         FROM agent_runs WHERE workspace_id = ? AND id IN (${placeholders})`,
      )
      .bind(workspaceId, ...ids)
      .all<Record<string, unknown>>()
  ).results || [];
  const runsById = new Map(runRows.map((row) => [String(row['id']), parseRun(row)]));
  const progressByRunId = new Map(runRows.map((row) => [String(row['id']), row['agent_progress_json']]));
  if (runsById.size === 0) return [];
  const found = ids.filter((id) => runsById.has(id));
  const foundPlaceholders = found.map(() => '?').join(',');

  const sourceMessageIds = [...new Set(
    [...runsById.values()].map((run) => run.source_message_id).filter((id): id is string => Boolean(id)),
  )];
  const actionSelect = `SELECT run_id, source_message_id, action_id, command_name, result_status, committed_revision, result_json, created_at
           FROM action_receipts WHERE workspace_id = ? AND `;

  const childStmts: D1PreparedStatement[] = [
    db
      .prepare(
        `SELECT run_id, step_index, tool_name, status, action_id, result_json, created_at, updated_at
         FROM run_steps WHERE workspace_id = ? AND run_id IN (${foundPlaceholders})
         ORDER BY run_id ASC, step_index ASC`,
      )
      .bind(workspaceId, ...found),
    db
      .prepare(`${actionSelect}run_id IN (${foundPlaceholders})`)
      .bind(workspaceId, ...found),
    sourceMessageIds.length > 0
      ? db
          .prepare(`${actionSelect}source_message_id IN (${sourceMessageIds.map(() => '?').join(',')})`)
          .bind(workspaceId, ...sourceMessageIds)
      : db.prepare(`SELECT 1 WHERE 1 = 0`),
    db
      .prepare(
        `SELECT id, workspace_id, chat_id, run_id, cursor, type, payload_json, created_at FROM (
           SELECT id, workspace_id, chat_id, run_id, cursor, type, payload_json, created_at,
                  ROW_NUMBER() OVER (PARTITION BY run_id ORDER BY cursor DESC) AS rn
           FROM run_activity WHERE workspace_id = ? AND run_id IN (${foundPlaceholders})
         ) WHERE rn <= 200`,
      )
      .bind(workspaceId, ...found),
    db
      .prepare(
        `SELECT id, workspace_id, chat_id, run_id, source_message_id, requester_user_id, question,
                intended_operation, missing_fields, candidates_json, source_revision, status,
                resolution_response, resolved_at, created_at, updated_at
         FROM pending_clarifications WHERE workspace_id = ? AND run_id IN (${foundPlaceholders}) AND status = 'pending'
         ORDER BY created_at DESC`,
      )
      .bind(workspaceId, ...found),
  ];
  const childBatch = await db.batch(childStmts);
  const stepRows = (childBatch[0]?.results ?? []) as Record<string, unknown>[];
  const directRows = (childBatch[1]?.results ?? []) as Record<string, unknown>[];
  const viaSourceRows = sourceMessageIds.length > 0 ? ((childBatch[2]?.results ?? []) as Record<string, unknown>[]) : [];
  const activityRows = (childBatch[3]?.results ?? []) as Record<string, unknown>[];
  const clarificationRows = (childBatch[4]?.results ?? []) as Record<string, unknown>[];

  const stepsByRun = new Map<string, RunStepSummary[]>();
  for (const row of stepRows) {
    const runId = String(row['run_id']);
    const list = stepsByRun.get(runId) ?? [];
    list.push(mapStepRow(row));
    stepsByRun.set(runId, list);
  }

  const actionRows: Record<string, unknown>[] = [];
  const seenActions = new Set<string>();
  for (const row of [...directRows, ...viaSourceRows].sort((left, right) => {
    const leftAt = String(left['created_at']);
    const rightAt = String(right['created_at']);
    if (leftAt !== rightAt) return leftAt < rightAt ? -1 : 1;
    const leftId = String(left['action_id']);
    const rightId = String(right['action_id']);
    return leftId === rightId ? 0 : leftId < rightId ? -1 : 1;
  })) {
    const id = String(row['action_id']);
    if (seenActions.has(id)) continue;
    seenActions.add(id);
    actionRows.push(row);
  }
  const sourceToRun = new Map<string, string>();
  for (const run of runsById.values()) {
    if (run.source_message_id) sourceToRun.set(run.source_message_id, run.id);
  }
  const actionsByRun = new Map<string, RunActionSummary[]>();
  for (const row of actionRows) {
    const targets = new Set<string>();
    const direct = row['run_id'] ? String(row['run_id']) : null;
    if (direct && runsById.has(direct)) targets.add(direct);
    const viaSource = row['source_message_id'] ? sourceToRun.get(String(row['source_message_id'])) : undefined;
    if (viaSource) targets.add(viaSource);
    if (targets.size === 0) continue;
    const summary = mapActionRow(row);
    for (const runId of targets) {
      const list = actionsByRun.get(runId) ?? [];
      list.push(summary);
      actionsByRun.set(runId, list);
    }
  }

  const activitiesByRun = new Map<string, PublicActivity[]>();
  for (const row of activityRows) {
    const runId = String(row['run_id']);
    const list = activitiesByRun.get(runId) ?? [];
    list.push(publicActivityFromRow(row));
    activitiesByRun.set(runId, list);
  }
  for (const [runId, list] of activitiesByRun) {
    list.sort((left, right) => right.cursor - left.cursor);
    activitiesByRun.set(runId, list.slice(0, 200).reverse());
  }

  const clarificationByRun = new Map<string, PendingClarification>();
  for (const row of clarificationRows) {
    const runId = String(row['run_id']);
    if (!clarificationByRun.has(runId)) clarificationByRun.set(runId, mapClarificationRow(row));
  }

  const memoryIds = new Set<string>();
  const memoryIdsByRun = new Map<string, string[]>();
  for (const runId of found) {
    const collected = collectMemoryIds(stepsByRun.get(runId) ?? []);
    memoryIdsByRun.set(runId, collected);
    for (const id of collected) memoryIds.add(id);
  }
  const sourceById = new Map<string, MemorySourceReference>();
  const memoryIdList = [...memoryIds];
  if (memoryIdList.length > 0) {
    const memStmts: D1PreparedStatement[] = [];
    for (let offset = 0; offset < memoryIdList.length; offset += 98) {
      const group = memoryIdList.slice(offset, offset + 98);
      const sourcePlaceholders = group.map(() => '?').join(',');
      memStmts.push(
        db
          .prepare(
            `SELECT m.id, m.provenance, m.observed_at, u.display_name
             FROM memory_entries m
             LEFT JOIN users u ON u.id = m.author_user_id
             WHERE m.workspace_id = ? AND m.id IN (${sourcePlaceholders})`,
          )
          .bind(workspaceId, ...group),
      );
    }
    const memBatch = await db.batch(memStmts);
    for (const res of memBatch) {
      for (const row of ((res.results ?? []) as Array<{ id: string; provenance: 'stated' | 'inferred'; observed_at: string; display_name: string | null }>)) {
        sourceById.set(row.id, mapSourceRow(row));
      }
    }
  }

  const stepRefsByRun = new Map<string, ReturnType<typeof collectRunStepRefs>>();
  const allDraftPairs: Array<{ draftId: string; actionId: string }> = [];
  const allEntityIds: string[] = [];
  for (const id of found) {
    const collected = collectRunStepRefs(stepsByRun.get(id) ?? []);
    stepRefsByRun.set(id, collected);
    allDraftPairs.push(...collected.draftIds);
    allEntityIds.push(...collected.entityIds);
  }
  const [batchDraftMap, batchEntityNames] = await Promise.all([
    hydrateRunDrafts(db, workspaceId, allDraftPairs),
    hydrateEntityNames(db, workspaceId, allEntityIds),
  ]);

  const runs: RunDetailResponse[] = [];
  for (const id of found) {
    const run = runsById.get(id)!;
    const sources = (memoryIdsByRun.get(id) ?? [])
      .map((memoryId) => sourceById.get(memoryId))
      .filter((source): source is MemorySourceReference => Boolean(source));
    const collected = stepRefsByRun.get(id)!;
    const drafts = collected.draftIds
      .map((p) => batchDraftMap.get(p.draftId))
      .filter((d): d is RunDraftSummary => Boolean(d));
    const references = buildRunReferences(collected, batchEntityNames, sources);
    runs.push({
      run,
      steps: stepsByRun.get(id) ?? [],
      actions: actionsByRun.get(id) ?? [],
      activities: activitiesByRun.get(id) ?? [],
      pending_clarification: clarificationByRun.get(id) ?? null,
      status: run.status,
      sources,
      ...(drafts.length > 0 ? { drafts } : {}),
      ...(references.length > 0 ? { references } : {}),
      usage: summarizeRunUsage(progressByRunId.get(id)),
    });
  }
  return runs;
}

function decodeToolResult(value: unknown): unknown {
  if (typeof value !== 'string' || value.length === 0) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function readSummary(value: unknown): string | null {
  const parsed = decodeToolResult(value) as { summary?: unknown } | null;
  return parsed && typeof parsed.summary === 'string' ? parsed.summary : null;
}

function parseStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

interface RawUsage {
  inputTokens?: unknown;
  outputTokens?: unknown;
  cacheReadTokens?: unknown;
  reasoningTokens?: unknown;
  totalTokens?: unknown;
}

function summarizeRunUsage(progressJson: unknown): RunUsageSummary | null {
  if (typeof progressJson !== 'string' || !progressJson) return null;
  let parsed: {
    completedRounds?: Array<{ usage?: RawUsage | null }>;
    finalUsage?: RawUsage | null;
    timing?: { startedAtMs?: unknown; firstTextMs?: unknown; completedAtMs?: unknown };
  };
  try {
    parsed = JSON.parse(progressJson) as typeof parsed;
  } catch {
    return null;
  }
  const rounds = Array.isArray(parsed.completedRounds) ? parsed.completedRounds : [];
  const usages: RawUsage[] = [];
  for (const r of rounds) {
    if (r?.usage && typeof r.usage === 'object') usages.push(r.usage);
  }
  if (parsed.finalUsage && typeof parsed.finalUsage === 'object') {
    usages.push(parsed.finalUsage);
  }
  const sumNullable = (getter: (u: RawUsage) => unknown): number | null => {
    let seen = false;
    let total = 0;
    for (const u of usages) {
      const val = getter(u);
      if (typeof val === 'number' && Number.isFinite(val)) {
        seen = true;
        total += val;
      }
    }
    return seen ? total : null;
  };
  const startedAtMs = typeof parsed.timing?.startedAtMs === 'number' && Number.isFinite(parsed.timing.startedAtMs) ? parsed.timing.startedAtMs : null;
  const completedAtMs = typeof parsed.timing?.completedAtMs === 'number' && Number.isFinite(parsed.timing.completedAtMs) ? parsed.timing.completedAtMs : null;
  const firstTextMs = typeof parsed.timing?.firstTextMs === 'number' && Number.isFinite(parsed.timing.firstTextMs) ? parsed.timing.firstTextMs : null;
  const totalMs = startedAtMs !== null && completedAtMs !== null && completedAtMs >= startedAtMs ? completedAtMs - startedAtMs : null;
  const roundsCount = rounds.length + (parsed.finalUsage ? 1 : 0);
  if (usages.length === 0 && roundsCount === 0 && firstTextMs === null && totalMs === null) return null;
  return {
    input_tokens: sumNullable((u) => u.inputTokens),
    output_tokens: sumNullable((u) => u.outputTokens),
    cache_read_tokens: sumNullable((u) => u.cacheReadTokens),
    reasoning_tokens: sumNullable((u) => u.reasoningTokens),
    total_tokens: sumNullable((u) => u.totalTokens),
    rounds_count: roundsCount,
    first_text_ms: firstTextMs,
    total_ms: totalMs,
  };
}

/**
 * POST /api/workspaces/:workspaceId/runs/:runId/stop
 */
export async function handleStopRun(
  request: Request,
  env: Env,
  workspaceId: string,
  runId: string,
  requestId: string,
): Promise<Response> {
  const scope = await requireWorkspaceScope(request, env.DB, workspaceId, requestId, { csrf: true });
  if (scope instanceof Response) return scope;

  try {
    // Best-effort live abort in the workspace actor's isolate (F08): stops
    // provider spend for turns executing there. Any failure falls through —
    // the D1 cancelled marking in stopRun is the authority every isolate
    // honors, and an already-settled run aborts nothing.
    if (env.WORKSPACE_ACTOR) {
      try {
        const stub = env.WORKSPACE_ACTOR.get(env.WORKSPACE_ACTOR.idFromName(workspaceId));
        const abortRes = await stub.fetch(
          new Request('http://actor/stop', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'stop', workspace_id: workspaceId, run_id: runId }),
          }),
        );
        await abortRes.text().catch(() => undefined);
      } catch {
        // Fall through to the durable stop below.
      }
    }
    const result = await stopRun(env.DB, {
      workspaceId,
      runId,
      actorUserId: scope.user.id,
    });
    return jsonSuccess(
      { status: 'ok', stopped: result.stopped, run_status: result.status },
      200,
      { 'x-request-id': requestId },
    );
  } catch (err) {
    if (err instanceof ActorError) {
      if (err.code === 'run_not_found') {
        return jsonError(404, err.code, err.message, requestId);
      }
      return jsonError(403, err.code, err.message, requestId);
    }
    throw err;
  }
}

/**
 * POST /api/workspaces/:workspaceId/runs/:runId/retry
 *
 * Requeues a terminally failed (or partial) run for a fresh attempt.
 * Completed receipts and steps survive, so the continuation resumes work
 * instead of repeating it. Only the chat author may retry; live, queued,
 * succeeded and cancelled runs report back unretried.
 */
export async function handleRetryRun(
  request: Request,
  env: Env,
  workspaceId: string,
  runId: string,
  requestId: string,
  ctx?: ExecutionContext,
): Promise<Response> {
  const scope = await requireWorkspaceScope(request, env.DB, workspaceId, requestId, { csrf: true });
  if (scope instanceof Response) return scope;

  try {
    const result = await retryRun(env.DB, {
      workspaceId,
      runId,
      actorUserId: scope.user.id,
    });
    if (result.retried) {
      publishDispatchHint(ctx, env, workspaceId);
    }
    return jsonSuccess(
      { status: 'ok', retried: result.retried, run_status: result.status },
      200,
      { 'x-request-id': requestId },
    );
  } catch (err) {
    if (err instanceof ActorError) {
      if (err.code === 'run_not_found') {
        return jsonError(404, err.code, err.message, requestId);
      }
      return jsonError(403, err.code, err.message, requestId);
    }
    throw err;
  }
}
