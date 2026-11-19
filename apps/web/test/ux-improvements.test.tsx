/** @vitest-environment happy-dom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { axe } from 'vitest-axe';
import * as matchers from 'vitest-axe/matchers';
import { DetailPane } from '../src/components/DetailPane.js';
import { SettingsPane } from '../src/components/SettingsPane.js';
import { SourcePane } from '../src/components/SourcePane.js';
import { TelegramConnection } from '../src/components/TelegramConnection.js';
import { Transcript } from '../src/components/Transcript.js';
import { UnifiedSearchDialog } from '../src/components/UnifiedSearchDialog.js';
import { api } from '../src/api/client.js';
import { TestQueryProvider } from './query.js';

expect.extend(matchers);
// @ts-expect-error React act flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const disposers: (() => Promise<void>)[] = [];
const axeRules = { rules: { 'color-contrast': { enabled: false } } };

const settle = async (ms = 25) =>
  React.act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

async function mount(element: React.ReactElement) {
  const host = document.createElement('main');
  document.body.append(host);
  const root = createRoot(host);
  await React.act(async () => root.render(<TestQueryProvider>{element}</TestQueryProvider>));
  await settle();
  const dispose = async () => {
    await React.act(async () => root.unmount());
    host.remove();
  };
  disposers.push(dispose);
  return { host, dispose };
}

describe('Batch 1 UX & reliability fixes', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(async () => {
    while (disposers.length) {
      await disposers.pop()!();
    }
    document.body.innerHTML = '';
  });

  it('UnifiedSearchDialog shows real error + Retry instead of false empty state, and renders partial warnings', async () => {
    const spy = vi
      .spyOn(api, 'unifiedSearch')
      .mockRejectedValueOnce(new Error('Search index temporarily busy'))
      .mockResolvedValueOnce({
        query: 'clinic',
        categories: {
          entities: [{ id: 'ent_1', category: 'entity', title: 'Spitalul Oncologic' }],
          notes: [],
          quotes: [],
          tasks: [],
          files: [],
          chats: [],
        },
        total_matches: 1,
        returned_count: 1,
        count_kind: 'returned',
        partial: true,
        failed_categories: ['chats'],
      });

    const { host } = await mount(
      <UnifiedSearchDialog open={true} onClose={() => {}} workspaceId="ws-1" />,
    );

    const searchInput = host.querySelector('input[type="search"]') as HTMLInputElement;
    expect(searchInput).toBeTruthy();

    await React.act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(searchInput, 'clinic');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await settle(240);

    expect(spy).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('Search index temporarily busy');
    expect(host.textContent).not.toContain('No results found');

    const retryBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Retry'));
    expect(retryBtn).toBeTruthy();
    await React.act(async () => retryBtn!.click());
    await settle(240);

    expect(spy).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('Spitalul Oncologic');
    expect(host.textContent).toContain('Some categories could not be searched right now');
    expect(await axe(host, axeRules)).toHaveNoViolations();
  });

  it('SourcePane forwards source message_id when opening source conversation', async () => {
    vi.spyOn(api, 'memorySource').mockResolvedValue({
      memory: {
        id: 'mem_1',
        scope: 'workspace',
        subject_id: null,
        category: 'other_context',
        content: 'Clinic prefers email follow-up',
        observed_at: '2026-11-17T08:00:00Z',
        provenance: 'stated',
        source_event_id: 'evt_1',
        source_message_id: 'min_1',
      },
      source: {
        message_id: 'msg_exact_99',
        chat_id: 'chat_src_1',
        author_name: 'Avi',
        text: 'Clinic prefers email follow-up',
        created_at: '2026-11-17T08:00:00Z',
        channel: 'web',
      },
    });

    const onOpenChat = vi.fn();
    const { host } = await mount(
      <SourcePane workspaceId="ws-1" memoryId="mem_1" onClose={() => {}} onAccessLost={() => {}} onOpenChat={onOpenChat} />,
    );

    const openBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Open source conversation'));
    expect(openBtn).toBeTruthy();
    await React.act(async () => openBtn!.click());
    expect(onOpenChat).toHaveBeenCalledWith('chat_src_1', 'msg_exact_99');
  });

  it('Transcript renders quiet empty-chat starter pills, highlights target messages, and exposes data-message-id', async () => {
    const onPrefillStarter = vi.fn();
    const { host, dispose } = await mount(
      <Transcript
        messages={[]}
        members={{}}
        currentUserId="u1"
        steps={[]}
        onInspectAction={() => {}}
        onPrefillStarter={onPrefillStarter}
      />,
    );

    const starterButtons = host.querySelectorAll('.otis-empty__starters button');
    expect(starterButtons).toHaveLength(3);
    await React.act(async () => (starterButtons[1] as HTMLButtonElement).click());
    expect(onPrefillStarter).toHaveBeenCalledWith('What needs attention?');
    await dispose();

    const { host: msgHost } = await mount(
      <Transcript
        messages={[
          {
            id: 'msg_target_42',
            workspace_id: 'ws-1',
            chat_id: 'c1',
            author_user_id: 'u1',
            author_kind: 'member',
            channel: 'web',
            content_text: 'Highlighted message',
            sequence: 1,
            created_at: '2026-11-17T09:00:00Z',
            updated_at: '2026-11-17T09:00:00Z',
          },
        ]}
        members={{ u1: 'Avi' }}
        currentUserId="u1"
        steps={[]}
        highlightMessageId="msg_target_42"
        onInspectAction={() => {}}
      />,
    );

    const highlighted = msgHost.querySelector('[data-message-id="msg_target_42"]');
    expect(highlighted).toBeTruthy();
    expect(highlighted?.classList.contains('otis-turn--highlighted')).toBe(true);
  });

  it('TelegramConnection reports clipboard copy rejection honestly instead of claiming Link copied!', async () => {
    vi.spyOn(api, 'telegramConnection').mockResolvedValue({
      available: true,
      state: 'disconnected',
      bot_username: 'test_otis_bot',
      routing_workspace: null,
      connections: [],
    } as never);
    vi.spyOn(api, 'issueTelegramLink').mockResolvedValue({
      deep_link: 'https://t.me/test_otis_bot?start=abc',
      expires_at: new Date(Date.now() + 600_000).toISOString(),
    });
    vi.stubGlobal('navigator', {
      clipboard: { writeText: vi.fn().mockRejectedValue(new Error('Permission denied')) },
    });

    const { host } = await mount(<TelegramConnection workspaceId="ws-1" workspaceName="Kerning" />);
    const connectBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Connect Telegram'));
    expect(connectBtn).toBeTruthy();
    await React.act(async () => connectBtn!.click());
    await settle();

    const copyBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('Copy link'));
    expect(copyBtn).toBeTruthy();
    await React.act(async () => copyBtn!.click());
    await settle();

    expect(host.textContent).not.toContain('Link copied!');
    expect(host.textContent).toContain('Could not copy link automatically');
  });

  it('DetailPane handles clipboard rejection cleanly and SettingsPane surfaces & clears workspace BYOK override', async () => {
    vi.spyOn(api, 'action').mockResolvedValue({
      action: {
        action_id: 'act_d1',
        command_name: 'draft_message',
        result_status: 'applied',
        committed_revision: 1,
        summary: 'Draft ready',
        created_at: '2026-11-17T08:00:00Z',
        chat_id: 'c1',
        run_id: null,
        undo: { available: false },
        events: [
          {
            id: 'ev_1',
            kind: 'draft_created',
            payload: { draft_id: 'd1', channel: 'whatsapp', content_text: 'Hello clinic' },
            created_at: '2026-11-17T08:00:00Z',
          },
        ],
        source: null,
      },
    } as never);
    vi.spyOn(api, 'undoPreview').mockResolvedValue({
      preview: {
        mode: 'from_here',
        expected_revision: 1,
        selected_action_ids: ['act_d1'],
        dependencies: [],
      },
    } as never);
    const writeText = vi.fn().mockRejectedValue(new Error('Clipboard unavailable'));
    vi.stubGlobal('navigator', {
      clipboard: { writeText },
    });

    const { host: detailHost, dispose: disposeDetail } = await mount(
      <DetailPane workspaceId="ws-1" chatId="c1" actionId="act_d1" onClose={() => {}} onUndone={() => {}} />,
    );
    const copyDraftBtn = [...detailHost.querySelectorAll('button')].find((b) => b.textContent?.includes('Copy draft'));
    expect(copyDraftBtn).toBeTruthy();
    await React.act(async () => copyDraftBtn!.click());
    await settle();
    expect(writeText).toHaveBeenCalledWith('Hello clinic');
    await disposeDetail();

    // SettingsPane workspace tab displays active BYOK workspace override and clears it via deleteCredential
    vi.spyOn(api, 'telegramConnection').mockResolvedValue({
      available: false,
      state: 'disconnected',
      connections: [],
    } as never);
    vi.spyOn(api, 'memberSettings').mockResolvedValue({
      settings: {
        workspace_id: 'ws-1',
        user_id: 'u1',
        brief_enabled: false,
        brief_local_time: null,
        brief_timezone: null,
        interpretation_timezone: null,
        brief_weekdays: null,
        brief_channel: 'web',
        preferred_language: null,
        created_at: '2026-11-17T08:00:00Z',
        updated_at: '2026-11-17T08:00:00Z',
      },
    });
    vi.spyOn(api, 'settings').mockResolvedValue({
      settings: {
        workspace_id: 'ws-1',
        default_model: 'muse-13',
        created_at: '2026-11-17T08:00:00Z',
        updated_at: '2026-11-17T08:00:00Z',
      },
    } as never);
    vi.spyOn(api, 'listMembers').mockResolvedValue({
      members: [{ user_id: 'u1', role: 'owner', display_name: 'Avi', email: 'avi@example.com' }],
    });
    vi.spyOn(api, 'credentialStatus').mockImplementation(async (_ws, provider) => ({
      credential:
        provider === 'opencode_go'
          ? {
              provider: 'opencode_go',
              status: 'invalid_credential',
              last_verified_at: null,
              key_version: 1,
              source: 'workspace',
              has_platform_fallback: true,
            }
          : null,
    }));
    const delSpy = vi.spyOn(api, 'deleteCredential').mockResolvedValue({ status: 'ok', deleted: true });

    const { host: settingsHost } = await mount(
      <SettingsPane
        workspaceId="ws-1"
        workspaceName="Kerning"
        members={{ u1: 'Avi' }}
        models={[
          {
            command_key: 'muse-13',
            display_name: 'Muse Spark 1.3 Contributor',
            provider: 'opencode_go',
            available: true,
            is_default: true,
            is_current: true,
            effort: { supported: false, choices: [] },
          },
        ]}
        currentUserId="u1"
        currentUserRole="owner"
        onClose={() => {}}
        onSignOut={() => {}}
        onUpdated={() => {}}
      />,
    );

    const workspaceTab = [...settingsHost.querySelectorAll('[role="tab"]')].find((b) =>
      b.id.endsWith('-workspace-tab'),
    ) as HTMLElement | undefined;
    expect(workspaceTab).toBeTruthy();
    await React.act(async () => workspaceTab!.click());
    await settle();

    expect(settingsHost.textContent).toContain('Custom OpenCode Go workspace key');
    const clearBtn = [...settingsHost.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Use platform key'),
    );
    expect(clearBtn).toBeTruthy();
    await React.act(async () => clearBtn!.click());
    await settle();
    expect(delSpy).toHaveBeenCalledWith('ws-1', 'opencode_go');
  });
});
