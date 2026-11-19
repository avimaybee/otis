import { beforeAll, describe, expect, it, vi } from 'vitest';
import { SELF, env } from 'cloudflare:test';
import { applyMigrations } from './migrations.js';
import { AUTH_BOUNDS } from '@otis/contracts';
import { sha256 } from '@otis/identity';
import { FakeProviderAdapter } from '@otis/agent';
import { executeLedgerCommand, getWorkspaceRevision, handleCreateEntity } from '@otis/ledger';
import { acceptWebMessage, createChat } from '../src/inbox/repository.js';
import { AgentHandler } from '../src/agent/handler.js';
import { dispatchOutboxItem } from '../src/actor/dispatch.js';
import { executeAgentTool } from '../src/agent/repository.js';
import { unifiedWorkspaceSearch } from '../src/unifiedSearch.js';
import { handleGetRun, handleListRuns, handleRetryRun } from '../src/routes/runs.js';
import { handleGetMemorySource } from '../src/routes/sources.js';

describe('Batch 1 reliability, observability, and search improvements (workerd D1)', () => {
  const ws = 'ws-batch1-imp';
  const user = 'usr_batch1_avi';
  const token = 'tok_batch1_avi';
  const cookie = `${AUTH_BOUNDS.COOKIE_NAME}=${token}`;
  const now = new Date().toISOString();
  let chatId = '';
  let sourceMessageInId = '';
  let sourceChatMsgId = '';

  beforeAll(async () => {
    await applyMigrations(env.DB);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO users (id, firebase_uid, email, display_name, created_at, updated_at)
         VALUES (?, 'fb_b1', 'b1@test.local', 'Avi B1', ?, ?)`,
      ).bind(user, now, now),
      env.DB.prepare(
        `INSERT INTO workspaces (id, name, owner_user_id, business_revision, membership_revision, created_at, updated_at)
         VALUES (?, 'Batch1 WS', ?, 0, 1, ?, ?)`,
      ).bind(ws, user, now, now),
      env.DB.prepare(
        `INSERT INTO workspace_users (workspace_id, user_id, role, joined_at, created_at, updated_at)
         VALUES (?, ?, 'owner', ?, ?, ?)`,
      ).bind(ws, user, now, now, now),
      env.DB.prepare(
        `INSERT INTO sessions (id, token_hash, user_id, created_at, expires_at, revoked_at, last_seen_at)
         VALUES ('sess_b1', ?, ?, ?, ?, NULL, ?)`,
      ).bind(await sha256(token), user, now, new Date(Date.now() + 3600_000).toISOString(), now),
    ]);

    chatId = (await createChat(env.DB, { workspaceId: ws, authorUserId: user, title: 'Batch 1 chat' })).id;
    const accepted = await acceptWebMessage(env.DB, {
      workspaceId: ws,
      chatId,
      userId: user,
      clientMessageId: 'cm-b1-seed',
      text: 'Remember clinic prefers PDF offers',
    });
    sourceChatMsgId = accepted.message_id;
    const mi = await env.DB.prepare(
      `SELECT id FROM messages_in WHERE workspace_id = ? AND external_id = 'cm-b1-seed'`,
    ).bind(ws).first<{ id: string }>();
    sourceMessageInId = mi!.id;
  });

  it('reuses cachedContext on read-only tool rounds and returns finalUsage + timing via GET /runs', async () => {
    const msg = await acceptWebMessage(env.DB, {
      workspaceId: ws,
      chatId,
      userId: user,
      clientMessageId: 'cm-b1-readonly-rounds',
      text: 'List known entities then summarize',
    });
    const outbox = await env.DB.prepare(
      `SELECT id FROM outbox WHERE workspace_id = ? AND status = 'pending' AND json_extract(payload_json, '$.run_id') = ?`,
    ).bind(ws, msg.run_id).first<{ id: string }>();

    // Count how many times the workspace context header query runs during the turn
    let contextReads = 0;
    const rawPrepare = env.DB.prepare.bind(env.DB);
    const countedDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === 'prepare') {
          return (sql: string) => {
            if (sql.includes('SELECT name, business_revision FROM workspaces WHERE id = ?')) {
              contextReads++;
            }
            return rawPrepare(sql);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as D1Database;

    const fake = new FakeProviderAdapter({
      provider: 'gemini',
      scripts: [
        {
          kind: 'tool_calls',
          calls: [{ callId: 'c_ro_1', name: 'query', args: { resource: 'entities' } }],
          usage: { inputTokens: 80, outputTokens: 20, cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null, totalTokens: 100 },
        },
        {
          kind: 'text',
          text: 'Summary ready.',
          usage: { inputTokens: 120, outputTokens: 35, cacheReadTokens: 40, cacheWriteTokens: null, reasoningTokens: null, totalTokens: 155 },
        },
      ],
    });

    const handler = new AgentHandler({
      providerAdapter: fake,
      maxRoundsPerSlice: 5,
      limits: { maxDailyActions: 50, maxRoundsPerRun: 5 },
    });

    const dispatchRes = await dispatchOutboxItem(countedDb, outbox!.id, ws, { handler });
    expect(dispatchRes.status).toBe('completed');
    // Cached context assembled only ONCE across round 1 (read-only tool) and round 2!
    expect(contextReads).toBe(1);

    // Check GET /runs/:id and GET /runs?ids=... expose usage & timing
    const req1 = new Request(`http://localhost/api/workspaces/${ws}/runs/${msg.run_id}`, {
      headers: { Cookie: cookie },
    });
    const res1 = await handleGetRun(req1, { ...env, DB: env.DB } as never, ws, msg.run_id, 'req_b1_r1');
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as {
      usage?: {
        input_tokens?: number | null;
        output_tokens?: number | null;
        total_tokens?: number | null;
        rounds_count?: number;
        first_text_ms?: number | null;
        total_ms?: number | null;
      };
    };
    expect(body1.usage?.input_tokens).toBe(120);
    expect(body1.usage?.output_tokens).toBe(35);
    expect(body1.usage?.total_tokens).toBe(155);
    expect(body1.usage?.rounds_count).toBeGreaterThanOrEqual(1);
    expect(typeof body1.usage?.total_ms).toBe('number');

    const reqBatch = new Request(`http://localhost/api/workspaces/${ws}/runs?ids=${msg.run_id}`, {
      headers: { Cookie: cookie },
    });
    const resBatch = await handleListRuns(reqBatch, { ...env, DB: env.DB } as never, ws, 'req_b1_batch');
    expect(resBatch.status).toBe(200);
    const batchJson = (await resBatch.json()) as { runs: Array<{ run: { id: string }; usage?: { total_tokens?: number | null } }> };
    expect(batchJson.runs.find((r) => r.run.id === msg.run_id)?.usage?.total_tokens).toBe(155);
  });

  it('publishes dispatch wake-up on handleRetryRun after requeuing a failed run', async () => {
    const msg = await acceptWebMessage(env.DB, {
      workspaceId: ws,
      chatId,
      userId: user,
      clientMessageId: 'cm-b1-retry-src',
      text: 'Retryable turn',
    });
    const failedRunId = msg.run_id;
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE agent_runs SET status = 'failed', error_code = 'provider_stream_error' WHERE id = ?`,
      ).bind(failedRunId),
      env.DB.prepare(
        `UPDATE outbox SET status = 'failed_known' WHERE workspace_id = ? AND json_extract(payload_json, '$.run_id') = ?`,
      ).bind(ws, failedRunId),
    ]);

    const sendSpy = vi.fn().mockResolvedValue(undefined);
    const waitPromises: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => waitPromises.push(p) } as unknown as ExecutionContext;
    const req = new Request(`http://localhost/api/workspaces/${ws}/runs/${failedRunId}/retry`, {
      method: 'POST',
      headers: { Cookie: cookie, origin: 'http://localhost', [AUTH_BOUNDS.CSRF_HEADER]: '1' },
    });
    const res = await handleRetryRun(
      req,
      { ...env, WORKSPACE_ACTOR: undefined, DISPATCH_QUEUE: { send: sendSpy } as unknown as Queue } as never,
      ws,
      failedRunId,
      'req_retry_wake',
      ctx,
    );
    expect(res.status).toBe(200);
    await Promise.all(waitPromises);
    expect(sendSpy).toHaveBeenCalledWith({ workspace_id: ws });
  });

  it('searches normalized phone/email contacts, reports partial failures, filters events by recorded date, and returns source message_id', async () => {
    const rev = (await getWorkspaceRevision(env.DB, ws))!.business_revision;
    const created = await executeLedgerCommand(
      env.DB,
      {
        workspace_id: ws,
        action_id: 'act-b1-ent-contact',
        expected_business_revision: rev,
        actor: { kind: 'member', user_id: user },
        membership_revision: 1,
        request_id: 'req-b1-c',
        source_channel: 'web',
        source_message_id: sourceMessageInId,
        chat_id: chatId,
      },
      'create_entity',
      { name: 'Dr. Elena Ionescu', kind: 'person', status: 'warm' },
      handleCreateEntity,
    );
    expect(created.status).toBe('applied');
    const entId = (created.data as { entity_id: string }).entity_id;

    // Add normalized contact via executeAgentTool
    const rev2 = (await getWorkspaceRevision(env.DB, ws))!.business_revision;
    const contactAdd = await executeAgentTool({
      db: env.DB,
      workspaceId: ws,
      actorUserId: user,
      actionId: 'act-b1-add-phone',
      sourceMessageId: sourceMessageInId,
      expectedBusinessRevision: rev2,
      toolName: 'change_contact',
      toolArgs: {
        entity_id: entId,
        operation: 'save',
        method: 'phone',
        value: '+40 712 888 999',
        primary: true,
      },
    });
    expect(contactAdd.status).toBe('applied');

    // Unified search by unformatted phone digits finds entity
    const phoneSearch = await unifiedWorkspaceSearch(env.DB, ws, user, '+40712888999', 5);
    expect(phoneSearch.categories.entities.some((e) => e.id === entId)).toBe(true);
    expect(phoneSearch.returned_count).toBeGreaterThanOrEqual(1);
    expect(phoneSearch.count_kind).toBe('returned');

    // Partial failure surfacing when tasks table throws
    const badTasksDb = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === 'prepare') {
          return (sql: string) => {
            if (sql.includes('FROM tasks')) {
              return {
                bind: () => ({
                  all: async () => {
                    throw new Error('simulated tasks failure');
                  },
                }),
              };
            }
            return target.prepare(sql);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as D1Database;

    const partialSearch = await unifiedWorkspaceSearch(badTasksDb, ws, user, 'Elena', 5);
    expect(partialSearch.partial).toBe(true);
    expect(partialSearch.failed_categories).toContain('tasks');
    expect(partialSearch.categories.entities.some((e) => e.id === entId)).toBe(true);

    // Events query by recorded_from / recorded_to & order: 'recorded'
    const backdatedRev = (await getWorkspaceRevision(env.DB, ws))!.business_revision;
    const logRes = await executeAgentTool({
      db: env.DB,
      workspaceId: ws,
      actorUserId: user,
      actionId: 'act-b1-old-occurred',
      sourceMessageId: sourceMessageInId,
      expectedBusinessRevision: backdatedRev,
      toolName: 'log_event',
      toolArgs: {
        entity_id: entId,
        kind: 'note',
        payload: { text: 'Backdated historical note recorded today' },
        occurred_at: '2025-05-01T10:00:00Z',
      },
    });
    expect(logRes.status).toBe('applied');

    const todayPrefix = new Date().toISOString().slice(0, 10);
    const evQuery = await executeAgentTool({
      db: env.DB,
      workspaceId: ws,
      actorUserId: user,
      actionId: 'act-b1-ev-recorded',
      sourceMessageId: sourceMessageInId,
      toolName: 'query',
      toolArgs: {
        resource: 'events',
        filters: {
          recorded_from: `${todayPrefix}T00:00:00Z`,
          recorded_to: `${todayPrefix}T23:59:59Z`,
        },
        order: 'recorded',
        limit: 10,
      },
    });
    expect(evQuery.status).toBe('applied');
    const eventsData = evQuery.data as Array<{ kind: string }>;
    expect(eventsData.length).toBeGreaterThan(0);

    // GET memory source returns exact chat_messages.id in source.message_id
    const memRev = (await getWorkspaceRevision(env.DB, ws))!.business_revision;
    const memRes = await executeAgentTool({
      db: env.DB,
      workspaceId: ws,
      actorUserId: user,
      actionId: 'act-b1-mem-src',
      sourceMessageId: sourceMessageInId,
      expectedBusinessRevision: memRev,
      toolName: 'remember_context',
      toolArgs: { scope: 'workspace', category: 'communication_preference', content: 'Prefer PDF offers' },
    });
    expect(memRes.status).toBe('applied');
    const memId = (memRes.data as { memory_id: string }).memory_id;

    const srcReq = new Request(`http://localhost/api/workspaces/${ws}/memory/${memId}/source`, {
      headers: { Cookie: cookie },
    });
    const srcRes = await handleGetMemorySource(srcReq, env as never, ws, memId, 'req_mem_src');
    expect(srcRes.status).toBe(200);
    const srcBody = (await srcRes.json()) as { source?: { message_id?: string | null; chat_id?: string | null } };
    expect(srcBody.source?.chat_id).toBe(chatId);
    expect(srcBody.source?.message_id).toBe(sourceChatMsgId);

    // Keep unused SELF import lint-clean by testing /api/health smoke
    const health = await SELF.fetch('http://localhost/api/health');
    expect(health.status).toBe(200);
  });
});
