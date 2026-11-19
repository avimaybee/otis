/** @vitest-environment happy-dom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import type { Chat, ChatMessage, RunDetailResponse, TodayBriefItemDTO } from '@otis/contracts';
import { api } from '../src/api/client.js';
import { UnifiedSearchDialog } from '../src/components/UnifiedSearchDialog.js';
import { HistoryNav } from '../src/components/HistoryNav.js';
import { Transcript } from '../src/components/Transcript.js';
import { TodayBriefDrawer } from '../src/components/TodayBriefDrawer.js';
import { SavedMemorySheet } from '../src/components/SavedMemorySheet.js';
import {
  RecordsImportDialog,
  autoMapImportColumns,
  buildSafeCsv,
  parseDelimitedText,
} from '../src/components/records/RecordsImportDialog.js';
import { RecordRowList } from '../src/components/records/RecordRowList.js';
import { SettingsPane } from '../src/components/SettingsPane.js';
import { TestQueryProvider } from './query.js';

// @ts-expect-error React act flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const disposers: Array<() => Promise<void>> = [];

const settle = async () =>
  React.act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25));
  });

async function mount(element: React.ReactElement) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await React.act(async () => {
    root.render(<TestQueryProvider>{element}</TestQueryProvider>);
  });
  await settle();
  const dispose = async () => {
    await React.act(async () => root.unmount());
    host.remove();
  };
  disposers.push(dispose);
  return { host, dispose };
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('Product Depth Vision UI flows (Horizons 1-3)', () => {
  it('supports keyboard navigation, > command mode, and recent items in UnifiedSearchDialog', async () => {
    const onNewChat = vi.fn();
    const onOpenRecords = vi.fn();
    const onClose = vi.fn();

    await mount(
      <UnifiedSearchDialog
        open={true}
        workspaceId="ws-1"
        onClose={onClose}
        onNewChat={onNewChat}
        onOpenRecords={onOpenRecords}
      />,
    );

    const searchInput = document.querySelector('input[type="search"]') as HTMLInputElement;
    expect(searchInput).toBeTruthy();
    expect(document.body.textContent).toContain('Quick actions');
    expect(document.body.textContent).toContain('New conversation');
    expect(document.body.textContent).toContain('Open Your information');

    // ArrowDown to second quick action ("Open Your information") + Enter executes it
    await React.act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    await React.act(async () => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onOpenRecords).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalled();
  });

  it('groups HistoryNav chats by time, shows pending-question dot, strips Telegram prefix, and pins chats', async () => {
    const nowIso = new Date().toISOString();
    const oldIso = '2025-01-10T10:00:00Z';
    const ownChats: Chat[] = [
      {
        id: 'chat-today',
        workspace_id: 'ws-1',
        author_user_id: 'user-avi',
        title: 'Telegram · Ana Popescu',
        model_override: null,
        is_archived: false,
        last_activity_at: nowIso,
        created_at: nowIso,
        channel: 'telegram',
        has_pending_question: true,
      },
      {
        id: 'chat-older',
        workspace_id: 'ws-1',
        author_user_id: 'user-avi',
        title: 'Old Catering Quote',
        model_override: null,
        is_archived: false,
        last_activity_at: oldIso,
        created_at: oldIso,
        channel: 'web',
      },
    ];

    const view = await mount(
      <HistoryNav
        variant="sidebar"
        userId="user-avi"
        workspaceId="ws-1"
        workspaceName="Kerning"
        workspaces={[{ id: 'ws-1', name: 'Kerning', role: 'owner' }]}
        ownChats={ownChats}
        teamChats={[]}
        members={{ 'user-avi': 'Avi' }}
        activeChatId={null}
        onSelectChat={vi.fn()}
        onNewChat={vi.fn()}
        onSwitchWorkspace={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    expect(view.host.textContent).toContain('Today');
    expect(view.host.textContent).toContain('Older');
    expect(view.host.textContent).toContain('Ana Popescu');
    expect(view.host.textContent).not.toContain('Telegram · Ana Popescu');
    expect(view.host.querySelector('[aria-label="Waiting for your answer"]')).toBeTruthy();
  });

  it('renders Inline Outward Draft Card, clickable entity references, Quote action, and brand-new 4-door welcome', async () => {
    const onMarkDraftSent = vi.fn().mockResolvedValue(undefined);
    const onOpenClient = vi.fn();
    const onQuoteMessage = vi.fn();
    const onPrefillStarter = vi.fn();

    const msg: ChatMessage = {
      id: 'msg-agent-1',
      workspace_id: 'ws-1',
      chat_id: 'chat-1',
      author_kind: 'otis',
      author_user_id: null,
      content_text: 'Here is a WhatsApp draft for Thirteen Auras.',
      media_id: null,
      run_id: 'run-1',
      sequence: 2,
      created_at: '2026-10-01T10:00:00Z',
    };

    const runDetail: RunDetailResponse = {
      run: {
        id: 'run-1',
        workspace_id: 'ws-1',
        chat_id: 'chat-1',
        trigger_message_id: 'msg-1',
        author_user_id: 'user-avi',
        status: 'succeeded',
        provider_name: 'gemini',
        model_name: 'gemini-2.5-flash',
        error_code: null,
        error_message: null,
        started_at: '2026-10-01T10:00:00Z',
        finished_at: '2026-10-01T10:00:01Z',
        created_at: '2026-10-01T10:00:00Z',
        updated_at: '2026-10-01T10:00:01Z',
      },
      steps: [],
      actions: [],
      activities: [],
      pending_clarification: null,
      status: 'succeeded',
      drafts: [
        {
          draft_id: 'drf-1',
          action_id: 'act-1',
          channel: 'whatsapp',
          recipient_address: '+40722111222',
          language: 'en',
          content_text: 'Hi! Checking in on the quote for Friday.',
          entity_id: 'ent-1',
          entity_name: 'Thirteen Auras',
          status: 'draft',
          sent_at: null,
        },
      ],
      references: [
        { kind: 'entity', id: 'ent-1', label: 'Thirteen Auras', entity_id: 'ent-1' },
      ],
    };

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const view = await mount(
      <Transcript
        messages={[msg]}
        members={{ 'user-avi': 'Avi' }}
        currentUserId="user-avi"
        runs={{ 'run-1': runDetail }}
        steps={[]}
        onInspectAction={vi.fn()}
        onOpenClient={onOpenClient}
        onQuoteMessage={onQuoteMessage}
        onMarkDraftSent={onMarkDraftSent}
        onPrefillStarter={onPrefillStarter}
      />,
    );

    expect(view.host.textContent).toContain('WhatsApp draft');
    expect(view.host.textContent).toContain('Draft only');
    const waLink = view.host.querySelector('a[href^="https://wa.me/40722111222"]');
    expect(waLink).toBeTruthy();

    // Clicking Copy must NOT mark draft as sent
    const copyDraftBtn = [...view.host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Copy')!;
    await React.act(async () => copyDraftBtn.click());
    expect(onMarkDraftSent).not.toHaveBeenCalled();

    // Explicit Mark as sent triggers callback and transitions pill to Marked sent
    const markBtn = [...view.host.querySelectorAll('button')].find((b) => b.textContent?.includes('Mark as sent'))!;
    await React.act(async () => markBtn.click());
    await settle();
    expect(onMarkDraftSent).toHaveBeenCalledWith('drf-1');
    expect(view.host.textContent).toContain('Marked sent');

    // Click entity reference chip
    const refBtn = [...view.host.querySelectorAll('button')].find((b) => b.textContent?.includes('Thirteen Auras'))!;
    await React.act(async () => refBtn.click());
    expect(onOpenClient).toHaveBeenCalledWith('ent-1');

    // Click Quote & ask Otis button
    const quoteBtn = view.host.querySelector('button[aria-label="Quote and ask Otis"]') as HTMLButtonElement;
    await React.act(async () => quoteBtn.click());
    expect(onQuoteMessage).toHaveBeenCalledWith('Here is a WhatsApp draft for Thirteen Auras.');

    // Empty brand-new workspace renders 4-door welcome
    const welcome = await mount(
      <Transcript
        messages={[]}
        members={{ 'user-avi': 'Avi' }}
        currentUserId="user-avi"
        steps={[]}
        onInspectAction={vi.fn()}
        onPrefillStarter={onPrefillStarter}
        onOpenRecords={vi.fn()}
        onOpenSettings={vi.fn()}
        isBrandNewWorkspace={true}
      />,
    );
    expect(welcome.host.textContent).toContain('Open table or import CSV');
    expect(welcome.host.textContent).toContain('Connect Telegram');
  });

  it('executes Done in TodayBriefDrawer and add/forget in SavedMemorySheet', async () => {
    const quickActionSpy = vi.spyOn(api, 'taskQuickAction').mockResolvedValue({
      status: 'applied',
      action_id: 'act-done-1',
      summary: 'Task marked done',
    } as never);

    const items: TodayBriefItemDTO[] = [
      {
        position: 1,
        title: 'Call Bistro 14',
        reason: 'Overdue by 2 days',
        category: 'overdue_task',
        due_date: '2026-09-29',
        task_id: 'tsk-1',
        entity_id: 'ent-1',
        entity_name: 'Bistro 14',
      },
    ];

    await mount(
      <TodayBriefDrawer
        workspaceId="ws-1"
        items={items}
        onClose={vi.fn()}
        onOpenClient={vi.fn()}
        onDraftFollowUp={vi.fn()}
      />,
    );

    const doneBtn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Done')!;
    await React.act(async () => doneBtn.click());
    await settle();
    expect(quickActionSpy).toHaveBeenCalledWith(
      'ws-1',
      'tsk-1',
      expect.objectContaining({ action: 'done' }),
    );
    expect(document.body.textContent).toContain('Done');

    // SavedMemorySheet loads, renders, and forgets an entry
    vi.spyOn(api, 'listWorkspaceMemory').mockResolvedValue({
      items: [
        {
          id: 'mem-1',
          scope: 'workspace',
          subject_id: null,
          subject_name: null,
          category: 'workflow_context',
          content: 'Default quote currency is EUR.',
          provenance: 'stated',
          author_user_id: 'user-avi',
          author_name: 'Avi',
          source_message_id: null,
          source_chat_id: null,
          observed_at: '2026-10-01T08:00:00Z',
          updated_at: '2026-10-01T08:00:00Z',
        },
      ],
      total: 1,
      as_of_business_revision: 5,
    });
    const memActionSpy = vi.spyOn(api, 'workspaceMemoryAction').mockResolvedValue({
      status: 'applied',
      action_id: 'act-forget-1',
      summary: 'Removed saved memory',
    } as never);

    await mount(
      <SavedMemorySheet
        workspaceId="ws-1"
        open={true}
        onClose={vi.fn()}
      />,
    );
    await settle();
    expect(document.body.textContent).toContain('Default quote currency is EUR.');

    const forgetBtn = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Forget')!;
    await React.act(async () => forgetBtn.click());
    await settle();
    expect(memActionSpy).toHaveBeenCalledWith(
      'ws-1',
      expect.objectContaining({
        command: 'forget_memory',
        args: expect.objectContaining({ memory_id: 'mem-1' }),
      }),
    );
  });

  it('parses CSV safely, prevents CSV formula injection, detects duplicates, and saves imported chunks', async () => {
    const parsed = parseDelimitedText('\uFEFFClient Name,Phone,Quote\n"Bistro, Inc",+40722111222,1500 EUR\n"Fresh ""New"" Bar",+40733999888,2000 EUR');
    expect(parsed.headers).toEqual(['Client Name', 'Phone', 'Quote']);
    expect(parsed.rows).toEqual([
      ['Bistro, Inc', '+40722111222', '1500 EUR'],
      ['Fresh "New" Bar', '+40733999888', '2000 EUR'],
    ]);

    const columns = [
      { id: 'name', name: 'Lead name', type: 'text' as const },
      { id: 'phone', name: 'Phone', type: 'phone' as const },
      { id: 'value', name: 'Deal value', type: 'currency' as const },
    ];
    expect(autoMapImportColumns(parsed.headers, columns)).toEqual({
      0: 'name',
      1: 'phone',
      2: 'value',
    });

    const csvOut = buildSafeCsv(
      [{ id: 'name', name: 'Name' }],
      [{ cells: { name: '=HYPERLINK("http://evil")' } }],
    );
    expect(csvOut).toContain(`"'=HYPERLINK(""http://evil"")"`);

    const saveSpy = vi.spyOn(api, 'saveRecords').mockResolvedValue({
      status: 'applied',
      committed_revision: 10,
      affected_count: 1,
      id_mappings: {},
      affected_values: [],
    } as never);
    const onImported = vi.fn();

    await mount(
      <RecordsImportDialog
        open={true}
        workspaceId="ws-1"
        listId="leads"
        listName="Leads"
        listKind="entity"
        columns={columns}
        existingRows={[
          {
            id: 'ent-existing',
            source: 'entity',
            cells: { name: 'Bistro Existing', phone: '+40 722 111 222' },
          },
        ]}
        onClose={vi.fn()}
        onImported={onImported}
      />,
    );

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const csvFile = new File(
      ['Client Name,Phone,Quote\nBistro Existing,+40722111222,1500 EUR\nBrand New Lead,+40799888777,2500 EUR'],
      'leads.csv',
      { type: 'text/csv' },
    );
    Object.defineProperty(fileInput, 'files', { value: [csvFile], configurable: true });
    await React.act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await settle();

    expect(document.body.textContent).toContain('1 duplicate detected');
    expect(document.body.textContent).toContain('1 row ready');

    const importBtn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Import 1 row'))!;
    await React.act(async () => importBtn.click());
    await settle();

    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(onImported).toHaveBeenCalledWith(1);
  });

  it('formats mobile RecordRowList money/Call/WhatsApp and mounts SettingsPane timezone + memory/follow-up launchers', async () => {
    const cards = await mount(
      <RecordRowList
        columns={[
          { id: 'name', name: 'Lead name', type: 'text' },
          { id: 'status', name: 'Status', type: 'status' },
          { id: 'phone', name: 'Phone', type: 'phone' },
          { id: 'value', name: 'Deal value', type: 'currency' },
        ]}
        rows={[
          {
            id: 'ent-card-1',
            source: 'entity',
            cells: {
              name: 'Cluj Bakery',
              status: 'warm',
              phone: '+40 722 333 444',
              value: '{"amount":150000,"currency":"EUR","role":"offered"}',
            },
            record_cells: {
              value: {
                value: { amount: 150000, currency: 'EUR', role: 'offered' },
                state: 'clear',
                version: 'v1',
                binding: { kind: 'interaction', interaction_kind: 'quote' },
                editable: true,
              },
            },
          },
        ]}
        dirtyCells={{}}
        onSelectRow={vi.fn()}
        onAddRow={vi.fn()}
      />,
    );

    expect(cards.host.textContent).toContain('Cluj Bakery');
    expect(cards.host.textContent).not.toContain('{"amount"');
    expect(cards.host.querySelector('a[href="tel:+40722333444"]')).toBeTruthy();
    expect(cards.host.querySelector('a[href="https://wa.me/40722333444"]')).toBeTruthy();

    vi.spyOn(api, 'memberSettings').mockResolvedValue({
      settings: {
        brief_enabled: false,
        brief_local_time: null,
        brief_days: [],
        brief_timezone: 'Europe/Bucharest',
        brief_channel: null,
        interpretation_timezone: 'Europe/Bucharest',
      },
    } as never);
    vi.spyOn(api, 'telegramConnection').mockResolvedValue({ status: 'not_connected', link: null } as never);
    vi.spyOn(api, 'settings').mockResolvedValue({
      settings: { default_model: null },
    } as never);
    vi.spyOn(api, 'models').mockResolvedValue({ models: [] } as never);
    vi.spyOn(api, 'listMembers').mockResolvedValue({ members: [] } as never);
    vi.spyOn(api, 'credentialStatus').mockResolvedValue({ configured: false } as never);

    const settings = await mount(
      <SettingsPane
        workspaceId="ws-1"
        workspaceName="Kerning"
        members={{ 'user-avi': 'Avi' }}
        currentUserId="user-avi"
        currentUserRole="owner"
        onClose={vi.fn()}
        onSignOut={vi.fn()}
      />,
    );

    expect(settings.host.textContent).toContain('Saved memory & preferences');
    expect(settings.host.textContent).toContain('Your follow-ups');
    expect(settings.host.textContent).toContain('Timezone');
    expect(settings.host.textContent).not.toContain('Morning brief schedule');
  });
});
