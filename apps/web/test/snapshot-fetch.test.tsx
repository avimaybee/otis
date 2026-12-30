/** @vitest-environment happy-dom */
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as React from 'react';
import { fetchChatSnapshot, type ChatPrimary } from '../src/api/snapshot.js';
import { ApiError, api } from '../src/api/client.js';
import * as stream from '../src/hooks/useActivityStream.js';
import { mountRoute } from './route.js';
import type { Chat, ChatMessage } from '@otis/contracts';

vi.mock('idb-keyval', () => {
  const store = new Map<string, unknown>();
  return {
    get: vi.fn(async (key: string) => store.get(key)),
    set: vi.fn(async (key: string, value: unknown) => {
      store.set(key, value);
    }),
    update: vi.fn(async (key: string, updater: (old: unknown) => unknown) => {
      store.set(key, updater(store.get(key)));
    }),
    del: vi.fn(async (key: string) => {
      store.delete(key);
    }),
    __store: store,
  };
});

vi.mock('virtual:pwa-register/react', () => ({
  useRegisterSW: vi.fn(() => ({
    needRefresh: [false, vi.fn()],
    offlineReady: [false, vi.fn()],
    updateServiceWorker: vi.fn(),
  })),
}));

// @ts-expect-error React act flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => vi.restoreAllMocks());

const WS = 'ws_snap';
const CHAT = 'chat_snap';

function message(id: string, sequence: number, runId: string | null = null) {
  return {
    id, workspace_id: WS, chat_id: CHAT, author_user_id: 'usr_1', author_kind: 'member',
    channel: 'web', inbound_message_id: null, client_message_id: null, media_id: null,
    run_id: runId, sequence, created_at: '2026-10-02T10:00:00.000Z', updated_at: '2026-10-02T10:00:00.000Z',
    content_text: `note ${id}`,
  } as never;
}

function legacyFallback() {
  vi.spyOn(api, 'chatSnapshot').mockRejectedValue(
    new ApiError(404, 'not_found', 'API endpoint not found.'),
  );
}

function primary() {
  legacyFallback();
  vi.spyOn(api, 'getChat').mockResolvedValue({ chat: { id: CHAT, title: 'Snap' } } as never);
  vi.spyOn(api, 'listMessages').mockResolvedValue({
    chat_id: CHAT,
    messages: [message('m1', 1, 'run_1'), message('m2', 2)],
    next_before_sequence: null,
  } as never);
}

