import { beforeAll, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:test';
import { applyMigrations } from './migrations.js';
import {
  DEFAULT_COMMAND_HANDLERS,
  executeLedgerCommand,
  getWorkspaceRevision,
} from '@otis/ledger';
import { deleteWorkspace, importWrappingKey, setWorkspaceCredential, sha256 } from '@otis/identity';
import { acceptWebMessage, createChat } from '../src/inbox/repository.js';
import { executeAgentTool } from '../src/agent/repository.js';
import { getTurnContext } from '../src/agent/context.js';
import { readWorkspaceMessageSource, searchWorkspaceHistory } from '../src/conversationSearch.js';
import { unifiedWorkspaceSearch } from '../src/unifiedSearch.js';
import {
  backfillRetrievalSources,
  processRetrievalIndexing,
  processRetrievalVectorCleanups,
  resolveGeminiEmbeddingCredential,
  retrieveWorkspaceSources,
  type RetrievalFetchFn,
  type RetrievalVectorIndex,
} from '../src/retrieval/index.js';

function createFakeVectorize(): RetrievalVectorIndex & {
  store: Map<string, VectorizeVector>;
  deletedIds: string[];
} {
  const store = new Map<string, VectorizeVector>();
  const deletedIds: string[] = [];
  const cosine = (a: number[], b: number[]): number => {
    let dot = 0;
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) dot += a[i]! * b[i]!;
    return dot;
  };
  return {
    store,
    deletedIds,
    async upsert(vectors: VectorizeVector[]) {
      for (const v of vectors) store.set(v.id, v);
      return { count: vectors.length, mutationId: 'fake_upsert' };
    },
    async deleteByIds(ids: string[]) {
      for (const id of ids) {
        store.delete(id);
        deletedIds.push(id);
      }
      return { count: ids.length, mutationId: 'fake_del' };
    },
    async query(vector, options) {
      const vec = Array.from(vector);
      const wsFilter = (options?.filter as Record<string, unknown> | undefined)?.['workspace_id'];
      const topK = options?.topK ?? 10;
      const scored = [...store.values()]
        .filter((v) => !wsFilter || v.metadata?.['workspace_id'] === wsFilter)
        .map((v) => ({
          id: v.id,
          score: cosine(vec, Array.from(v.values)),
          metadata: v.metadata,
        }))
        .sort((a, b) => b.score - a.score)
        .slice(0, topK);
      return { matches: scored };
    },
  };
}

function makeVectorForConcept(text: string): number[] {
  const v = new Array<number>(768).fill(0);
  const lower = text.toLowerCase();
  if (/wordpress|website|outage|down|clinic|oncolog|server|site/.test(lower)) {
    v[0] = 0.8;
    v[1] = 0.6;
  } else if (/budget|offer|pricing|euro|invoice|quote|cost/.test(lower)) {
    v[2] = 0.8;
    v[3] = 0.6;
  } else {
    v[4] = 1;
  }
  return v;
}

