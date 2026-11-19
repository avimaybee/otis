import { describe, it, expect, beforeAll } from 'vitest';
import { env } from 'cloudflare:test';
import { applyMigrations } from './migrations.js';
import { createWorkspace, sha256 } from '@otis/identity';
import {
  AUTH_BOUNDS,
  type RecordsConflictDetail,
  type RecordsResponse,
  type RecordsStreamChangeEvent,
} from '@otis/contracts';
import { createRecordsStream, handleGetRecords, handleSaveRecords } from '../src/routes/records.js';
import { readRecordsPage } from '../src/records/read.js';
import { liveChatBus } from '../src/chat/liveBus.js';
import type { Env } from '../src/index.js';

/**
 * Integration tests covering multi-user collaboration, per-column optimistic
 * concurrency, inline currency parsing/formatting safety, arbitrary-column
 * sorting/pagination, and live SSE change propagation against real D1.
 */

const WS = 'ws-records-collab';
const OWNER = 'usr_collab_owner';
const PEER = 'usr_collab_peer';
const OUTSIDER = 'usr_collab_outsider';
const OWNER_TOKEN = 'tok_collab_owner';
const PEER_TOKEN = 'tok_collab_peer';
const OUTSIDER_TOKEN = 'tok_collab_outsider';
const NOW = new Date().toISOString();
const EXPIRY = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
const WENV = { DB: env.DB } as unknown as Env;

function saveReq(workspaceId: string, body: unknown, token = OWNER_TOKEN): Request {
  return new Request(`http://localhost/api/workspaces/${workspaceId}/records`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      [AUTH_BOUNDS.CSRF_HEADER]: '1',
      origin: 'http://localhost',
    },
    body: JSON.stringify(body),
  });
}

function getReq(workspaceId: string, query = '', token = OWNER_TOKEN): Request {
  return new Request(`http://localhost/api/workspaces/${workspaceId}/records${query}`, {
    method: 'GET',
    headers: { authorization: `Bearer ${token}` },
  });
}

async function postSave(workspaceId: string, body: Record<string, unknown>, token = OWNER_TOKEN) {
  const res = await handleSaveRecords(
    saveReq(workspaceId, { schema_version: 1, chunk_index: 0, chunk_count: 1, ...body }, token),
    WENV,
    workspaceId,
    `req-collab-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
  );
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function getRecords(workspaceId: string, query = '', token = OWNER_TOKEN): Promise<RecordsResponse> {
  const res = await handleGetRecords(getReq(workspaceId, query, token), WENV, workspaceId, 'req-collab-get');
  expect(res.status).toBe(200);
  return (await res.json()) as RecordsResponse;
}

function listFrom(payload: RecordsResponse, id: string) {
  const found = payload.lists.find((l) => l.id === id);
  expect(found).toBeDefined();
  return found!;
}

async function currentRevision(workspaceId: string): Promise<number> {
  const row = await env.DB.prepare(`SELECT business_revision FROM workspaces WHERE id = ?`)
    .bind(workspaceId)
    .first<{ business_revision: number }>();
  return Number(row?.business_revision ?? -1);
}

beforeAll(async () => {
  await applyMigrations(env.DB);
  await env.DB.prepare(
    `INSERT INTO users (id, firebase_uid, email, display_name, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      OWNER, 'fb_collab_owner', 'alice@collab.test', 'Alice Owner', NOW, NOW,
      PEER, 'fb_collab_peer', 'bob@collab.test', 'Bob Peer', NOW, NOW,
      OUTSIDER, 'fb_collab_out', 'out@collab.test', 'Outsider', NOW, NOW,
    )
    .run();

  await createWorkspace(env.DB, {
    workspaceId: WS,
    name: 'Collab Workspace',
    ownerUserId: OWNER,
  });
  await createWorkspace(env.DB, {
    workspaceId: 'ws-collab-other',
    name: 'Other Workspace',
    ownerUserId: OUTSIDER,
  });

  await env.DB.prepare(
    `INSERT INTO workspace_users (workspace_id, user_id, role, joined_at, created_at, updated_at)
     VALUES (?, ?, 'member', ?, ?, ?)`,
  )
    .bind(WS, PEER, NOW, NOW, NOW)
    .run();

  const [ownerHash, peerHash, outHash] = await Promise.all([
    sha256(OWNER_TOKEN),
    sha256(PEER_TOKEN),
    sha256(OUTSIDER_TOKEN),
  ]);
  await env.DB.prepare(
    `INSERT INTO sessions (id, token_hash, user_id, created_at, expires_at, last_seen_at)
     VALUES ('ses-collab-1', ?, ?, ?, ?, ?), ('ses-collab-2', ?, ?, ?, ?, ?), ('ses-collab-3', ?, ?, ?, ?, ?)`,
  )
    .bind(
      ownerHash, OWNER, NOW, EXPIRY, NOW,
      peerHash, PEER, NOW, EXPIRY, NOW,
      outHash, OUTSIDER, NOW, EXPIRY, NOW,
    )
    .run();
});