describe('fetchChatSnapshot single-roundtrip /snapshot endpoint', () => {
  it('calls onPrimary, merges runs/activities/clarifications, and skips legacy endpoints', async () => {
    const getChat = vi.spyOn(api, 'getChat');
    const listMessages = vi.spyOn(api, 'listMessages');
    const activity = vi.spyOn(api, 'activity');
    const clarifications = vi.spyOn(api, 'clarifications');
    const runs = vi.spyOn(api, 'runs');
    const runDetail = {
      run: { id: 'run_1', status: 'succeeded' },
      status: 'succeeded',
      steps: [],
      actions: [],
      sources: [],
      activities: [{ id: 'a_run', cursor: 2, workspace_id: WS, chat_id: CHAT, run_id: 'run_1', type: 'step_finished', payload: {}, schema_version: 1, created_at: '2026-10-02T10:00:01.000Z' }],
      pending_clarification: null,
    };
    vi.spyOn(api, 'chatSnapshot').mockResolvedValue({
      detail: { chat: { id: CHAT, title: 'Snap' } },
      messages: [message('m1', 1, 'run_1'), message('m2', 2)],
      next_before_sequence: null,
      runs: [runDetail],
      activities: [{ id: 'a_top', cursor: 1, workspace_id: WS, chat_id: CHAT, run_id: 'run_1', type: 'step_started', payload: {}, schema_version: 1, created_at: '2026-10-02T10:00:00.000Z' }],
      latest_cursor: 2,
      clarifications: [{ id: 'q_snap' }],
    } as never);

    const seen: ChatPrimary[] = [];
    const full = await fetchChatSnapshot(WS, CHAT, undefined, (staged) => { seen.push(staged); });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.messages.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(full.runs['run_1']).toBeDefined();
    expect(full.activities.map((a) => a.id)).toEqual(['a_top', 'a_run']);
    expect(full.questions.map((q) => q.id)).toEqual(['q_snap']);
    expect(full.cursor).toBe(2);
    expect(full.questionsFailed).toBe(false);
    expect(getChat).not.toHaveBeenCalled();
    expect(listMessages).not.toHaveBeenCalled();
    expect(activity).not.toHaveBeenCalled();
    expect(clarifications).not.toHaveBeenCalled();
    expect(runs).not.toHaveBeenCalled();
  });

  it('propagates 401/403 from /snapshot without falling back', async () => {
    const getChat = vi.spyOn(api, 'getChat');
    const auth = new ApiError(401, 'unauthorized', 'Session expired.');
    vi.spyOn(api, 'chatSnapshot').mockRejectedValue(auth);
    await expect(fetchChatSnapshot(WS, CHAT)).rejects.toBe(auth);
    expect(getChat).not.toHaveBeenCalled();

    const forbidden = new ApiError(403, 'forbidden', 'No longer a member.');
    vi.spyOn(api, 'chatSnapshot').mockRejectedValue(forbidden);
    await expect(fetchChatSnapshot(WS, CHAT)).rejects.toBe(forbidden);
    expect(getChat).not.toHaveBeenCalled();
  });

  it('propagates genuine deleted-chat 404 from /snapshot without falling back', async () => {
    const getChat = vi.spyOn(api, 'getChat');
    const notFound = new ApiError(404, 'not_found', 'Chat not found in this workspace.');
    vi.spyOn(api, 'chatSnapshot').mockRejectedValue(notFound);
    await expect(fetchChatSnapshot(WS, CHAT)).rejects.toBe(notFound);
    expect(getChat).not.toHaveBeenCalled();
  });

  it('rejects with signal.reason on abort without calling onPrimary', async () => {
    const controller = new AbortController();
    vi.spyOn(api, 'chatSnapshot').mockImplementation(
      () => new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(new Error('network abort')))),
    );
    const onPrimary = vi.fn();
    const pending = fetchChatSnapshot(WS, CHAT, controller.signal, onPrimary);
    controller.abort();
    await expect(pending).rejects.toBe(controller.signal.reason);
    expect(onPrimary).not.toHaveBeenCalled();
  });
});

describe('fetchChatSnapshot cancellation', () => {
  it('threads the abort signal into every disposable snapshot read', async () => {
    primary();
    const signal = new AbortController().signal;
    const activity = vi.spyOn(api, 'activity').mockResolvedValue({ activities: [], latest_cursor: 0 } as never);
    const clarifications = vi.spyOn(api, 'clarifications').mockResolvedValue({ clarifications: [] });
    const getChat = vi.spyOn(api, 'getChat');
    const listMessages = vi.spyOn(api, 'listMessages');
    await fetchChatSnapshot(WS, CHAT, signal);
    expect(getChat).toHaveBeenCalledWith(WS, CHAT, signal);
    expect(listMessages).toHaveBeenCalledWith(WS, CHAT, null, signal);
    expect(activity).toHaveBeenCalledWith(WS, CHAT, 0, signal);
    expect(clarifications).toHaveBeenCalledWith(WS, CHAT, signal);
  });

  it('propagates cancellation so navigation drops the in-flight fetch', async () => {
    primary();
    const controller = new AbortController();
    vi.spyOn(api, 'activity').mockImplementation(
      () => new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(controller.signal.reason))),
    );
    vi.spyOn(api, 'clarifications').mockResolvedValue({ clarifications: [] });
    const pending = fetchChatSnapshot(WS, CHAT, controller.signal);
    controller.abort();
    await expect(pending).rejects.toBe(controller.signal.reason);
  });

  it('degrades to a detail-less transcript when the run batch fails', async () => {
    primary();
    vi.spyOn(api, 'activity').mockResolvedValue({ activities: [], latest_cursor: 3 } as never);
    vi.spyOn(api, 'clarifications').mockResolvedValue({ clarifications: [] });
    vi.spyOn(api, 'runs').mockRejectedValue(new Error('boom'));

    const full = await fetchChatSnapshot(WS, CHAT);
    expect(full.messages.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(full.runs).toEqual({});
    expect(full.cursor).toBe(3);
  });
});