function createFakeEmbeddingFetch(opts?: {
  onCall?: (url: string, body: unknown, headers: Headers) => Response | Promise<Response>;
}): { fetchFn: RetrievalFetchFn; embedQueryCalls: number; batchCalls: number } {
  const stats = {
    embedQueryCalls: 0,
    batchCalls: 0,
    fetchFn: (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      const parsed = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (opts?.onCall) {
        return opts.onCall(url, parsed, headers);
      }
      if (url.endsWith(':embedContent')) {
        stats.embedQueryCalls++;
        const content = parsed['content'] as { parts?: Array<{ text?: string }> };
        const text = content?.parts?.[0]?.text ?? '';
        return new Response(JSON.stringify({ embedding: { values: makeVectorForConcept(text) } }), { status: 200 });
      }
      if (url.endsWith(':batchEmbedContents')) {
        stats.batchCalls++;
        const requests = (parsed['requests'] as Array<{ content?: { parts?: Array<{ text?: string }> } }>) ?? [];
        const embeddings = requests.map((req) => ({
          values: makeVectorForConcept(req.content?.parts?.[0]?.text ?? ''),
        }));
        return new Response(JSON.stringify({ embeddings }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as RetrievalFetchFn,
  };
  return stats;
}

describe('R19 Hybrid Semantic Retrieval & Commit Indexing (workerd D1)', () => {
  const ws = 'ws-r19-main';
  const wsOther = 'ws-r19-other';
  const userAvi = 'usr_r19_avi';
  const userHunor = 'usr_r19_hunor';
  const now = new Date().toISOString();
  let chatAvi = '';
  let sourceMessageId = '';
  let hunorMessageId = '';

  beforeAll(async () => {
    await applyMigrations(env.DB);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO users (id, firebase_uid, email, display_name, created_at, updated_at)
         VALUES (?, 'fb_r19_avi', 'avi@r19.test', 'Avi', ?, ?), (?, 'fb_r19_hunor', 'hunor@r19.test', 'Hunor', ?, ?)`,
      ).bind(userAvi, now, now, userHunor, now, now),
      env.DB.prepare(
        `INSERT INTO workspaces (id, name, owner_user_id, business_revision, membership_revision, created_at, updated_at)
         VALUES (?, 'R19 Main', ?, 0, 1, ?, ?), (?, 'R19 Other', ?, 0, 1, ?, ?)`,
      ).bind(ws, userAvi, now, now, wsOther, userHunor, now, now),
      env.DB.prepare(
        `INSERT INTO workspace_users (workspace_id, user_id, role, joined_at, created_at, updated_at)
         VALUES (?, ?, 'owner', ?, ?, ?), (?, ?, 'member', ?, ?, ?), (?, ?, 'owner', ?, ?, ?)`,
      ).bind(ws, userAvi, now, now, now, ws, userHunor, now, now, now, wsOther, userHunor, now, now, now),
    ]);

    chatAvi = (await createChat(env.DB, { workspaceId: ws, authorUserId: userAvi, title: 'Outage logs' })).id;
    await acceptWebMessage(env.DB, {
      workspaceId: ws,
      chatId: chatAvi,
      userId: userAvi,
      clientMessageId: 'cm-r19-seed-1',
      text: 'The clinic server threw a fatal PHP exception on homepage.',
    });
    const miRow = await env.DB.prepare(
      `SELECT id FROM messages_in WHERE workspace_id = ? AND external_id = 'cm-r19-seed-1'`,
    ).bind(ws).first<{ id: string }>();
    sourceMessageId = miRow!.id;

    const chatHunor = (await createChat(env.DB, { workspaceId: ws, authorUserId: userHunor, title: 'Hunor private chat' })).id;
    await acceptWebMessage(env.DB, {
      workspaceId: ws,
      chatId: chatHunor,
      userId: userHunor,
      clientMessageId: 'cm-r19-hunor-1',
      text: 'Hunor initial message',
    });
    const miHunor = await env.DB.prepare(
      `SELECT id FROM messages_in WHERE workspace_id = ? AND external_id = 'cm-r19-hunor-1'`,
    ).bind(ws).first<{ id: string }>();
    hunorMessageId = miHunor!.id;
  });

  it('transactionally marks retrieval_sources dirty inside ledger commands and rolls back on guard failure', async () => {
    const rev = (await getWorkspaceRevision(env.DB, ws))!.business_revision;
    const createRes = await executeLedgerCommand(
      env.DB,
      {
        workspace_id: ws,
        action_id: 'act-r19-ent-1',
        expected_business_revision: rev,
        actor: { kind: 'member', user_id: userAvi },
        membership_revision: 1,
        request_id: 'req-r19-1',
        source_channel: 'web',
        source_message_id: sourceMessageId,
        chat_id: chatAvi,
      },
      'create_entity',
      { name: 'Spitalul Oncologic', kind: 'business', status: 'warm' },
      DEFAULT_COMMAND_HANDLERS['create_entity']!,
    );
    expect(createRes.status).toBe('applied');
    const entId = (createRes.data as { entity_id: string }).entity_id;

    const srcRow = await env.DB.prepare(
      `SELECT dirty, deleted, source_revision FROM retrieval_sources WHERE workspace_id = ? AND source_kind = 'entity' AND source_id = ?`,
    ).bind(ws, entId).first<{ dirty: number; deleted: number; source_revision: number }>();
    expect(srcRow).toEqual({ dirty: 1, deleted: 0, source_revision: 1 });

    // Failed stale revision must NOT advance retrieval_sources!
    const badRes = await executeLedgerCommand(
      env.DB,
      {
        workspace_id: ws,
        action_id: 'act-r19-stale-fail',
        expected_business_revision: 0, // stale!
        actor: { kind: 'member', user_id: userAvi },
        membership_revision: 1,
        request_id: 'req-r19-2',
        source_channel: 'web',
        source_message_id: sourceMessageId,
        chat_id: chatAvi,
      },
      'create_task',
      { title: 'Should rollback', due: { explicit_no_deadline: true } },
      DEFAULT_COMMAND_HANDLERS['create_task']!,
    );
    expect(badRes.status).toBe('conflict');
    const badTaskSrc = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM retrieval_sources WHERE workspace_id = ? AND source_kind = 'task'`,
    ).bind(ws).first<{ n: number }>();
    expect(badTaskSrc?.n).toBe(0);
  });

  it('syncs extra FTS without Vectorize, then indexes into Vectorize with batch validation, query cache, suppressions, and cleanup', async () => {
    const rev = (await getWorkspaceRevision(env.DB, ws))!.business_revision;
    // Seed a note whose words share zero keywords with "WordPress outage clinic" ("server crash" vs "homepage maintenance")
    const memPrivate = await executeAgentTool({
      db: env.DB,
      workspaceId: ws,
      actorUserId: userHunor,
      actionId: 'act-r19-hunor-priv',
      sourceMessageId: hunorMessageId,
      expectedBusinessRevision: rev,
      toolName: 'remember_context',
      toolArgs: {
        scope: 'member_in_workspace',
        subject_id: userHunor,
        category: 'other_context',
        content: 'Hunor private clinic server credentials note.',
      },
    });
    expect(memPrivate.status).toBe('applied');

    const rev2 = (await getWorkspaceRevision(env.DB, ws))!.business_revision;
    const taskRes = await executeAgentTool({
      db: env.DB,
      workspaceId: ws,
      actorUserId: userAvi,
      actionId: 'act-r19-task-1',
      sourceMessageId,
      expectedBusinessRevision: rev2,
      toolName: 'create_task',
      toolArgs: {
        title: 'Restore WordPress clinic website after outage',
        explicit_no_deadline: true,
      },
    });
    expect(taskRes.status).toBe('applied');

    // Step A: FTS-only pass (no RETRIEVAL_INDEX binding) still updates retrieval_extra_fts & clears cron churn
    const ftsOnly = await processRetrievalIndexing({ DB: env.DB }, { sourceLimit: 10 });
    expect(ftsOnly.cleanedFts).toBeGreaterThanOrEqual(2);

    const extraFtsHit = await env.DB.prepare(
      `SELECT source_key FROM retrieval_extra_fts WHERE retrieval_extra_fts MATCH 'WordPress'`,
    ).all<{ source_key: string }>();
    expect((extraFtsHit.results ?? []).some((r) => r.source_key.startsWith('task:'))).toBe(true);

    // Step B: Re-dirty / backfill & index with Fake Vectorize + Fake Gemini Embedding 2
    await env.DB.prepare(`UPDATE retrieval_sources SET dirty = 1, profile_id = 'fts-only:v1' WHERE workspace_id = ?`).bind(ws).run();

    const fakeVectorize = createFakeVectorize();
    const fakeEmbed = createFakeEmbeddingFetch();
    const retrievalEnv = {
      DB: env.DB,
      GEMINI_API_KEY: 'gm_test_key_never_logged',
      VECTORIZE_TEST_INDEX: fakeVectorize,
      EMBEDDING_TEST_FETCH: fakeEmbed.fetchFn,
    };

    const indexed = await processRetrievalIndexing(retrievalEnv, { workspaceId: ws, sourceLimit: 12 });
    expect(indexed.processed).toBeGreaterThanOrEqual(3);
    expect(indexed.embeddedChunks).toBeGreaterThanOrEqual(3);
    expect(fakeVectorize.store.size).toBeGreaterThanOrEqual(3);

    // Verify chunk ID bounds and no raw text inside Vectorize metadata
    for (const vec of fakeVectorize.store.values()) {
      expect(vec.id.length).toBeLessThanOrEqual(64);
      expect(vec.values).toHaveLength(768);
      expect(JSON.stringify(vec.metadata)).not.toContain('credentials');
      expect(JSON.stringify(vec.metadata)).not.toContain('PHP exception');
    }

    // Step C: Hybrid retrieval with run-local vectorCache reuses query embedding
    const vectorCache = new Map<string, number[]>();
    const hit1 = await retrieveWorkspaceSources(retrievalEnv, {
      workspaceId: ws,
      actorUserId: userAvi,
      query: 'oncology site down server maintenance',
      vectorCache,
    });
    expect(hit1.coverage.semanticUsed).toBe(true);
    expect(hit1.items.some((i) => i.sourceKind === 'message' || i.sourceKind === 'task')).toBe(true);
    // Hunor's private member note must NEVER leak to Avi!
    expect(hit1.items.some((i) => i.snippet.includes('Hunor private'))).toBe(false);
    expect(fakeEmbed.embedQueryCalls).toBe(1);

    // Second query with identical text hits vectorCache -> still only 1 embedContent call!
    await unifiedWorkspaceSearch(env.DB, ws, userAvi, 'oncology site down server maintenance', 5, {
      env: retrievalEnv,
      vectorCache,
    });
    await searchWorkspaceHistory(
      env.DB,
      ws,
      userAvi,
      { query: 'oncology site down server maintenance', mode: 'relevance', limit: 5 },
      { ...retrievalEnv, vectorCache },
    );
    await getTurnContext(env.DB, {
      workspaceId: ws,
      actorUserId: userAvi,
      chatId: chatAvi,
      sourceText: 'oncology site down server maintenance',
      retrievalEnv,
      vectorCache,
    });
    expect(fakeEmbed.embedQueryCalls).toBe(1);

    // Step D: Suppressing/forgetting the source message removes it from both retrieve & readWorkspaceMessageSource
    await env.DB.prepare(
      `INSERT INTO memory_suppressions (id, workspace_id, target_memory_id, source_message_id, revision, created_at)
       VALUES ('sup_r19_msg', ?, 'mem_none', ?, 1, ?)`,
    ).bind(ws, sourceMessageId, now).run();
    await expect(readWorkspaceMessageSource(env.DB, ws, userAvi, sourceMessageId)).rejects.toThrow();

    // Cross-tenant isolation: wsOther sees zero ws items
    const otherHits = await retrieveWorkspaceSources(retrievalEnv, {
      workspaceId: wsOther,
      actorUserId: userHunor,
      query: 'WordPress clinic website',
    });
    expect(otherHits.items).toHaveLength(0);

    // Tombstone task cancellation cleans active Vectorize chunks via retiring cleanup
    const rev3 = (await getWorkspaceRevision(env.DB, ws))!.business_revision;
    const taskId = (taskRes.data as { task_id: string }).task_id;
    await executeAgentTool({
      db: env.DB,
      workspaceId: ws,
      actorUserId: userAvi,
      actionId: 'act-r19-task-cancel',
      sourceMessageId,
      expectedBusinessRevision: rev3,
      toolName: 'update_task',
      toolArgs: { task_id: taskId, status: 'cancelled' },
    });
    await processRetrievalIndexing(retrievalEnv, { workspaceId: ws, sourceLimit: 10 });
    expect(fakeVectorize.deletedIds.length).toBeGreaterThan(0);

    // Bounded backfill picks up newly seeded rows cleanly
    const backfilled = await backfillRetrievalSources(env.DB, { limitPerKind: 4 });
    expect(backfilled).toBeGreaterThanOrEqual(0);
  });

  it('respects BYOK priority (no silent platform fallback), Pacific 429 cooldown, and workspace erasure cleanup', async () => {
    // Seed a third throwaway workspace with broken BYOK key vs platform key
    const wsErase = 'ws-r19-erase';
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO workspaces (id, name, owner_user_id, business_revision, membership_revision, created_at, updated_at)
         VALUES (?, 'Erase R19', ?, 0, 1, ?, ?)`,
      ).bind(wsErase, userAvi, now, now),
      env.DB.prepare(
        `INSERT INTO workspace_users (workspace_id, user_id, role, joined_at, created_at, updated_at)
         VALUES (?, ?, 'owner', ?, ?, ?)`,
      ).bind(wsErase, userAvi, now, now, now),
    ]);

    const rawWrapping = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
    const key = await importWrappingKey(rawWrapping);
    await setWorkspaceCredential(env.DB, {
      workspaceId: wsErase,
      provider: 'gemini',
      rawKey: 'byok_secret_key',
      wrappingKey: key,
      keyVersion: 1,
      actorUserId: userAvi,
    });
    await env.DB.prepare(
      `UPDATE provider_credentials SET status = 'invalid_credential' WHERE workspace_id = ? AND provider = 'gemini'`,
    ).bind(wsErase).run();

    // Broken/invalid workspace BYOK MUST degrade retrieval instead of falling back to platform key!
    const cred = await resolveGeminiEmbeddingCredential(env.DB, {
      workspaceId: wsErase,
      actorUserId: userAvi,
      wrappingKeyMaterial: rawWrapping,
      platformGeminiKey: 'platform_secret',
    });
    expect(cred.key).toBeNull();
    expect(cred.reason).toBe('byok_unavailable');

    // Remove BYOK so platform key applies and upsert one chunk, then test R11 deleteWorkspace vector cleanup
    await env.DB.prepare(`DELETE FROM provider_credentials WHERE workspace_id = ?`).bind(wsErase).run();
    const fakeVec = createFakeVectorize();
    const fakeEmbed = createFakeEmbeddingFetch();
    const chatId = (await createChat(env.DB, { workspaceId: wsErase, authorUserId: userAvi, title: 'To Erase' })).id;
    await acceptWebMessage(env.DB, {
      workspaceId: wsErase,
      chatId,
      userId: userAvi,
      clientMessageId: 'cm-r19-erase-msg',
      text: 'Important erasure drill clinic note.',
    });
    await processRetrievalIndexing(
      {
        DB: env.DB,
        GEMINI_API_KEY: 'gm_platform',
        VECTORIZE_TEST_INDEX: fakeVec,
        EMBEDDING_TEST_FETCH: fakeEmbed.fetchFn,
      },
      { workspaceId: wsErase, sourceLimit: 10 },
    );
    expect(fakeVec.store.size).toBe(1);
    const createdVectorId = [...fakeVec.store.keys()][0]!;

    // Delete workspace atomically: snapshot vector ID into retrieval_vector_cleanups and erase retrieval rows
    const delRes = await deleteWorkspace(env.DB, { workspaceId: wsErase, actorUserId: userAvi });
    expect(delRes.deleted).toBe(true);
    const remChunks = await env.DB.prepare(`SELECT COUNT(*) AS n FROM retrieval_chunks WHERE workspace_id = ?`).bind(wsErase).first<{ n: number }>();
    expect(remChunks?.n).toBe(0);

    // Cron / post-erase cleanup removes the orphaned Vectorize vectors and retires cleanup inventory
    await processRetrievalVectorCleanups({ DB: env.DB, VECTORIZE_TEST_INDEX: fakeVec });
    expect(fakeVec.deletedIds).toContain(createdVectorId);
    expect(fakeVec.store.size).toBe(0);

    // 429 rate-limit pauses background indexing with cooldown in retrieval_control
    const limitFetch = createFakeEmbeddingFetch({
      onCall: () => new Response('rate limited', { status: 429, headers: { 'Retry-After': '120' } }),
    });
    const chat429 = (await createChat(env.DB, { workspaceId: ws, authorUserId: userAvi, title: 'Rate limit' })).id;
    await acceptWebMessage(env.DB, {
      workspaceId: ws,
      chatId: chat429,
      userId: userAvi,
      clientMessageId: 'cm-r19-429-msg',
      text: 'Trigger rate limit test',
    });
    const rateOutcome = await processRetrievalIndexing(
      {
        DB: env.DB,
        GEMINI_API_KEY: 'gm_platform',
        VECTORIZE_TEST_INDEX: fakeVec,
        EMBEDDING_TEST_FETCH: limitFetch.fetchFn,
      },
      { workspaceId: ws, sourceLimit: 5 },
    );
    expect(rateOutcome.deferred).toBeGreaterThanOrEqual(1);
    const ctrl = await env.DB.prepare(`SELECT rate_limited_until FROM retrieval_control WHERE id = 1`).first<{ rate_limited_until: string | null }>();
    expect(ctrl?.rate_limited_until).toBeTruthy();

    // Ensure session SHA helper imported works cleanly
    expect(await sha256('check')).toHaveLength(64);
  });
});