describe('Records collaboration, formatting safety & currency parsing (D1)', () => {
  it('formats legacy entity_state JSON, JPY 0-decimal currencies, dates, and booleans without raw JSON leaks', async () => {
    const setup = await postSave(WS, {
      list_id: 'leads',
      save_id: 'save_fmt_setup',
      action_id: 'act_collab_fmt_setup',
      operations: [
        { op: 'field.create', op_id: 'op_f_dt', field_id: 'contract_date', list_id: 'leads', label: 'Contract Date', type: 'date' },
        { op: 'field.create', op_id: 'op_f_flag', field_id: 'vip_flag', list_id: 'leads', label: 'VIP', type: 'boolean' },
        { op: 'row.create', op_id: 'op_r_eur', row_ref: { kind: 'entity', id: 'tmp-eur' }, list_id: 'leads', initial_values: { name: 'Euro Co', vip_flag: true } },
        { op: 'row.create', op_id: 'op_r_jpy', row_ref: { kind: 'entity', id: 'tmp-jpy' }, list_id: 'leads', initial_values: { name: 'Tokyo Co' } },
      ],
    });
    expect(setup.status, JSON.stringify(setup.json)).toBe(200);
    const idMap = setup.json['id_mappings'] as Record<string, string>;
    const eurId = idMap['tmp-eur']!;
    const jpyId = idMap['tmp-jpy']!;

    const evEur = await env.DB.prepare(`SELECT id FROM events WHERE workspace_id = ? AND entity_id = ? LIMIT 1`)
      .bind(WS, eurId)
      .first<{ id: string }>();
    const evJpy = await env.DB.prepare(`SELECT id FROM events WHERE workspace_id = ? AND entity_id = ? LIMIT 1`)
      .bind(WS, jpyId)
      .first<{ id: string }>();

    // Seed legacy entity_state payloads including deal_value, quote, and date JSON
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO entity_state (id, workspace_id, entity_id, field_name, state, value_text, value_json, provenance, revision, source_event_id, updated_at)
         VALUES (?, ?, ?, 'deal_value', 'clear', NULL, ?, 'stated', 1, ?, ?),
                (?, ?, ?, 'contract_date', 'clear', NULL, ?, 'stated', 1, ?, ?),
                (?, ?, ?, 'quote', 'clear', NULL, ?, 'stated', 1, ?, ?)`,
      ).bind(
        `es_${eurId}_dv`, WS, eurId, JSON.stringify({ currency: 'EUR', amount: 245000, role: 'offered' }), evEur!.id, NOW,
        `es_${eurId}_cd`, WS, eurId, JSON.stringify({ local_date: '2026-07-20' }), evEur!.id, NOW,
        `es_${jpyId}_q`, WS, jpyId, JSON.stringify({ currency: 'JPY', amount: 50000, role: 'expected' }), evJpy!.id, NOW,
      ),
    ]);

    // Also create a custom list with currency + date + boolean columns
    const customSave = await postSave(WS, {
      list_id: 'invoices',
      save_id: 'save_fmt_custom',
      action_id: 'act_collab_fmt_custom',
      operations: [
        { op: 'list.create', op_id: 'op_inv_l', list_id: 'invoices', name: 'Invoices', source_kind: 'custom' },
        { op: 'field.create', op_id: 'op_inv_amt', field_id: 'amount', list_id: 'invoices', label: 'Amount', type: 'currency' },
        { op: 'field.create', op_id: 'op_inv_day', field_id: 'issued_on', list_id: 'invoices', label: 'Issued On', type: 'date' },
        { op: 'field.create', op_id: 'op_inv_paid', field_id: 'paid', list_id: 'invoices', label: 'Paid', type: 'boolean' },
        {
          op: 'row.create',
          op_id: 'op_inv_r',
          row_ref: { kind: 'custom', id: 'row_inv_1' },
          list_id: 'invoices',
          initial_values: { amount: '12500 JPY', issued_on: { local_date: '2026-08-14' }, paid: false },
        },
      ],
    });
    expect(customSave.status).toBe(200);

    const payload = await getRecords(WS);
    const leads = listFrom(payload, 'leads');
    const euroRow = leads.rows.find((r) => r.id === eurId)!;
    const jpyRow = leads.rows.find((r) => r.id === jpyId)!;

    expect(euroRow.cells['value']).toBe('2450 EUR (offered)');
    expect(euroRow.cells['value']).not.toContain('{');
    expect(euroRow.cells['contract_date']).toBe('2026-07-20');
    expect(euroRow.cells['contract_date']).not.toContain('{');
    expect(euroRow.cells['vip_flag']).toBe('Yes');
    expect(euroRow.record_cells?.['value']?.value).toEqual({ currency: 'EUR', amount: 245000, role: 'offered' });
    expect(euroRow.record_cells?.['vip_flag']?.value).toBe(true);

    expect(jpyRow.cells['value']).toBe('50000 JPY (expected)');
    expect(jpyRow.cells['value']).not.toContain('{');

    const invoices = listFrom(payload, 'invoices');
    const invRow = invoices.rows.find((r) => r.id === 'row_inv_1')!;
    expect(invRow.cells['amount']).toBe('12500 JPY (offered)');
    expect(invRow.cells['amount']).not.toContain('{');
    expect(invRow.cells['issued_on']).toBe('2026-08-14');
    expect(invRow.cells['paid']).toBe('No');
    expect(invRow.record_cells?.['amount']?.value).toEqual({ amount: 12500, currency: 'JPY', role: 'offered' });
  });

  it('parses inline currency shorthand cleanly and rejects invalid inputs without mutating revision', async () => {
    const created = await postSave(WS, {
      list_id: 'leads',
      save_id: 'save_cur_create',
      action_id: 'act_collab_cur_create',
      operations: [
        { op: 'row.create', op_id: 'op_cur_r', row_ref: { kind: 'entity', id: 'tmp-cur' }, list_id: 'leads', initial_values: { name: 'Currency Corp' } },
      ],
    });
    expect(created.status).toBe(200);
    const entityId = (created.json['id_mappings'] as Record<string, string>)['tmp-cur']!;

    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['3500', { amount: 350000, currency: 'USD', role: 'offered' }, '3500 USD (offered)'],
      ['1500 EUR', { amount: 150000, currency: 'EUR', role: 'offered' }, '1500 EUR (offered)'],
      ['€3,500', { amount: 350000, currency: 'EUR', role: 'offered' }, '3500 EUR (offered)'],
      ['$3,500.50', { amount: 350050, currency: 'USD', role: 'offered' }, '3500.5 USD (offered)'],
      ['2200 GBP (expected)', { amount: 220000, currency: 'GBP', role: 'expected' }, '2200 GBP (expected)'],
      // Bare numeric edit on an existing GBP quote preserves GBP instead of returning to USD, with default offered role.
      ['4200', { amount: 420000, currency: 'GBP', role: 'offered' }, '4200 GBP (offered)'],
      ['12500 JPY', { amount: 12500, currency: 'JPY', role: 'offered' }, '12500 JPY (offered)'],
    ];

    for (let i = 0; i < cases.length; i++) {
      const [raw, expectedVal, expectedDisplay] = cases[i]!;
      const saved = await postSave(WS, {
        list_id: 'leads',
        save_id: `save_cur_ok_${i}`,
        action_id: `act_collab_cur_ok_${i}`,
        operations: [{ op: 'cell.set', op_id: `op_cur_${i}`, row_ref: { kind: 'entity', id: entityId }, column_id: 'value', value: raw }],
      });
      expect(saved.status).toBe(200);
      const affected = (saved.json['affected_values'] as Array<{ value: unknown; display?: string }>)[0]!;
      expect(affected.value).toEqual(expectedVal);
      expect(affected.display).toBe(expectedDisplay);
    }

    const beforeRev = await currentRevision(WS);
    for (const bad of ['abc', 'should-not-paste', '-250', '500 ZZZ']) {
      const res = await postSave(WS, {
        list_id: 'leads',
        save_id: `save_cur_bad_${bad}`,
        action_id: `act_collab_cur_bad_${bad}`,
        operations: [{ op: 'cell.set', op_id: 'op_cur_bad', row_ref: { kind: 'entity', id: entityId }, column_id: 'value', value: bad }],
      });
      expect(res.status).toBe(400);
    }
    expect(await currentRevision(WS)).toBe(beforeRev);
  });

  it('allows concurrent two-user edits on different columns without false 409, while catching true same-column conflicts with details', async () => {
    const setup = await postSave(WS, {
      list_id: 'leads',
      save_id: 'save_conc_setup',
      action_id: 'act_collab_conc_setup',
      operations: [
        { op: 'field.create', op_id: 'op_c_fld', field_id: 'region', list_id: 'leads', label: 'Region', type: 'text' },
        {
          op: 'row.create',
          op_id: 'op_c_lead',
          row_ref: { kind: 'entity', id: 'tmp-conc-lead' },
          list_id: 'leads',
          initial_values: { name: 'Collab Target', status: 'new', value: '1000 EUR', company: 'Orig Co', region: 'EMEA', phone: '+40700000001' },
        },
        {
          op: 'row.create',
          op_id: 'op_c_task',
          row_ref: { kind: 'task', id: 'tmp-conc-task' },
          list_id: 'tasks',
          initial_values: { title: 'Follow up target' },
        },
      ],
    }, OWNER_TOKEN);
    expect(setup.status, JSON.stringify(setup.json)).toBe(200);
    const idMap = setup.json['id_mappings'] as Record<string, string>;
    const entityId = idMap['tmp-conc-lead']!;
    const taskId = idMap['tmp-conc-task']!;

    // Both Owner and Peer inspect the same snapshot.
    const snapOwner = await getRecords(WS, '', OWNER_TOKEN);
    const snapPeer = await getRecords(WS, '', PEER_TOKEN);
    const ownerLead = listFrom(snapOwner, 'leads').rows.find((r) => r.id === entityId)!;
    const peerLead = listFrom(snapPeer, 'leads').rows.find((r) => r.id === entityId)!;
    const ownerTask = listFrom(snapOwner, 'tasks').rows.find((r) => r.id === taskId)!;
    const peerTask = listFrom(snapPeer, 'tasks').rows.find((r) => r.id === taskId)!;

    // Owner saves status, assignee, company, and custom region on lead, plus status on task.
    const ownerSave = await postSave(WS, {
      list_id: 'leads',
      save_id: 'save_conc_owner_lead',
      action_id: 'act_collab_conc_owner_lead',
      operations: [
        { op: 'cell.set', op_id: 'op_ol_1', row_ref: { kind: 'entity', id: entityId }, column_id: 'status', value: 'warm', base_token: ownerLead.record_cells!['status']!.version },
        { op: 'cell.set', op_id: 'op_ol_2', row_ref: { kind: 'entity', id: entityId }, column_id: 'assignee', value: PEER, base_token: ownerLead.record_cells!['assignee']!.version },
        { op: 'cell.set', op_id: 'op_ol_3', row_ref: { kind: 'entity', id: entityId }, column_id: 'company', value: 'Owner Updated Co', base_token: ownerLead.record_cells!['company']!.version },
        { op: 'cell.set', op_id: 'op_ol_4', row_ref: { kind: 'entity', id: entityId }, column_id: 'region', value: 'DACH', base_token: ownerLead.record_cells!['region']!.version },
      ],
    }, OWNER_TOKEN);
    expect(ownerSave.status).toBe(200);
    const ownerAffectedAssignee = (ownerSave.json['affected_values'] as Array<{ column_id: string; display?: string }>)
      .find((v) => v.column_id === 'assignee');
    expect(ownerAffectedAssignee?.display).toBe('Bob Peer');

    const ownerTaskSave = await postSave(WS, {
      list_id: 'tasks',
      save_id: 'save_conc_owner_task',
      action_id: 'act_collab_conc_owner_task',
      operations: [
        { op: 'cell.set', op_id: 'op_ot_1', row_ref: { kind: 'task', id: taskId }, column_id: 'status', value: 'done', base_token: ownerTask.record_cells!['status']!.version },
      ],
    }, OWNER_TOKEN);
    expect(ownerTaskSave.status).toBe(200);

    // Peer saves DIFFERENT columns using stale pre-Owner tokens -> MUST succeed with 200 (zero false 409).
    const peerLeadSave = await postSave(WS, {
      list_id: 'leads',
      save_id: 'save_conc_peer_lead',
      action_id: 'act_collab_conc_peer_lead',
      operations: [
        { op: 'cell.set', op_id: 'op_pl_1', row_ref: { kind: 'entity', id: entityId }, column_id: 'name', value: 'Collab Target Renamed', base_token: peerLead.record_cells!['name']!.version },
        { op: 'cell.set', op_id: 'op_pl_2', row_ref: { kind: 'entity', id: entityId }, column_id: 'value', value: '2750 EUR', base_token: peerLead.record_cells!['value']!.version },
        { op: 'cell.set', op_id: 'op_pl_3', row_ref: { kind: 'entity', id: entityId }, column_id: 'phone', value: '+40700111222', base_token: peerLead.record_cells!['phone']!.version },
      ],
    }, PEER_TOKEN);
    expect(peerLeadSave.status).toBe(200);

    const peerTaskSave = await postSave(WS, {
      list_id: 'tasks',
      save_id: 'save_conc_peer_task',
      action_id: 'act_collab_conc_peer_task',
      operations: [
        { op: 'cell.set', op_id: 'op_pt_1', row_ref: { kind: 'task', id: taskId }, column_id: 'title', value: 'Follow up target (checked)', base_token: peerTask.record_cells!['title']!.version },
      ],
    }, PEER_TOKEN);
    expect(peerTaskSave.status).toBe(200);

    // Verify all edits merged cleanly.
    const merged = await getRecords(WS, '', PEER_TOKEN);
    const mergedLead = listFrom(merged, 'leads').rows.find((r) => r.id === entityId)!;
    expect(mergedLead.cells).toMatchObject({
      name: 'Collab Target Renamed',
      status: 'warm',
      assignee: 'Bob Peer',
      company: 'Owner Updated Co',
      region: 'DACH',
      value: '2750 EUR (offered)',
      phone: '+40700111222',
    });

    // Peer tries stale edit on SAME column (status, assignee) -> MUST return 409 with current_value, current_display, current_token.
    const statusConflict = await postSave(WS, {
      list_id: 'leads',
      save_id: 'save_conc_conflict_status',
      action_id: 'act_collab_conc_c1',
      operations: [{
        op: 'cell.set',
        op_id: 'op_conflict_status',
        row_ref: { kind: 'entity', id: entityId },
        column_id: 'status',
        value: 'hot',
        base_token: peerLead.record_cells!['status']!.version,
      }],
    }, PEER_TOKEN);
    expect(statusConflict.status).toBe(409);
    const conflict1 = ((statusConflict.json['error'] as Record<string, unknown>)['details'] as { conflict: RecordsConflictDetail }).conflict;
    expect(conflict1).toMatchObject({
      op_id: 'op_conflict_status',
      target_ref: { kind: 'entity', id: entityId },
      column_id: 'status',
      base_token: peerLead.record_cells!['status']!.version,
      current_value: 'warm',
      current_display: 'warm',
    });
    expect(typeof conflict1.current_token).toBe('string');
    expect(typeof conflict1.updated_at).toBe('string');

    // Assignee conflict returns member display name ('Bob Peer'), never raw usr_ ID.
    const assigneeConflict = await postSave(WS, {
      list_id: 'leads',
      save_id: 'save_conc_conflict_assignee',
      action_id: 'act_collab_conc_c2',
      operations: [{
        op: 'cell.set',
        op_id: 'op_conflict_assignee',
        row_ref: { kind: 'entity', id: entityId },
        column_id: 'assignee',
        value: OWNER,
        base_token: peerLead.record_cells!['assignee']!.version,
      }],
    }, PEER_TOKEN);
    expect(assigneeConflict.status).toBe(409);
    const conflict2 = ((assigneeConflict.json['error'] as Record<string, unknown>)['details'] as { conflict: RecordsConflictDetail }).conflict;
    expect(conflict2.current_value).toBe(PEER);
    expect(conflict2.current_display).toBe('Bob Peer');
    expect(conflict2.current_token).toBeTruthy();

    // Retry with current_token ("Keep mine") succeeds cleanly.
    const retryStatus = await postSave(WS, {
      list_id: 'leads',
      save_id: 'save_conc_retry',
      action_id: 'act_collab_conc_retry',
      operations: [{
        op: 'cell.set',
        op_id: 'op_retry_status',
        row_ref: { kind: 'entity', id: entityId },
        column_id: 'status',
        value: 'hot',
        base_token: conflict1.current_token,
      }],
    }, PEER_TOKEN);
    expect(retryStatus.status).toBe(200);
  });

  it('delivers canonical RecordsStreamChangeEvent via SSE to connected teammate and enforces membership', async () => {
    // Non-member receives 404 (workspace existence is never leaked).
    const denied = await handleGetRecords(
      getReq(WS, '?stream=sse', OUTSIDER_TOKEN),
      WENV,
      WS,
      'req-sse-denied',
    );
    expect(denied.status).toBe(404);

    const created = await postSave(WS, {
      list_id: 'leads',
      save_id: 'save_sse_seed',
      action_id: 'act_collab_sse_seed',
      operations: [{
        op: 'row.create',
        op_id: 'op_sse_seed',
        row_ref: { kind: 'entity', id: 'tmp-sse-row' },
        list_id: 'leads',
        initial_values: { name: 'SSE Subscriber Target', status: 'new' },
      }],
    }, OWNER_TOKEN);
    expect(created.status).toBe(200);
    const entityId = (created.json['id_mappings'] as Record<string, string>)['tmp-sse-row']!;

    // Peer opens live SSE stream.
    const sseRes = await handleGetRecords(
      getReq(WS, '?stream=sse', PEER_TOKEN),
      WENV,
      WS,
      'req-sse-peer',
    );
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    const readEventsUntil = async (predicate: (acc: string) => boolean): Promise<string> => {
      for (let i = 0; i < 16; i++) {
        if (predicate(buffer)) return buffer;
        const part = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error(`Timed out reading SSE buffer: ${buffer}`)), 2500),
          ),
        ]);
        if (part.done) break;
        buffer += decoder.decode(part.value, { stream: true });
        if (predicate(buffer)) return buffer;
      }
      throw new Error(`Predicate not satisfied in SSE stream: ${buffer}`);
    };

    try {
      await readEventsUntil((acc) => acc.includes('event: ready'));

      // Owner mutates both name and assignee; Peer receives structured change frame.
      const ownerUpdate = await postSave(WS, {
        list_id: 'leads',
        save_id: 'save_sse_broadcast_1',
        action_id: 'act_collab_sse_b1',
        operations: [
          { op: 'cell.set', op_id: 'op_sb_1', row_ref: { kind: 'entity', id: entityId }, column_id: 'name', value: 'SSE Broadcasted Lead' },
          { op: 'cell.set', op_id: 'op_sb_2', row_ref: { kind: 'entity', id: entityId }, column_id: 'assignee', value: OWNER },
        ],
      }, OWNER_TOKEN);
      expect(ownerUpdate.status).toBe(200);

      const batchAcc = await readEventsUntil((acc) => acc.includes('save_sse_broadcast_1'));
      const batchMatch = /event: records_changed\ndata: ([^\n]+)\n/.exec(batchAcc);
      expect(batchMatch).toBeTruthy();
      const batchEvent = JSON.parse(batchMatch![1]!) as RecordsStreamChangeEvent;
      expect(batchEvent.workspace_id).toBe(WS);
      expect(batchEvent.source).toBe('records_batch');
      expect(batchEvent.actor_user_id).toBe(OWNER);
      expect(batchEvent.target_list_ids).toEqual(['leads']);
      expect(batchEvent.save_id).toBe('save_sse_broadcast_1');
      expect(batchEvent.requires_refresh).toBe(false);
      expect(batchEvent.occurred_at).toBeTruthy();
      expect(batchEvent.affected_values).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ column_id: 'name', value: 'SSE Broadcasted Lead', display: 'SSE Broadcasted Lead' }),
          expect.objectContaining({ column_id: 'assignee', value: OWNER, display: 'Alice Owner' }),
        ]),
      );

      // Non-mutating agent query tool does NOT emit spurious records_changed.
      const lenBeforeQuery = buffer.length;
      liveChatBus.broadcast(WS, 'chat_collab_1', {
        name: 'activity',
        id: 1,
        data: {
          type: 'step_finished',
          created_at: new Date().toISOString(),
          payload: { tool_name: 'query', status: 'succeeded' },
        },
      });
      await new Promise((r) => setTimeout(r, 25));
      expect(buffer.slice(lenBeforeQuery)).not.toContain('records_changed');

      // Mutating agent tool emits source:'agent', requires_refresh:true without actor_user_id.
      liveChatBus.broadcast(WS, 'chat_collab_1', {
        name: 'activity',
        id: 2,
        data: {
          type: 'step_finished',
          created_at: new Date().toISOString(),
          payload: { tool_name: 'edit_records', status: 'succeeded' },
        },
      });
      const agentAcc = await readEventsUntil((acc) => acc.includes('"source":"agent"'));
      expect(agentAcc).toContain('"requires_refresh":true');
    } finally {
      await reader.cancel();
    }

    // Revoking peer membership closes stream with membership_revoked.
    let fakeNow = Date.now();
    const revStream = createRecordsStream(env.DB, {
      workspaceId: WS,
      sessionToken: PEER_TOKEN,
      userId: PEER,
      heartbeatMs: 25,
      maxStreamMs: 120_000,
      now: () => fakeNow,
    });
    const revReader = revStream.body!.getReader();
    try {
      let acc = '';
      for (let i = 0; i < 6; i++) {
        const chunk = await revReader.read();
        if (chunk.done) break;
        acc += decoder.decode(chunk.value, { stream: true });
        if (acc.includes('event: ready')) break;
      }
      expect(acc).toContain('event: ready');
      await env.DB.prepare(`DELETE FROM workspace_users WHERE workspace_id = ? AND user_id = ?`).bind(WS, PEER).run();
      fakeNow += 60_000;
      for (let i = 0; i < 8; i++) {
        const chunk = await Promise.race([
          revReader.read(),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for membership_revoked')), 1500)),
        ]);
        if (chunk.done) break;
        acc += decoder.decode(chunk.value, { stream: true });
        if (acc.includes('event: membership_revoked')) break;
      }
      expect(acc).toContain('event: membership_revoked');
    } finally {
      await revReader.cancel();
      await env.DB.prepare(
        `INSERT OR IGNORE INTO workspace_users (workspace_id, user_id, role, joined_at, created_at, updated_at)
         VALUES (?, ?, 'member', ?, ?, ?)`,
      ).bind(WS, PEER, NOW, NOW, NOW).run();
    }
  });

  it('sorts across numeric, quote, and text columns with keyset cursor paging without missing or duplicate rows', async () => {
    const setup = await postSave(WS, {
      list_id: 'leads',
      save_id: 'save_page_sort_setup',
      action_id: 'act_collab_page_sort',
      operations: [
        { op: 'row.create', op_id: 'op_ps_1', row_ref: { kind: 'entity', id: 'tmp-ps-1' }, list_id: 'leads', initial_values: { name: 'Nordic Studio', company: 'PageSortGrp', value: '900 EUR' } },
        { op: 'row.create', op_id: 'op_ps_2', row_ref: { kind: 'entity', id: 'tmp-ps-2' }, list_id: 'leads', initial_values: { name: 'Apex Dental', company: 'PageSortGrp', value: '4500 EUR' } },
        { op: 'row.create', op_id: 'op_ps_3', row_ref: { kind: 'entity', id: 'tmp-ps-3' }, list_id: 'leads', initial_values: { name: 'Solstice Roofing', company: 'PageSortGrp', value: '150 EUR' } },
        { op: 'row.create', op_id: 'op_ps_4', row_ref: { kind: 'entity', id: 'tmp-ps-4' }, list_id: 'leads', initial_values: { name: 'Harbor Logistics', company: 'PageSortGrp' } },
      ],
    });
    expect(setup.status, JSON.stringify(setup.json)).toBe(200);

    // Numeric descending quote sort keeps empty value last across keyset pages.
    const page1 = await readRecordsPage(env.DB, WS, {
      list: 'leads',
      search: 'PageSortGrp',
      sortParam: 'value:desc',
      limit: 2,
    });
    const leads1 = listFrom(page1, 'leads');
    expect(leads1.rows.map((r) => r.cells['name'])).toEqual(['Apex Dental', 'Nordic Studio']);
    expect(leads1.next_cursor).toBeTruthy();

    const page2 = await readRecordsPage(env.DB, WS, {
      list: 'leads',
      search: 'PageSortGrp',
      sortParam: 'value:desc',
      limit: 2,
      cursor: leads1.next_cursor!,
    });
    const leads2 = listFrom(page2, 'leads');
    expect(leads2.rows.map((r) => r.cells['name'])).toEqual(['Solstice Roofing', 'Harbor Logistics']);
    expect(leads2.next_cursor).toBeNull();

    // Ambiguous status ('closed') returns honest 422 needs_clarification without leaking guard rows.
    const entityId = (setup.json['id_mappings'] as Record<string, string>)['tmp-ps-1']!;
    const ambiguous = await postSave(WS, {
      list_id: 'leads',
      save_id: 'save_ambig_status',
      action_id: 'act_collab_ambig_status',
      operations: [
        { op: 'cell.set', op_id: 'op_ambig_1', row_ref: { kind: 'entity', id: entityId }, column_id: 'status', value: 'closed' },
      ],
    });
    expect(ambiguous.status).toBe(422);
    expect((ambiguous.json['error'] as Record<string, unknown>)['code']).toBe('needs_clarification');
  });
});