describe('fetchChatSnapshot authorization failures', () => {
  it('rejects when activity fails with 401 instead of reporting an empty transcript', async () => {
    primary();
    const auth = new ApiError(401, 'unauthorized', 'Session expired.');
    vi.spyOn(api, 'activity').mockRejectedValue(auth);
    vi.spyOn(api, 'clarifications').mockResolvedValue({ clarifications: [] });
    const onPrimary = vi.fn();
    await expect(fetchChatSnapshot(WS, CHAT, undefined, onPrimary)).rejects.toBe(auth);
    // The primary still painted before the failure surfaced.
    expect(onPrimary).toHaveBeenCalledTimes(1);
  });

  it('rejects when clarifications fail with 403 instead of hiding the denial', async () => {
    primary();
    const forbidden = new ApiError(403, 'forbidden', 'No longer a member.');
    vi.spyOn(api, 'activity').mockResolvedValue({ activities: [], latest_cursor: 0 } as never);
    vi.spyOn(api, 'clarifications').mockRejectedValue(forbidden);
    await expect(fetchChatSnapshot(WS, CHAT)).rejects.toBe(forbidden);
  });

  it('rejects when the runs batch fails with 401 instead of silently dropping run state', async () => {
    primary();
    const auth = new ApiError(401, 'unauthorized', 'Session expired.');
    vi.spyOn(api, 'activity').mockResolvedValue({ activities: [], latest_cursor: 3 } as never);
    vi.spyOn(api, 'clarifications').mockResolvedValue({ clarifications: [] });
    vi.spyOn(api, 'runs').mockRejectedValue(auth);
    await expect(fetchChatSnapshot(WS, CHAT)).rejects.toBe(auth);
  });

  it('still degrades ordinary metadata outages: 503 runs and 500 activity stay non-fatal', async () => {
    primary();
    vi.spyOn(api, 'activity').mockRejectedValue(new ApiError(500, 'internal_server_error', 'Outage.'));
    vi.spyOn(api, 'clarifications').mockResolvedValue({ clarifications: [] });
    vi.spyOn(api, 'runs').mockRejectedValue(new ApiError(503, 'unavailable', 'Passing outage.'));

    const full = await fetchChatSnapshot(WS, CHAT);
    expect(full.messages.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(full.activities).toEqual([]);
    expect(full.runs).toEqual({});
  });
});

describe('fetchChatSnapshot concurrent reads', () => {
  it('starts secondary reads alongside the primary instead of waterfalling', async () => {
    legacyFallback();
    let releasePrimary!: () => void;
    const gate = new Promise<void>((resolve) => { releasePrimary = resolve; });
    vi.spyOn(api, 'getChat').mockImplementation(() => gate.then(() => ({ chat: { id: CHAT, title: 'Snap' } } as never)));
    vi.spyOn(api, 'listMessages').mockResolvedValue({
      chat_id: CHAT,
      messages: [message('m1', 1, 'run_1')],
      next_before_sequence: null,
    } as never);
    const activity = vi.spyOn(api, 'activity').mockResolvedValue({ activities: [], latest_cursor: 0 } as never);
    const clarifications = vi.spyOn(api, 'clarifications').mockResolvedValue({ clarifications: [] });
    vi.spyOn(api, 'runs').mockResolvedValue({ runs: [] });

    const pending = fetchChatSnapshot(WS, CHAT);
    // The primary is still gated, yet both secondary reads are already issued.
    await vi.waitFor(() => {
      expect(activity).toHaveBeenCalledWith(WS, CHAT, 0, undefined);
      expect(clarifications).toHaveBeenCalledWith(WS, CHAT, undefined);
    });
    releasePrimary();
    const full = await pending;
    expect(full.messages.map((m) => m.id)).toEqual(['m1']);
  });

  it('still settles issued secondary reads when the primary fails', async () => {
    legacyFallback();
    vi.spyOn(api, 'getChat').mockRejectedValue(new Error('nope'));
    vi.spyOn(api, 'listMessages').mockResolvedValue({
      chat_id: CHAT,
      messages: [],
      next_before_sequence: null,
    } as never);
    vi.spyOn(api, 'activity').mockResolvedValue({ activities: [], latest_cursor: 0 } as never);
    vi.spyOn(api, 'clarifications').mockResolvedValue({ clarifications: [] });
    await expect(fetchChatSnapshot(WS, CHAT)).rejects.toThrow('nope');
  });
});

describe('fetchChatSnapshot question-read failure', () => {
  it('marks a failed question list instead of reporting an authoritative empty one', async () => {
    primary();
    vi.spyOn(api, 'activity').mockResolvedValue({ activities: [], latest_cursor: 0 } as never);
    vi.spyOn(api, 'clarifications').mockRejectedValue(new ApiError(503, 'unavailable', 'Passing outage.'));
    vi.spyOn(api, 'runs').mockResolvedValue({ runs: [] });

    const seen: ChatPrimary[] = [];
    const full = await fetchChatSnapshot(WS, CHAT, undefined, (staged) => { seen.push(staged); });
    expect(full.questions).toEqual([]);
    expect(full.questionsFailed).toBe(true);
  });

  it('leaves the flag clear when the question list reads successfully', async () => {
    primary();
    vi.spyOn(api, 'activity').mockResolvedValue({ activities: [], latest_cursor: 0 } as never);
    vi.spyOn(api, 'clarifications').mockResolvedValue({ clarifications: [{ id: 'q1' }] as never });
    vi.spyOn(api, 'runs').mockResolvedValue({ runs: [] });

    const full = await fetchChatSnapshot(WS, CHAT);
    expect(full.questions.map((question) => question.id)).toEqual(['q1']);
    expect(full.questionsFailed).toBe(false);
  });
});

describe('fetchChatSnapshot staged primary', () => {
  it('calls onPrimary with the primary transcript before secondary metadata resolves', async () => {
    primary();
    let releaseSecondary!: () => void;
    const gate = new Promise<void>((resolve) => { releaseSecondary = resolve; });
    vi.spyOn(api, 'activity').mockImplementation(() => gate.then(() => ({ activities: [], latest_cursor: 3 } as never)));
    vi.spyOn(api, 'clarifications').mockResolvedValue({ clarifications: [] });
    vi.spyOn(api, 'runs').mockResolvedValue({ runs: [] });

    const seen: ChatPrimary[] = [];
    const pending = fetchChatSnapshot(WS, CHAT, undefined, (staged) => { seen.push(staged); });
    await vi.waitFor(() => expect(seen.length).toBe(1));
    expect(seen[0]!.messages.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(seen[0]!.detail).toEqual({ chat: { id: CHAT, title: 'Snap' } });
    releaseSecondary();
    const full = await pending;
    expect(full.messages.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(full.cursor).toBe(3);
  });

  it('degrades secondary metadata failure to the primary transcript instead of sinking the snapshot', async () => {
    primary();
    vi.spyOn(api, 'activity').mockRejectedValue(new Error('boom'));
    vi.spyOn(api, 'clarifications').mockResolvedValue({ clarifications: [{ id: 'q1' }] as never });
    vi.spyOn(api, 'runs').mockResolvedValue({ runs: [] });

    const seen: ChatPrimary[] = [];
    const full = await fetchChatSnapshot(WS, CHAT, undefined, (staged) => { seen.push(staged); });
    expect(seen.length).toBe(1);
    expect(full.messages.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(full.activities).toEqual([]);
    expect(full.questions.map((question) => question.id)).toEqual(['q1']);
    expect(full.cursor).toBe(0);
  });

  it('still rejects when the primary transcript itself fails, without calling onPrimary', async () => {
    legacyFallback();
    vi.spyOn(api, 'getChat').mockRejectedValue(new Error('nope'));
    vi.spyOn(api, 'listMessages').mockResolvedValue({
      chat_id: CHAT,
      messages: [],
      next_before_sequence: null,
    } as never);
    vi.spyOn(api, 'activity').mockResolvedValue({ activities: [], latest_cursor: 0 } as never);
    vi.spyOn(api, 'clarifications').mockResolvedValue({ clarifications: [] });
    const onPrimary = vi.fn();
    await expect(fetchChatSnapshot(WS, CHAT, undefined, onPrimary)).rejects.toThrow('nope');
    expect(onPrimary).not.toHaveBeenCalled();
  });

  it('never calls onPrimary after abort', async () => {
    legacyFallback();
    const controller = new AbortController();
    vi.spyOn(api, 'getChat').mockImplementation(
      () => new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(controller.signal.reason))),
    );
    vi.spyOn(api, 'listMessages').mockResolvedValue({
      chat_id: CHAT,
      messages: [],
      next_before_sequence: null,
    } as never);
    const onPrimary = vi.fn();
    const pending = fetchChatSnapshot(WS, CHAT, controller.signal, onPrimary);
    controller.abort();
    await expect(pending).rejects.toBe(controller.signal.reason);
    expect(onPrimary).not.toHaveBeenCalled();
  });
});

describe('staged primary paint', () => {
  const STAGE_WS = 'ws_stage';
  const STAGE_USER = 'usr_stage';

  function stageMocks(releaseSecondary: () => void, gate: Promise<void>) {
    legacyFallback();
    const chat = {
      id: 'chat_A',
      workspace_id: STAGE_WS,
      title: 'Alpha',
      author_user_id: STAGE_USER,
      author_display_name: 'Avi',
      model_override: null,
      is_archived: false,
      activity_cursor: 1,
      created_at: '2026-10-03T12:00:00.000Z',
      updated_at: '2026-10-03T12:00:00.000Z',
      last_activity_at: '2026-10-03T12:00:00.000Z',
    } as Chat;
    const note = {
      id: 'm1',
      workspace_id: STAGE_WS,
      chat_id: 'chat_A',
      author_user_id: STAGE_USER,
      author_display_name: 'Avi',
      author_kind: 'member',
      channel: 'web',
      inbound_message_id: 'in_m1',
      client_message_id: null,
      content_text: 'Alpha note',
      media_id: null,
      run_id: null,
      sequence: 1,
      created_at: '2026-10-03T12:00:00.000Z',
      updated_at: '2026-10-03T12:00:00.000Z',
    } as ChatMessage;
    vi.spyOn(api, 'listChats').mockImplementation(async () => ({ chats: [chat] }));
    vi.spyOn(api, 'commands').mockResolvedValue({ surface: 'web', commands: [] });
    vi.spyOn(api, 'models').mockResolvedValue({
      models: [],
      current_command_key: 'mimo-25',
      default_command_key: 'mimo-25',
    } as never);
    vi.spyOn(api, 'getChat').mockImplementation(async () => ({ chat, is_author: true }));
    vi.spyOn(api, 'listMessages').mockImplementation(async () => ({
      chat_id: 'chat_A',
      messages: [note],
      next_before_sequence: null,
    }));
    // Secondary metadata stays in flight while the primary paints.
    vi.spyOn(api, 'activity').mockImplementation(() => gate.then(() => ({ activities: [], latest_cursor: 0 } as never)));
    vi.spyOn(api, 'clarifications').mockResolvedValue({ clarifications: [] });
    vi.spyOn(stream, 'subscribeToActivity').mockReturnValue({ close: vi.fn() });
    return { releaseSecondary };
  }

  it('paints the transcript from the primary before secondary metadata resolves', async () => {
    let releaseSecondary!: () => void;
    const gate = new Promise<void>((resolve) => { releaseSecondary = resolve; });
    stageMocks(releaseSecondary, gate);
    const view = await mountRoute(`/?workspace=${STAGE_WS}&chat=chat_A`, {
      userId: STAGE_USER,
      workspaces: [{ id: STAGE_WS, name: 'Kerning' }],
      members: { [STAGE_USER]: 'Avi' },
    });
    try {
      // The secondary batch is still gated, yet the primary transcript is
      // already painted: no endless opening spinner for the slow tail.
      const bubbles = () => Array.from(view.host.querySelectorAll('.otis-turn__bubble'));
      expect(bubbles().filter((node) => node.textContent === 'Alpha note')).toHaveLength(1);
      expect(view.host.textContent).not.toContain('Opening conversation…');
      releaseSecondary();
      await React.act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(bubbles().filter((node) => node.textContent === 'Alpha note')).toHaveLength(1);
    } finally {
      releaseSecondary();
      await view.unmount();
    }
  });

  it('opens the live subscription off the staged transcript without waiting for metadata', async () => {
    let releaseSecondary!: () => void;
    const gate = new Promise<void>((resolve) => { releaseSecondary = resolve; });
    stageMocks(releaseSecondary, gate);
    const subscribe = vi.spyOn(stream, 'subscribeToActivity');
    const view = await mountRoute(`/?workspace=${STAGE_WS}&chat=chat_A`, {
      userId: STAGE_USER,
      workspaces: [{ id: STAGE_WS, name: 'Kerning' }],
      members: { [STAGE_USER]: 'Avi' },
    });
    try {
      // The primary painted while secondary metadata is still gated…
      await vi.waitFor(() => expect(view.host.textContent).toContain('Alpha note'));
      // …and the live stream is already open from cursor 0 instead of
      // waiting on the unrelated metadata tail.
      await vi.waitFor(() => expect(subscribe).toHaveBeenCalled());
      const url = String(subscribe.mock.calls[0]?.[0] ?? '');
      expect(url).toContain('chat_A');
      expect(url).toContain('after=0');
      releaseSecondary();
      await React.act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(view.host.textContent).toContain('Alpha note');
    } finally {
      releaseSecondary();
      await view.unmount();
    }
  });

  it('parks only the workspace when secondary metadata is forbidden (403)', async () => {
    let releaseSecondary!: () => void;
    const gate = new Promise<void>((resolve) => { releaseSecondary = resolve; });
    stageMocks(releaseSecondary, gate);
    // Membership revoked mid-view: the question read denies the workspace.
    vi.spyOn(api, 'clarifications').mockRejectedValue(new ApiError(403, 'forbidden', 'No longer a member.'));
    const view = await mountRoute(`/?workspace=${STAGE_WS}&chat=chat_A`, {
      userId: STAGE_USER,
      workspaces: [{ id: STAGE_WS, name: 'Kerning' }],
      members: { [STAGE_USER]: 'Avi' },
    });
    try {
      releaseSecondary();
      // Workspace-scoped loss parks this workspace with its unsent work kept;
      // it never becomes a user-wide sign-out.
      await vi.waitFor(() => expect(view.host.textContent).toContain('Workspace unavailable'));
      expect(view.host.textContent).toContain('unsent work are kept');
      expect(view.host.textContent).not.toContain('Alpha note');
    } finally {
      await view.unmount();
    }
  });
});
