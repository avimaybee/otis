import { beforeAll, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { COMMAND_REGISTRY } from '@otis/commands';
import {
  type ProviderAdapter,
  type ProviderEvent,
  type TurnInput,
} from '@otis/agent';
import { applyMigrations } from './migrations.js';
import { AgentHandler } from '../src/agent/handler.js';
import { dispatchOutboxItem } from '../src/actor/dispatch.js';
import { acceptWebMessage, createChat } from '../src/inbox/repository.js';
import { acceptTelegramInbound } from '../src/inbox/telegram.js';
import {
  OTIS_TELEGRAM_COMMANDS,
  createTelegramDraftPreview,
  deliverTelegramOutbox,
} from '../src/inbox/telegramDelivery.js';
import { StreamPublisher, TEXT_CHUNK_CHARS } from '../src/agent/streamPublish.js';
import { handleGetChatSnapshot } from '../src/routes/chat.js';
import { handleGetRun } from '../src/routes/runs.js';
import { createSession, verifySessionAndMembership } from '@otis/identity';

function makeScriptedAdapter(
  rounds: Array<(input: TurnInput) => ProviderEvent[]>,
): { adapter: ProviderAdapter; seenInputs: TurnInput[] } {
  const seenInputs: TurnInput[] = [];
  let idx = 0;
  const adapter: ProviderAdapter = {
    provider: 'opencode_go',
    async *streamTurn(input: TurnInput) {
      seenInputs.push(input);
      const gen = rounds[idx++];
      if (!gen) {
        yield { type: 'text_delta', text: 'Done.' };
        yield { type: 'finish', reason: 'success', continuation: null };
        return;
      }
      for (const evt of gen(input)) yield evt;
    },
  };
  return { adapter, seenInputs };
}

async function outboxIdForRun(runId: string): Promise<string> {
  const row = await env.DB.prepare(
    `SELECT id FROM outbox WHERE json_extract(payload_json, '$.run_id') = ? ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(runId)
    .first<{ id: string }>();
  if (!row) throw new Error(`missing outbox for run ${runId}`);
  return row.id;
}

describe('Latency overhaul & Telegram UX integration (workerd)', () => {
  const ws1 = 'ws-overhaul-1';
  const ws2 = 'ws-overhaul-2';
  const userId = 'usr_overhaul_1';
  const tgUserId = '777888999';
  const now = new Date().toISOString();
  let sessionCookie = '';

  beforeAll(async () => {
    await applyMigrations(env.DB);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO users (id, firebase_uid, email, display_name, created_at, updated_at) VALUES (?, ?, ?, 'Avi', ?, ?)`,
      ).bind(userId, 'fb_overhaul_1', 'avi.overhaul@test', now, now),
      env.DB.prepare(
        `INSERT INTO workspaces (id, name, owner_user_id, business_revision, membership_revision, last_event_sequence, created_at, updated_at) VALUES (?, 'Alpha WS', ?, 2, 1, 2, ?, ?)`,
      ).bind(ws1, userId, now, now),
      env.DB.prepare(
        `INSERT INTO workspaces (id, name, owner_user_id, business_revision, membership_revision, created_at, updated_at) VALUES (?, 'Beta WS', ?, 0, 1, ?, ?)`,
      ).bind(ws2, userId, now, now),
      env.DB.prepare(
        `INSERT INTO workspace_users (workspace_id, user_id, role, joined_at, created_at, updated_at) VALUES (?, ?, 'owner', ?, ?, ?)`,
      ).bind(ws1, userId, now, now, now),
      env.DB.prepare(
        `INSERT INTO workspace_users (workspace_id, user_id, role, joined_at, created_at, updated_at) VALUES (?, ?, 'owner', ?, ?, ?)`,
      ).bind(ws2, userId, now, now, now),
      env.DB.prepare(
        `INSERT INTO entities (id, workspace_id, name, kind, status, created_at, updated_at) VALUES ('ent_ov_1', ?, 'Nordic Bakery', 'lead', 'new', ?, ?)`,
      ).bind(ws1, now, now),
      env.DB.prepare(
        `INSERT INTO messages_in (id, workspace_id, user_id, channel, external_id, payload_fingerprint, raw_payload, status, acceptance_sequence, created_at, updated_at)
         VALUES ('min_ov_seed', ?, ?, 'web', 'ext_ov_seed', 'fp_seed', '{}', 'processed', 1, ?, ?)`,
      ).bind(ws1, userId, now, now),
      env.DB.prepare(
        `INSERT INTO events (id, workspace_id, sequence, entity_id, actor_kind, actor_user_id, kind, payload_json, occurred_at, recorded_at, channel, source_message_id, action_id, created_at)
         VALUES ('evt_ov_ent_1', ?, 1, 'ent_ov_1', 'member', ?, 'entity_created', ?, ?, ?, 'web', 'min_ov_seed', 'act_ov_seed_e', ?)`,
      ).bind(ws1, userId, JSON.stringify({ entity_id: 'ent_ov_1', name: 'Nordic Bakery', kind: 'lead', status: 'new' }), now, now, now),
      env.DB.prepare(
        `INSERT INTO events (id, workspace_id, sequence, entity_id, actor_kind, actor_user_id, kind, payload_json, occurred_at, recorded_at, channel, source_message_id, action_id, created_at)
         VALUES ('evt_ov_task_1', ?, 2, 'ent_ov_1', 'member', ?, 'task_created', ?, ?, ?, 'web', 'min_ov_seed', 'act_ov_seed', ?)`,
      ).bind(ws1, userId, JSON.stringify({ task_id: 'tsk_ov_1', entity_id: 'ent_ov_1', title: 'Call Nordic Bakery', status: 'open' }), now, now, now),
      env.DB.prepare(
        `INSERT INTO tasks (id, workspace_id, entity_id, title, status, source_event_id, revision, created_at, updated_at)
         VALUES ('tsk_ov_1', ?, 'ent_ov_1', 'Call Nordic Bakery', 'open', 'evt_ov_task_1', 1, ?, ?)`,
      ).bind(ws1, now, now),
    ]);
    const createdSession = await createSession(env.DB, userId);
    sessionCookie = `otis_session=${createdSession.token}`;
  });

  it('executes 4+ rounds in one slice, deduplicates duplicate read-only calls, and records timing', async () => {
    const chat = await createChat(env.DB, { workspaceId: ws1, authorUserId: userId, title: 'Multi-round test' });
    const accepted = await acceptWebMessage(env.DB, {
      workspaceId: ws1,
      chatId: chat.id,
      userId,
      clientMessageId: `cli_ov_${crypto.randomUUID()}`,
      text: 'Check Nordic Bakery and open tasks',
    });

    const { adapter } = makeScriptedAdapter([
      // Round 0: emits TWO identical read-only calls (in-flight dedupe) + one distinct read
      () => [
        { type: 'tool_call_start', callId: 'c1', name: 'find_entities' },
        { type: 'tool_call_end', callId: 'c1', name: 'find_entities', args: { query: 'Nordic' } },
        { type: 'tool_call_start', callId: 'c2', name: 'find_entities' },
        { type: 'tool_call_end', callId: 'c2', name: 'find_entities', args: { query: 'Nordic' } },
        { type: 'tool_call_start', callId: 'c3', name: 'query' },
        { type: 'tool_call_end', callId: 'c3', name: 'query', args: { resource: 'tasks' } },
        { type: 'finish', reason: 'tool_handoff', continuation: null },
      ],
      // Round 1: repeats the same read (cross-round readCallCache dedupe)
      () => [
        { type: 'tool_call_start', callId: 'c4', name: 'find_entities' },
        { type: 'tool_call_end', callId: 'c4', name: 'find_entities', args: { query: 'Nordic' } },
        { type: 'finish', reason: 'tool_handoff', continuation: null },
      ],
      // Round 2: another read (proves >2 rounds run in ONE slice!)
      () => [
        { type: 'tool_call_start', callId: 'c5', name: 'query' },
        { type: 'tool_call_end', callId: 'c5', name: 'query', args: { resource: 'members' } },
        { type: 'finish', reason: 'tool_handoff', continuation: null },
      ],
      // Round 3: final answer
      () => [
        { type: 'text_delta', text: 'Nordic Bakery is open and has one task.' },
        { type: 'finish', reason: 'success', continuation: null },
      ],
    ]);

    const handler = new AgentHandler({
      providerAdapter: adapter,
      limits: { maxDailyActions: 50, maxRoundsPerRun: 10 },
    });

    const dispatched = await dispatchOutboxItem(env.DB, await outboxIdForRun(accepted.run_id), ws1, { handler });
    expect(dispatched.status).toBe('completed');

    const runRow = await env.DB.prepare(`SELECT agent_progress_json FROM agent_runs WHERE id = ?`)
      .bind(accepted.run_id)
      .first<{ agent_progress_json: string }>();
    const progress = JSON.parse(runRow!.agent_progress_json) as {
      roundIndex: number;
      timing?: {
        contextMs?: number;
        providerMs?: number;
        toolsMs?: number;
        toolCalls?: number;
        duplicateReadsSkipped?: number;
      };
    };
    expect(progress.roundIndex).toBe(3);
    expect(progress.timing?.toolCalls).toBe(5);
    expect(progress.timing?.duplicateReadsSkipped).toBeGreaterThanOrEqual(2);
    expect(typeof progress.timing?.contextMs).toBe('number');
    expect(typeof progress.timing?.toolsMs).toBe('number');
  });

  it('hydrates draft_message and upsert_entity/find_entities references in handleGetRun', async () => {
    const chat = await createChat(env.DB, { workspaceId: ws1, authorUserId: userId, title: 'Draft ref test' });
    const accepted = await acceptWebMessage(env.DB, {
      workspaceId: ws1,
      chatId: chat.id,
      userId,
      clientMessageId: `cli_draft_${crypto.randomUUID()}`,
      text: 'Draft a WhatsApp message to Nordic Bakery',
    });

    const { adapter } = makeScriptedAdapter([
      () => [
        { type: 'tool_call_start', callId: 'f1', name: 'find_entities' },
        { type: 'tool_call_end', callId: 'f1', name: 'find_entities', args: { query: 'Nordic' } },
        { type: 'finish', reason: 'tool_handoff', continuation: null },
      ],
      () => [
        { type: 'tool_call_start', callId: 'd1', name: 'draft_message' },
        {
          type: 'tool_call_end',
          callId: 'd1',
          name: 'draft_message',
          args: { entity_id: 'ent_ov_1', channel: 'whatsapp', recipient: '+40711223344', content: 'Hi Nordic Bakery!' },
        },
        { type: 'finish', reason: 'tool_handoff', continuation: null },
      ],
      () => [
        { type: 'text_delta', text: 'Prepared the WhatsApp draft.' },
        { type: 'finish', reason: 'success', continuation: null },
      ],
    ]);

    const handler = new AgentHandler({
      providerAdapter: adapter,
      limits: { maxDailyActions: 50, maxRoundsPerRun: 10 },
    });
    const dispatched = await dispatchOutboxItem(env.DB, await outboxIdForRun(accepted.run_id), ws1, { handler });
    expect(dispatched.status).toBe('completed');

    const req = new Request(`http://localhost/api/workspaces/${ws1}/runs/${accepted.run_id}`, {
      headers: { Cookie: sessionCookie },
    });
    const res = await handleGetRun(req, env, ws1, accepted.run_id, 'req_draft_test');
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      drafts?: Array<{ channel: string; content_text: string }>;
      references?: Array<{ kind: string; id: string }>;
    };
    expect(body.drafts?.length).toBeGreaterThanOrEqual(1);
    expect(body.drafts?.[0]?.channel).toBe('whatsapp');
    expect(body.references?.some((r) => r.kind === 'entity' && r.id === 'ent_ov_1')).toBe(true);
  });

  it('keeps OTIS_TELEGRAM_COMMANDS strictly synced with COMMAND_REGISTRY and handles /new, /status, and non-silent UX', async () => {
    const validTgNames = new Set(
      COMMAND_REGISTRY.filter((c) => c.surfaces.includes('telegram')).map((c) => c.name),
    );
    for (const cmd of OTIS_TELEGRAM_COMMANDS) {
      expect(validTgNames.has(cmd.command)).toBe(true);
    }

    // Track fake Telegram API calls
    const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fakeTgFetch = async (url: string, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      sent.push({ url, body });
      return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    // Unlinked message sends helpful linking copy instead of silent swallow
    const unlinkedRes = await acceptTelegramInbound(
      env.DB,
      'otis_bot',
      {
        update_id: 9001,
        message: {
          message_id: 10,
          from: { id: 123450001 },
          chat: { id: 123450001, type: 'private' },
          date: 1700000000,
          text: 'Hello?',
        },
      },
      { botToken: 'test-token', adminTransport: fakeTgFetch },
    );
    expect(unlinkedRes.status).toBe('unrouted');
    expect(sent.some((s) => String(s.body['text'] ?? '').includes('Connect Telegram'))).toBe(true);

    // Link Telegram user with NO selected workspace (multi-workspace user) -> inline picker buttons
    await env.DB.prepare(
      `INSERT INTO telegram_users (telegram_user_id, user_id, selected_workspace_id, active_chat_id, created_at, updated_at)
       VALUES (?, ?, NULL, NULL, ?, ?)`,
    )
      .bind(tgUserId, userId, now, now)
      .run();

    sent.length = 0;
    const multiRes = await acceptTelegramInbound(
      env.DB,
      'otis_bot',
      {
        update_id: 9002,
        message: {
          message_id: 11,
          from: { id: Number(tgUserId) },
          chat: { id: Number(tgUserId), type: 'private' },
          date: 1700000001,
          text: 'hi',
        },
      },
      { botToken: 'test-token', adminTransport: fakeTgFetch },
    );
    expect(multiRes.status).toBe('unrouted');
    const pickerMarkup = sent[0]?.body['reply_markup'] as { inline_keyboard?: Array<Array<{ callback_data?: string }>> } | undefined;
    expect(pickerMarkup?.inline_keyboard?.flat().some((b) => b.callback_data === `cb:workspace:${ws1}`)).toBe(true);

    // Tap cb:workspace:ws1
    const wsSwitchRes = await acceptTelegramInbound(
      env.DB,
      'otis_bot',
      {
        update_id: 9003,
        callback_query: {
          id: 'cb_ws_1',
          from: { id: Number(tgUserId) },
          message: { message_id: 12, chat: { id: Number(tgUserId), type: 'private' }, date: 1700000002 },
          data: `cb:workspace:${ws1}`,
        },
      },
      { botToken: 'test-token', adminTransport: fakeTgFetch },
    );
    expect(wsSwitchRes.status).toBe('accepted');
    expect(wsSwitchRes.workspace_id).toBe(ws1);

    // /status returns instant summary without LLM
    const statusRes = await acceptTelegramInbound(
      env.DB,
      'otis_bot',
      {
        update_id: 9004,
        message: {
          message_id: 13,
          from: { id: Number(tgUserId) },
          chat: { id: Number(tgUserId), type: 'private' },
          date: 1700000003,
          text: '/status',
        },
      },
      { botToken: 'test-token', adminTransport: fakeTgFetch },
    );
    expect(statusRes.status).toBe('accepted');
    const statusOutbox = await env.DB.prepare(
      `SELECT payload_json FROM outbox WHERE workspace_id = ? AND destination = 'telegram' ORDER BY created_at DESC LIMIT 1`,
    )
      .bind(ws1)
      .first<{ payload_json: string }>();
    const statusText = String((JSON.parse(statusOutbox!.payload_json) as { text: string }).text);
    expect(statusText).toContain('Workspace: Alpha WS');
    expect(statusText).toContain('Open tasks: 1');

    // /new creates a fresh active_chat_id
    const beforeChat = (await env.DB.prepare(`SELECT active_chat_id FROM telegram_users WHERE telegram_user_id = ?`).bind(tgUserId).first<{ active_chat_id: string }>())?.active_chat_id;
    await acceptTelegramInbound(
      env.DB,
      'otis_bot',
      {
        update_id: 9005,
        message: {
          message_id: 14,
          from: { id: Number(tgUserId) },
          chat: { id: Number(tgUserId), type: 'private' },
          date: 1700000004,
          text: '/new',
        },
      },
      { botToken: 'test-token', adminTransport: fakeTgFetch },
    );
    const afterChat = (await env.DB.prepare(`SELECT active_chat_id FROM telegram_users WHERE telegram_user_id = ?`).bind(tgUserId).first<{ active_chat_id: string }>())?.active_chat_id;
    expect(afterChat).toBeTruthy();
    expect(afterChat).not.toBe(beforeChat);

    // cb:task:done:tsk_ov_1 marks task done through ledger
    const taskCb = await acceptTelegramInbound(
      env.DB,
      'otis_bot',
      {
        update_id: 9006,
        callback_query: {
          id: 'cb_task_1',
          from: { id: Number(tgUserId) },
          message: { message_id: 15, chat: { id: Number(tgUserId), type: 'private' }, date: 1700000005 },
          data: 'cb:task:done:tsk_ov_1',
        },
      },
      { botToken: 'test-token', adminTransport: fakeTgFetch },
    );
    expect(taskCb.status).toBe('accepted');
    const updatedTask = await env.DB.prepare(`SELECT status FROM tasks WHERE id = 'tsk_ov_1'`).first<{ status: string }>();
    expect(updatedTask?.status).toBe('done');
  });

  it('preserves go_chat_effort for go-chat-completions models instead of stripping to provider_default', async () => {
    const chat = await createChat(env.DB, { workspaceId: ws1, authorUserId: userId, title: 'Go effort test' });
    const accepted = await acceptWebMessage(env.DB, {
      workspaceId: ws1,
      chatId: chat.id,
      userId,
      clientMessageId: `cli_go_eff_${crypto.randomUUID()}`,
      text: 'Summarize status briefly',
    });

    const snapshot = JSON.stringify({
      commandKey: 'deepseek-v4.1-flash',
      provider: 'opencode_go',
      modelId: 'deepseek-v4.1-flash',
      endpointFamily: 'go-chat-completions',
      promptVersion: '2026-12-30-v2',
      schemaVersion: 1,
      pinnedAt: now,
    });
    const thinkingSnapshot = JSON.stringify({
      version: 1,
      model_key: 'deepseek-v4.1-flash',
      endpoint_family: 'go-chat-completions',
      choice_id: 'high',
      choice_label: 'High',
      request: { kind: 'go_chat_effort', effort: 'high' },
    });
    await env.DB.prepare(`UPDATE agent_runs SET model_snapshot_json = ?, thinking_snapshot_json = ? WHERE id = ?`)
      .bind(snapshot, thinkingSnapshot, accepted.run_id)
      .run();

    const { adapter, seenInputs } = makeScriptedAdapter([
      () => [
        { type: 'text_delta', text: 'All clear.' },
        { type: 'finish', reason: 'success', continuation: null },
      ],
    ]);
    const handler = new AgentHandler({
      providerAdapter: adapter,
      limits: { maxDailyActions: 50, maxRoundsPerRun: 10 },
    });
    const dispatched = await dispatchOutboxItem(env.DB, await outboxIdForRun(accepted.run_id), ws1, { handler });
    expect(dispatched.status).toBe('completed');
    expect(seenInputs[0]?.thinking).toEqual({ kind: 'go_chat_effort', effort: 'high' });
  });

  it('ingests Telegram photo and supported markdown document attachments into private R2 and D1', async () => {
    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
    ]);
    const mdBytes = new TextEncoder().encode('# Client Brief\nNordic Bakery confirmed pricing for Q1 delivery and invoicing.');

    const fakeFileTransport = async (url: string) => {
      if (url.includes('/getFile?file_id=ph_ov_1')) {
        return new Response(JSON.stringify({ ok: true, result: { file_path: 'photos/file_1.png', file_size: pngBytes.byteLength } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/file/bot') && url.endsWith('photos/file_1.png')) {
        return new Response(pngBytes, { status: 200, headers: { 'Content-Type': 'image/png' } });
      }
      if (url.includes('/getFile?file_id=doc_ov_1')) {
        return new Response(JSON.stringify({ ok: true, result: { file_path: 'documents/brief.md', file_size: mdBytes.byteLength } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/file/bot') && url.endsWith('documents/brief.md')) {
        return new Response(mdBytes, { status: 200, headers: { 'Content-Type': 'text/markdown' } });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const photoRes = await acceptTelegramInbound(
      env.DB,
      'otis_bot',
      {
        update_id: 9010,
        message: {
          message_id: 20,
          from: { id: Number(tgUserId) },
          chat: { id: Number(tgUserId), type: 'private' },
          date: 1700000010,
          photo: [{ file_id: 'ph_ov_1', width: 100, height: 100, file_size: pngBytes.byteLength }],
          caption: 'Receipt photo',
        },
      },
      {
        botToken: 'test-token',
        storage: env.STORAGE,
        fileTransport: fakeFileTransport,
        adminTransport: fakeFileTransport,
      },
    );
    expect(photoRes.status).toBe('accepted');
    expect(photoRes.run_id).toBeTruthy();
    const imgLink = await env.DB.prepare(
      `SELECT a.media_id FROM message_image_attachments a JOIN chat_messages cm ON cm.id = a.chat_message_id WHERE cm.run_id = ?`,
    )
      .bind(photoRes.run_id!)
      .first<{ media_id: string }>();
    expect(imgLink?.media_id).toBeTruthy();

    const docRes = await acceptTelegramInbound(
      env.DB,
      'otis_bot',
      {
        update_id: 9011,
        message: {
          message_id: 21,
          from: { id: Number(tgUserId) },
          chat: { id: Number(tgUserId), type: 'private' },
          date: 1700000011,
          document: { file_id: 'doc_ov_1', file_name: 'brief.md', mime_type: 'text/markdown', file_size: mdBytes.byteLength },
          caption: 'Read this brief',
        },
      },
      {
        botToken: 'test-token',
        storage: env.STORAGE,
        fileTransport: fakeFileTransport,
        adminTransport: fakeFileTransport,
      },
    );
    expect(docRes.status).toBe('accepted');
    expect(docRes.run_id).toBeTruthy();
    const docLink = await env.DB.prepare(
      `SELECT a.media_id, d.state FROM message_document_attachments a
       JOIN chat_messages cm ON cm.id = a.chat_message_id
       JOIN document_extractions d ON d.media_id = a.media_id
       WHERE cm.run_id = ?`,
    )
      .bind(docRes.run_id!)
      .first<{ media_id: string; state: string }>();
    expect(docLink?.media_id).toBeTruthy();
    expect(docLink?.state).toBe('ready');
  });

  it('verifySessionAndMembership resolves invalid, non-member, and valid owner in one helper', async () => {
    expect(await verifySessionAndMembership(env.DB, 'invalid_token_xyz', ws1)).toBeNull();
    const created = await createSession(env.DB, userId);

    const nonMember = await verifySessionAndMembership(env.DB, created.token, 'ws-does-not-exist');
    expect(nonMember).not.toBeNull();
    expect(nonMember?.user.id).toBe(userId);
    expect(nonMember?.membership).toBeNull();

    const owner = await verifySessionAndMembership(env.DB, created.token, ws1);
    expect(owner?.user.id).toBe(userId);
    expect(owner?.membership?.role).toBe('owner');
    expect(owner?.membership?.workspace_id).toBe(ws1);
    expect(owner?.membership?.joined_at).toBeTruthy();
    expect(owner?.membership?.updated_at).toBeTruthy();
  });

  it('handleGetChatSnapshot returns combined payload and enforces 404 for unknown chat and non-member', async () => {
    const chat = await createChat(env.DB, { workspaceId: ws1, authorUserId: userId, title: 'Snapshot test' });
    const accepted = await acceptWebMessage(env.DB, {
      workspaceId: ws1,
      chatId: chat.id,
      userId,
      clientMessageId: `cli_snap_${crypto.randomUUID()}`,
      text: 'Hello snapshot',
    });

    const req = new Request(`http://localhost/api/workspaces/${ws1}/chats/${chat.id}/snapshot`, {
      headers: { Cookie: sessionCookie },
    });
    const res = await handleGetChatSnapshot(req, env, ws1, chat.id, 'req_snap_ok');
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      detail: { chat: { id: string } };
      messages: Array<{ content_text: string }>;
      runs: Array<{ run: { id: string } }>;
      activities: unknown[];
      latest_cursor: number;
      clarifications: unknown[];
    };
    expect(body.detail.chat.id).toBe(chat.id);
    expect(body.messages.some((m) => m.content_text === 'Hello snapshot')).toBe(true);
    expect(body.runs.some((r) => r.run.id === accepted.run_id)).toBe(true);
    expect(Array.isArray(body.activities)).toBe(true);
    expect(typeof body.latest_cursor).toBe('number');
    expect(Array.isArray(body.clarifications)).toBe(true);

    const missingChatRes = await handleGetChatSnapshot(
      new Request(`http://localhost/api/workspaces/${ws1}/chats/chat_missing/snapshot`, {
        headers: { Cookie: sessionCookie },
      }),
      env,
      ws1,
      'chat_missing',
      'req_snap_missing',
    );
    expect(missingChatRes.status).toBe(404);

    const outsiderUser = 'usr_snap_outsider';
    await env.DB.prepare(
      `INSERT INTO users (id, firebase_uid, email, display_name, created_at, updated_at)
       VALUES (?, 'fb_snap_outsider', 'outsider@test', 'Outsider', ?, ?)`,
    ).bind(outsiderUser, now, now).run();
    const outsiderSession = await createSession(env.DB, outsiderUser);
    const nonMemberRes = await handleGetChatSnapshot(
      new Request(`http://localhost/api/workspaces/${ws1}/chats/${chat.id}/snapshot`, {
        headers: { Cookie: `otis_session=${outsiderSession.token}` },
      }),
      env,
      ws1,
      chat.id,
      'req_snap_non_member',
    );
    expect(nonMemberRes.status).toBe(404);
  });

  it('deliverTelegramOutbox exits early on an empty workspace queue', async () => {
    const emptyWs = 'ws-overhaul-empty-tg';
    await env.DB.prepare(
      `INSERT INTO workspaces (id, name, owner_user_id, business_revision, membership_revision, created_at, updated_at)
       VALUES (?, 'Empty TG WS', ?, 0, 1, ?, ?)`,
    ).bind(emptyWs, userId, now, now).run();

    const summary = await deliverTelegramOutbox(
      env.DB,
      { TELEGRAM_BOT_TOKEN: 'test-token' },
      { workspaceId: emptyWs },
    );
    expect(summary).toEqual({
      attempted: 0,
      delivered: 0,
      held: 0,
      continuation_delay_seconds: null,
    });
  });

  it('createTelegramDraftPreview bypasses cooldown on status->text transition and flushes trailing update', async () => {
    const drafts: string[] = [];
    let currentTime = 1_000;
    const preview = createTelegramDraftPreview({
      botToken: 'test-token',
      telegramChatId: '123456789',
      runId: 'run_draft_preview_1',
      now: () => currentTime,
      windowMs: 120,
      fetchFn: async (_url, init) => {
        const body = init?.body ? (JSON.parse(String(init.body)) as { text?: string }) : {};
        if (typeof body.text === 'string') drafts.push(body.text);
        return new Response(JSON.stringify({ ok: true, result: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    expect(preview).not.toBeNull();
    preview!.updateStatus('Reading notes');
    expect(drafts).toEqual(['Reading notes']);

    // Immediate transition from tool status to real answer text bypasses cooldown.
    currentTime = 1_010;
    preview!.update(0, 'Hello');
    expect(drafts).toEqual(['Reading notes', 'Hello']);

    // Follow-up text inside cooldown schedules trailing flush instead of dropping.
    currentTime = 1_020;
    preview!.update(0, 'Hello world!');
    expect(drafts).toEqual(['Reading notes', 'Hello']);

    await new Promise((resolve) => setTimeout(resolve, 160));
    expect(drafts).toEqual(['Reading notes', 'Hello', 'Hello world!']);
    await preview!.stop();
  });

  it('StreamPublisher calls publishBatch once when draining multiple text chunks on close', async () => {
    const singleCalls: Array<{ key: string; type: string }> = [];
    const batchCalls: Array<Array<{ key: string; type: string }>> = [];
    const publisher = new StreamPublisher(
      async (key, type) => {
        singleCalls.push({ key, type });
      },
      0,
      'opencode_go',
      undefined,
      undefined,
      () => undefined,
      undefined,
      'g1',
      async (items) => {
        batchCalls.push(items.map((item) => ({ key: item.key, type: item.type })));
      },
    );

    publisher.pushText('a'.repeat(TEXT_CHUNK_CHARS + 250));
    const ok = await publisher.close('complete');
    expect(ok).toBe(true);
    expect(singleCalls).toHaveLength(0);
    expect(batchCalls).toHaveLength(1);
    expect(batchCalls[0]).toHaveLength(2);
  });
});
