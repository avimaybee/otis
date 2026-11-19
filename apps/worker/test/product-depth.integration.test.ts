import { beforeAll, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { applyMigrations } from './migrations.js';
import { AUTH_BOUNDS } from '@otis/contracts';
import { sha256 } from '@otis/identity';
import {
  DEFAULT_COMMAND_HANDLERS,
  executeLedgerCommand,
  type LedgerCommandContext,
} from '@otis/ledger';
import { normalizeTelegramUpdate } from '@otis/channels';
import {
  acceptWebMessage,
  createChat,
  generateChatTitle,
  listChats,
} from '../src/inbox/repository.js';
import { handleGetRun } from '../src/routes/runs.js';
import { handleExecuteCommand } from '../src/routes/commands.js';
import { handleGetDuplicates } from '../src/routes/duplicates.js';
import {
  handleListWorkspaceMemory,
  handleMarkDraftSent,
  handleTaskQuickAction,
  handleWorkspaceMemoryAction,
} from '../src/routes/workspaceActions.js';
import { liveChatBus } from '../src/chat/liveBus.js';

describe('Product Depth Vision (Horizons 1-3) Worker integration (workerd D1)', () => {
  const ws = 'ws-depth-vision';
  const user = 'usr_depth_avi';
  const token = 'tok_depth_avi';
  const cookie = `${AUTH_BOUNDS.COOKIE_NAME}=${token}`;
  const csrfHeaders = {
    Cookie: cookie,
    Origin: 'http://localhost',
    [AUTH_BOUNDS.CSRF_HEADER]: '1',
    'Content-Type': 'application/json',
  };
  const now = new Date().toISOString();
  let chatId = '';
  let sourceMessageInId = '';

  async function runLedger(command: string, args: unknown) {
    const rev = await env.DB.prepare('SELECT business_revision FROM workspaces WHERE id = ?')
      .bind(ws)
      .first<{ business_revision: number }>();
    const ctx: LedgerCommandContext = {
      workspace_id: ws,
      actor: { kind: 'member', user_id: user },
      membership_revision: 1,
      source_message_id: sourceMessageInId,
      request_id: `req_${crypto.randomUUID()}`,
      action_id: `act_${crypto.randomUUID()}`,
      expected_business_revision: Number(rev?.business_revision ?? 0),
    };
    return executeLedgerCommand(env.DB, ctx, command, args, DEFAULT_COMMAND_HANDLERS[command]!);
  }

  beforeAll(async () => {
    await applyMigrations(env.DB);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO users (id, firebase_uid, email, display_name, created_at, updated_at)
         VALUES (?, 'fb_depth', 'depth@test.local', 'Avi Depth', ?, ?)`,
      ).bind(user, now, now),
      env.DB.prepare(
        `INSERT INTO workspaces (id, name, owner_user_id, business_revision, membership_revision, created_at, updated_at)
         VALUES (?, 'Depth WS', ?, 0, 1, ?, ?)`,
      ).bind(ws, user, now, now),
      env.DB.prepare(
        `INSERT INTO workspace_users (workspace_id, user_id, role, joined_at, created_at, updated_at)
         VALUES (?, ?, 'owner', ?, ?, ?)`,
      ).bind(ws, user, now, now, now),
      env.DB.prepare(
        `INSERT INTO sessions (id, token_hash, user_id, created_at, expires_at, revoked_at, last_seen_at)
         VALUES ('sess_depth', ?, ?, ?, ?, NULL, ?)`,
      ).bind(await sha256(token), user, now, new Date(Date.now() + 3600_000).toISOString(), now),
      env.DB.prepare(
        `INSERT INTO member_settings (workspace_id, user_id, brief_enabled, brief_timezone, interpretation_timezone, created_at, updated_at)
         VALUES (?, ?, 0, 'Europe/Bucharest', 'Europe/Bucharest', ?, ?)`,
      ).bind(ws, user, now, now),
    ]);

    chatId = (await createChat(env.DB, { workspaceId: ws, authorUserId: user, title: 'Depth chat' })).id;
    await acceptWebMessage(env.DB, {
      workspaceId: ws,
      chatId,
      userId: user,
      clientMessageId: 'cm-depth-seed',
      text: 'Initial context seed',
    });
    const mi = await env.DB.prepare(
      `SELECT id FROM messages_in WHERE workspace_id = ? AND external_id = 'cm-depth-seed'`,
    )
      .bind(ws)
      .first<{ id: string }>();
    sourceMessageInId = mi!.id;
  });

  it('hydrates drafts and entity references on GET /runs and confirms send via POST /drafts/:id/mark-sent', async () => {
    const created = await runLedger('create_entity', {
      name: 'Thirteen Auras',
      kind: 'lead',
      initial_status: 'warm',
    });
    expect(created.status).toBe('applied');
    const entityId = (created.data as { entity_id: string }).entity_id;

    const draftCmd = await runLedger('record_draft', {
      entity_id: entityId,
      channel: 'whatsapp',
      recipient_address: '+40722111222',
      content_text: 'Salut! Mai aveți nevoie de oferta pentru vineri?',
      language: 'ro',
    });
    expect(draftCmd.status).toBe('applied');
    const draftId = (draftCmd.data as { draft_id: string }).draft_id;

    // Seed a run whose logical steps touched that entity and recorded that draft
    const accepted = await acceptWebMessage(env.DB, {
      workspaceId: ws,
      chatId,
      userId: user,
      clientMessageId: 'cm-depth-draft-run',
      text: 'Draft a WhatsApp follow-up for Thirteen Auras',
    });
    await env.DB.prepare(
      `INSERT INTO run_steps (id, run_id, workspace_id, step_index, tool_name, arguments_hash, arguments_json, status, result_json, action_id, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'record_draft', 'h1', ?, 'succeeded', ?, ?, ?, ?)`,
    )
      .bind(
        `step_${crypto.randomUUID()}`,
        accepted.run_id,
        ws,
        JSON.stringify({ entity_id: entityId }),
        JSON.stringify({ status: 'applied', data: { draft_id: draftId, entity_id: entityId } }),
        draftCmd.action_id,
        now,
        now,
      )
      .run();

    const runRes = await handleGetRun(
      new Request(`http://localhost/api/workspaces/${ws}/runs/${accepted.run_id}`, {
        headers: { Cookie: cookie },
      }),
      { ...env, DB: env.DB } as never,
      ws,
      accepted.run_id,
      'req_depth_run1',
    );
    expect(runRes.status).toBe(200);
    const runJson = (await runRes.json()) as {
      drafts?: Array<{ draft_id: string; status: string; entity_name: string | null; content_text: string }>;
      references?: Array<{ kind: string; id: string; label: string }>;
    };
    expect(runJson.drafts?.length).toBe(1);
    expect(runJson.drafts![0]!.draft_id).toBe(draftId);
    expect(runJson.drafts![0]!.status).toBe('draft');
    expect(runJson.drafts![0]!.entity_name).toBe('Thirteen Auras');
    expect(runJson.references?.some((r) => r.kind === 'entity' && r.id === entityId && r.label === 'Thirteen Auras')).toBe(true);

    // Explicit member confirmation flips status durably via ledger
    const markRes = await handleMarkDraftSent(
      new Request(`http://localhost/api/workspaces/${ws}/drafts/${draftId}/mark-sent`, {
        method: 'POST',
        headers: csrfHeaders,
        body: JSON.stringify({ operation_id: 'op_mark_sent_1' }),
      }),
      { ...env, DB: env.DB } as never,
      ws,
      draftId,
      'req_depth_mark',
    );
    expect(markRes.status).toBe(200);
    const markJson = (await markRes.json()) as { status: string; action_id?: string };
    expect(markJson.status).toBe('applied');
    expect(markJson.action_id).toBeTruthy();

    const runResAfter = await handleGetRun(
      new Request(`http://localhost/api/workspaces/${ws}/runs/${accepted.run_id}`, {
        headers: { Cookie: cookie },
      }),
      { ...env, DB: env.DB } as never,
      ws,
      accepted.run_id,
      'req_depth_run2',
    );
    const runAfterJson = (await runResAfter.json()) as {
      drafts?: Array<{ draft_id: string; status: string }>;
    };
    expect(runAfterJson.drafts?.[0]?.status).toBe('member_confirmed_sent');
  });

  it('returns structured brief_items for /today and executes task quick-actions (snooze + done)', async () => {
    const taskCmd = await runLedger('create_task', {
      title: 'Send revised quote to Cluj Studio',
      assignee_user_id: user,
      due: { kind: 'date', local_date: '2026-01-10', timezone: 'UTC' },
    });
    expect(taskCmd.status).toBe('applied');
    const taskId = (taskCmd.data as { task_id: string }).task_id;

    const todayRes = await handleExecuteCommand(
      new Request(`http://localhost/api/workspaces/${ws}/chats/${chatId}/commands`, {
        method: 'POST',
        headers: csrfHeaders,
        body: JSON.stringify({
          client_message_id: 'cmd-today-brief',
          text: '/today',
          presentation: 'control',
        }),
      }),
      { ...env, DB: env.DB } as never,
      ws,
      chatId,
      'req_depth_today',
    );
    expect(todayRes.status).toBe(200);
    const todayJson = (await todayRes.json()) as {
      reply?: string;
      brief_items?: Array<{ task_id: string | null; title: string; reason: string }>;
    };
    expect(Array.isArray(todayJson.brief_items)).toBe(true);
    expect(todayJson.brief_items?.some((item) => item.task_id === taskId && item.title.includes('Send revised quote'))).toBe(true);

    // Snooze via interactive endpoint
    const snoozeUntil = new Date(Date.now() + 86_400_000).toISOString();
    const snoozeRes = await handleTaskQuickAction(
      new Request(`http://localhost/api/workspaces/${ws}/tasks/${taskId}/quick-action`, {
        method: 'POST',
        headers: csrfHeaders,
        body: JSON.stringify({ action: 'snooze', snooze_until: snoozeUntil, operation_id: 'op_snz_1' }),
      }),
      { ...env, DB: env.DB } as never,
      ws,
      taskId,
      'req_depth_snooze',
    );
    expect(snoozeRes.status).toBe(200);

    // Complete via interactive endpoint
    const doneRes = await handleTaskQuickAction(
      new Request(`http://localhost/api/workspaces/${ws}/tasks/${taskId}/quick-action`, {
        method: 'POST',
        headers: csrfHeaders,
        body: JSON.stringify({ action: 'done', operation_id: 'op_done_1' }),
      }),
      { ...env, DB: env.DB } as never,
      ws,
      taskId,
      'req_depth_done',
    );
    expect(doneRes.status).toBe(200);
    const row = await env.DB.prepare('SELECT status FROM tasks WHERE workspace_id = ? AND id = ?')
      .bind(ws, taskId)
      .first<{ status: string }>();
    expect(row?.status).toBe('done');
  });

  it('lists, adds, supersedes, and forgets workspace memory through /memory endpoints', async () => {
    const addRes = await handleWorkspaceMemoryAction(
      new Request(`http://localhost/api/workspaces/${ws}/memory/actions`, {
        method: 'POST',
        headers: csrfHeaders,
        body: JSON.stringify({
          command: 'remember_context',
          operation_id: 'op_mem_add_1',
          args: {
            scope: 'workspace',
            category: 'workflow_context',
            content: 'Always quote in EUR unless client asks for RON.',
          },
        }),
      }),
      { ...env, DB: env.DB } as never,
      ws,
      'req_mem_add',
    );
    expect(addRes.status).toBe(200);
    const addJson = (await addRes.json()) as { data?: { memory_id?: string } };
    const memId = addJson.data?.memory_id;
    expect(memId).toBeTruthy();

    const listRes = await handleListWorkspaceMemory(
      new Request(`http://localhost/api/workspaces/${ws}/memory?scope=workspace`, {
        headers: { Cookie: cookie },
      }),
      { ...env, DB: env.DB } as never,
      ws,
      'req_mem_list',
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      items: Array<{ id: string; content: string; author_name: string | null }>;
    };
    const found = listJson.items.find((i) => i.id === memId);
    expect(found?.content).toContain('Always quote in EUR');
    expect(found?.author_name).toBe('Avi Depth');

    // Forget the entry via authoritative ledger command
    const forgetRes = await handleWorkspaceMemoryAction(
      new Request(`http://localhost/api/workspaces/${ws}/memory/actions`, {
        method: 'POST',
        headers: csrfHeaders,
        body: JSON.stringify({
          command: 'forget_memory',
          operation_id: 'op_mem_forget_1',
          args: { memory_id: memId, reason: 'No longer applies' },
        }),
      }),
      { ...env, DB: env.DB } as never,
      ws,
      'req_mem_forget',
    );
    expect(forgetRes.status).toBe(200);

    const afterList = await handleListWorkspaceMemory(
      new Request(`http://localhost/api/workspaces/${ws}/memory?scope=workspace`, {
        headers: { Cookie: cookie },
      }),
      { ...env, DB: env.DB } as never,
      ws,
      'req_mem_list2',
    );
    const afterJson = (await afterList.json()) as { items: Array<{ id: string }> };
    expect(afterJson.items.some((i) => i.id === memId)).toBe(false);
  });

  it('ranks deterministic shared phone duplicates #1 past 100 entities and filters by ?entity_id=', async () => {
    // Seed 105 filler entities alphabetically ahead of Zeta Bar
    const batch: D1PreparedStatement[] = [];
    for (let i = 0; i < 105; i++) {
      const id = `ent_filler_${String(i).padStart(3, '0')}`;
      batch.push(
        env.DB.prepare(
          `INSERT INTO entities (id, workspace_id, kind, name, status, created_at, updated_at)
           VALUES (?, ?, 'lead', ?, 'new', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
        ).bind(id, ws, `Filler Biz ${String(i).padStart(3, '0')}`),
      );
    }
    await env.DB.batch(batch);

    const aId = 'ent_dup_alpha';
    const zId = 'ent_dup_zeta';
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO entities (id, workspace_id, kind, name, status, created_at, updated_at)
         VALUES (?, ?, 'lead', 'Alpha Lounge', 'warm', ?, ?)`,
      ).bind(aId, ws, now, now),
      env.DB.prepare(
        `INSERT INTO entities (id, workspace_id, kind, name, status, created_at, updated_at)
         VALUES (?, ?, 'lead', 'Zeta Bar', 'warm', ?, ?)`,
      ).bind(zId, ws, now, now),
      env.DB.prepare(
        `INSERT INTO entity_contacts (id, workspace_id, entity_id, method, value, comparison_key, is_primary, state, revision, source_event_id, original_event_id, updated_at)
         VALUES ('ec_dup_1', ?, ?, 'phone', '+40 722 555 123', '+40722555123', 1, 'active', 1, 'evt_dup_1', 'evt_dup_1', ?)`,
      ).bind(ws, aId, now),
      env.DB.prepare(
        `INSERT INTO entity_contacts (id, workspace_id, entity_id, method, value, comparison_key, is_primary, state, revision, source_event_id, original_event_id, updated_at)
         VALUES ('ec_dup_2', ?, ?, 'phone', '40-722-555-123', '40722555123', 1, 'active', 1, 'evt_dup_2', 'evt_dup_2', ?)`,
      ).bind(ws, zId, now),
    ]);

    const res = await handleGetDuplicates(
      new Request(`http://localhost/api/workspaces/${ws}/duplicates`, { headers: { Cookie: cookie } }),
      { ...env, DB: env.DB } as never,
      ws,
      'req_dup_all',
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      candidates: Array<{
        entity_a: { id: string };
        entity_b: { id: string };
        similarity: number;
        evidence_kind?: string;
        reason: string;
      }>;
      scanned_entities: number;
    };
    expect(body.scanned_entities).toBeGreaterThan(105);
    expect(body.candidates.length).toBeGreaterThan(0);
    expect(body.candidates[0]!.similarity).toBe(1);
    expect(body.candidates[0]!.evidence_kind).toBe('phone');
    expect([body.candidates[0]!.entity_a.id, body.candidates[0]!.entity_b.id].sort()).toEqual([aId, zId]);

    // Contextual single-entity filter for Dossier banner
    const scopedRes = await handleGetDuplicates(
      new Request(`http://localhost/api/workspaces/${ws}/duplicates?entity_id=${zId}`, { headers: { Cookie: cookie } }),
      { ...env, DB: env.DB } as never,
      ws,
      'req_dup_scoped',
    );
    const scopedJson = (await scopedRes.json()) as {
      candidates: Array<{ entity_a: { id: string }; entity_b: { id: string } }>;
    };
    expect(scopedJson.candidates.length).toBeGreaterThan(0);
    expect(scopedJson.candidates.every((d) => d.entity_a.id === zId || d.entity_b.id === zId)).toBe(true);
  });

  it('cleans chat titles, enriches listChats hints, parses Telegram forward_origin, and fans out ephemeral presence', async () => {
    expect(generateChatTitle('Hey Otis, met with Bistro 14 about catering')).toBe(
      'Met with Bistro 14 about catering',
    );
    expect(generateChatTitle('Quick update: Ana confirmed €1,500 budget')).toBe(
      'Ana confirmed €1,500 budget',
    );

    const chats = await listChats(env.DB, ws, user, 'mine', 20);
    const seedChat = chats.chats.find((c) => c.id === chatId);
    expect(seedChat).toBeTruthy();
    expect(seedChat?.channel).toBe('web');
    expect(seedChat?.has_pending_question).toBeUndefined();
    expect(seedChat?.has_active_run).toBe(true);

    const forwarded = normalizeTelegramUpdate({
      update_id: 901,
      message: {
        message_id: 44,
        date: 1730000000,
        chat: { id: 1001, type: 'private' },
        from: { id: 1001, first_name: 'Avi' },
        text: 'Can we move the tasting to Thursday?',
        forward_origin: {
          type: 'user',
          date: 1729999000,
          sender_user: { id: 2002, first_name: 'Ana', last_name: 'Popescu' },
        },
      },
    });
    expect(forwarded?.forwardOrigin?.senderName).toBe('Ana Popescu');

    // Ephemeral presence fan-out without D1 writes
    const received: Array<{ peers: Array<{ user_id: string; row_id?: string | null }> }> = [];
    const unsub = liveChatBus.subscribeRecordsPresence(ws, (ev) => received.push(ev));
    liveChatBus.updateRecordsPresence(ws, {
      user_id: user,
      display_name: 'Avi Depth',
      list_id: 'leads',
      row_id: 'ent_1',
      column_id: 'status',
      editing: true,
      updated_at: now,
    });
    expect(received.length).toBe(1);
    expect(received[0]!.peers[0]?.row_id).toBe('ent_1');
    liveChatBus.removeRecordsPresence(ws, user);
    expect(received.length).toBe(2);
    expect(received[1]!.peers.length).toBe(0);
    unsub();
  });
});
