/** @vitest-environment happy-dom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import type { RecordsStreamChangeEvent } from '@otis/contracts';
import { RecordsGrid, type RecordsGridProps } from '../src/components/records/RecordsGrid.js';
import { RecordsScreen } from '../src/components/records/RecordsScreen.js';
import type { OverlayRow } from '../src/components/records/useRecordsDraft.js';
import type { RecordColumn } from '../src/components/records/types.js';
import { ApiError } from '../src/api/client.js';
import { TestQueryProvider } from './query.js';

// @ts-expect-error React act flag
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const { mockGetRecords, mockSaveRecords, mockUndoPreview, mockUndo } = vi.hoisted(() => ({
  mockGetRecords: vi.fn(),
  mockSaveRecords: vi.fn(),
  mockUndoPreview: vi.fn(),
  mockUndo: vi.fn(),
}));

vi.mock('../src/api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api/client.js')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      getRecords: mockGetRecords,
      saveRecords: mockSaveRecords,
      undoPreview: mockUndoPreview,
      undo: mockUndo,
    },
  };
});

vi.mock('../src/api/queries.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api/queries.js')>();
  return {
    ...actual,
    useNavChats: () => ({ data: undefined, isPending: false }),
    fetchMoreChats: vi.fn(),
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  mockGetRecords.mockReset();
  mockSaveRecords.mockReset();
  mockUndoPreview.mockReset();
  mockUndo.mockReset();
  localStorage.clear();
  document.body.innerHTML = '';
});

async function settle(ms = 30) {
  await React.act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function mountNode(element: React.ReactElement, withQuery = false) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await React.act(async () => {
    root.render(withQuery ? <TestQueryProvider>{element}</TestQueryProvider> : element);
  });
  await settle();
  return {
    host,
    unmount: async () => {
      await React.act(async () => root.unmount());
      host.remove();
    },
  };
}

async function waitForCondition(check: () => boolean, label: string, timeoutMs = 3000) {
  const started = Date.now();
  for (;;) {
    if (check()) return;
    if (Date.now() - started > timeoutMs) {
      throw new Error(`Timed out waiting for: ${label}`);
    }
    await settle(40);
  }
}

function setInputVal(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement
    ? window.HTMLTextAreaElement.prototype
    : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

function buildGridColumns(): RecordColumn[] {
  return [
    { id: 'name', name: 'Lead name', type: 'text', width: 180, capabilities: { sortable: true, filterable: true, editable: true } },
    { id: 'status', name: 'Status', type: 'status', width: 120, options: ['new', 'warm', 'hot', 'won'], capabilities: { sortable: true, filterable: true, editable: true } },
    {
      id: 'value',
      name: 'Deal value',
      type: 'currency',
      width: 160,
      binding: { kind: 'interaction', property: 'latest_quote' },
      capabilities: { sortable: true, filterable: true, editable: true },
    },
    { id: 'notes', name: 'Notes', type: 'text', width: 220, capabilities: { sortable: false, filterable: true, editable: true } },
    { id: 'vip', name: 'VIP', type: 'boolean', width: 90, capabilities: { sortable: true, filterable: true, editable: true } },
    {
      id: 'total_fee',
      name: 'Total',
      type: 'calculation',
      width: 120,
      calculation: { expression: 'value * 2', description: 'Double deal value' },
      capabilities: { sortable: false, filterable: false, editable: false },
    },
  ];
}

function buildGridRows(): OverlayRow[] {
  return [
    {
      id: 'ent_1',
      ref: { kind: 'entity', id: 'ent_1' },
      source: 'entity',
      cells: {
        name: 'Acme Studio',
        status: 'warm',
        // Legacy/raw JSON string edge case: grid MUST never render raw JSON braces
        value: '{"amount":150000,"currency":"EUR","role":"offered"}',
        notes: 'Send revised quote',
        vip: 'Yes',
        total_fee: 'EUR 3,000.00',
      },
      record_cells: {
        name: { value: 'Acme Studio', state: 'clear', version: 'v1', binding: { kind: 'entity_property', property: 'name' }, editable: true },
        status: { value: 'warm', state: 'clear', version: 'v1', binding: { kind: 'entity_property', property: 'status' }, editable: true },
        value: { value: { amount: 150000, currency: 'EUR', role: 'offered' }, state: 'clear', version: 'v1', binding: { kind: 'interaction', property: 'latest_quote' }, editable: true },
        notes: { value: 'Send revised quote', state: 'clear', version: 'v1', binding: { kind: 'interaction', property: 'latest_note' }, editable: true },
        vip: { value: true, state: 'clear', version: 'v1', binding: { kind: 'custom_row_value', column_id: 'vip' }, editable: true },
        total_fee: { value: { amount: 300000, currency: 'EUR' }, state: 'clear', version: 'v1', binding: { kind: 'custom_row_value', column_id: 'total_fee' }, editable: false },
      },
    },
    {
      id: 'ent_2',
      ref: { kind: 'entity', id: 'ent_2' },
      source: 'entity',
      cells: {
        name: 'Tokyo Clinic',
        status: 'new',
        value: '50000 JPY (offered)',
        notes: 'Initial intro',
        vip: 'No',
        total_fee: 'JPY 100,000',
      },
      record_cells: {
        name: { value: 'Tokyo Clinic', state: 'clear', version: 'v1', binding: { kind: 'entity_property', property: 'name' }, editable: true },
        status: { value: 'new', state: 'clear', version: 'v1', binding: { kind: 'entity_property', property: 'status' }, editable: true },
        value: { value: { amount: 50000, currency: 'JPY', role: 'offered' }, state: 'clear', version: 'v1', binding: { kind: 'interaction', property: 'latest_quote' }, editable: true },
        notes: { value: 'Initial intro', state: 'clear', version: 'v1', binding: { kind: 'interaction', property: 'latest_note' }, editable: true },
        vip: { value: false, state: 'clear', version: 'v1', binding: { kind: 'custom_row_value', column_id: 'vip' }, editable: true },
        total_fee: { value: { amount: 100000, currency: 'JPY' }, state: 'clear', version: 'v1', binding: { kind: 'custom_row_value', column_id: 'total_fee' }, editable: false },
      },
    },
    {
      id: 'ent_3',
      ref: { kind: 'entity', id: 'ent_3' },
      source: 'entity',
      cells: {
        name: 'Nordic Wood',
        status: 'hot',
        value: 'EUR 3,500.00',
        notes: 'Ready for signature',
        vip: 'Yes',
        total_fee: 'EUR 7,000.00',
      },
      record_cells: {
        name: { value: 'Nordic Wood', state: 'clear', version: 'v1', binding: { kind: 'entity_property', property: 'name' }, editable: true },
        status: { value: 'hot', state: 'clear', version: 'v1', binding: { kind: 'entity_property', property: 'status' }, editable: true },
        value: { value: { amount: 350000, currency: 'EUR', role: 'offered' }, state: 'clear', version: 'v1', binding: { kind: 'interaction', property: 'latest_quote' }, editable: true },
        notes: { value: 'Ready for signature', state: 'clear', version: 'v1', binding: { kind: 'interaction', property: 'latest_note' }, editable: true },
        vip: { value: true, state: 'clear', version: 'v1', binding: { kind: 'custom_row_value', column_id: 'vip' }, editable: true },
        total_fee: { value: { amount: 700000, currency: 'EUR' }, state: 'clear', version: 'v1', binding: { kind: 'custom_row_value', column_id: 'total_fee' }, editable: false },
      },
    },
  ];
}

function makeGridProps(overrides: Partial<RecordsGridProps> = {}): RecordsGridProps {
  return {
    columns: buildGridColumns(),
    rows: buildGridRows(),
    onCellsEdited: vi.fn(),
    onCellsCleared: vi.fn(),
    onSkippedReadonly: vi.fn(),
    onPasteAt: vi.fn(),
    onFillRange: vi.fn(),
    onAppendRow: vi.fn(),
    onOpenRow: vi.fn(),
    onSortColumn: vi.fn(),
    onHideColumn: vi.fn(),
    onRenameColumn: vi.fn(),
    onRemoveColumn: vi.fn(),
    onSelectionChange: vi.fn(),
    onColumnWidth: vi.fn(),
    onColumnOrder: vi.fn(),
    onCellValue: vi.fn(),
    columnWidths: {},
    totalRows: 3,
    ...overrides,
  };
}

describe('Excel Spreadsheet Grid UX & Formatting (RecordsGrid)', () => {
  it('never leaks raw JSON into cells, formats currencies/booleans cleanly, and avoids banned light-header classes', async () => {
    const props = makeGridProps();
    const view = await mountNode(<RecordsGrid {...props} />);
    const gridEl = view.host.querySelector('[data-testid="records-grid"]')!;
    expect(gridEl).toBeTruthy();

    // Never leaks raw JSON braces into visible Deal value cell or header white classes.
    const dealCell0 = view.host.querySelector('[data-cell="0:2"]')!;
    expect(dealCell0.textContent).toBe('EUR 1,500.00');
    expect(dealCell0.textContent).not.toContain('{');
    expect(dealCell0.textContent).not.toContain('"currency"');

    const dealCell1 = view.host.querySelector('[data-cell="1:2"]')!;
    expect(dealCell1.textContent).toBe('JPY 50,000');

    // Boolean values normalize backend 'Yes'/'No' strings consistently.
    expect(view.host.querySelector('[data-cell="0:4"]')?.textContent).toBe('Yes');
    expect(view.host.querySelector('[data-cell="1:4"]')?.textContent).toBe('No');

    // Dark-token styling & ARIA grid semantics (no bg-white / text-black).
    expect(gridEl.className).toContain('bg-background');
    expect(gridEl.innerHTML).not.toContain('bg-white');
    expect(gridEl.innerHTML).not.toContain('text-black');
    const table = view.host.querySelector('table[role="grid"]')!;
    expect(table.getAttribute('aria-rowcount')).toBe('3');
    expect(table.getAttribute('aria-colcount')).toBe('6');
    expect(table.getAttribute('aria-activedescendant')).toBe('otis-grid-cell-0-0');

    await view.unmount();
  });

  it('supports arrow, Tab/Shift+Tab, Enter/F2 keyboard navigation, fx bar two-way sync, and Space boolean toggle', async () => {
    const onCellsEdited = vi.fn();
    const onCellValue = vi.fn();
    const onSkippedReadonly = vi.fn();
    const props = makeGridProps({ onCellsEdited, onCellValue, onSkippedReadonly });
    const view = await mountNode(<RecordsGrid {...props} />);

    const table = view.host.querySelector('table[role="grid"]') as HTMLTableElement;
    const fxInput = view.host.querySelector('input[aria-label^="Formula bar"]') as HTMLInputElement;
    expect(fxInput.value).toBe('Acme Studio');

    // ArrowRight -> Status (0:1), ArrowDown -> Status (1:1), Tab -> Deal value (1:2)
    await React.act(async () => {
      table.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(view.host.querySelector('[data-cell="0:1"]')?.getAttribute('data-focused')).toBe('true');
    expect(fxInput.value).toBe('warm');

    await React.act(async () => {
      table.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(view.host.querySelector('[data-cell="1:1"]')?.getAttribute('data-focused')).toBe('true');

    await React.act(async () => {
      table.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    });
    expect(view.host.querySelector('[data-cell="1:2"]')?.getAttribute('data-focused')).toBe('true');
    expect(fxInput.value).toBe('JPY 50,000');

    // Shift+Tab moves back to (1:1), ArrowLeft to (1:0)
    await React.act(async () => {
      table.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }));
    });
    expect(view.host.querySelector('[data-cell="1:1"]')?.getAttribute('data-focused')).toBe('true');
    await React.act(async () => {
      table.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    expect(view.host.querySelector('[data-cell="1:0"]')?.getAttribute('data-focused')).toBe('true');

    // F2 edits name inline and Enter saves + advances focus down to (2:0)
    await React.act(async () => {
      table.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true }));
    });
    await settle();
    const inlineInput = view.host.querySelector('.otis-records__cell-inline-input') as HTMLInputElement;
    expect(inlineInput).toBeTruthy();
    await React.act(async () => {
      setInputVal(inlineInput, 'Tokyo Clinic Pro');
      inlineInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onCellsEdited).toHaveBeenCalledWith([{ rowId: 'ent_2', columnId: 'name', text: 'Tokyo Clinic Pro' }]);
    expect(view.host.querySelector('[data-cell="2:0"]')?.getAttribute('data-focused')).toBe('true');

    // ArrowRight to VIP boolean (2:4, currently 'Yes') and Space toggles to false
    for (let i = 0; i < 4; i++) {
      await React.act(async () => {
        table.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      });
    }
    expect(view.host.querySelector('[data-cell="2:4"]')?.getAttribute('data-focused')).toBe('true');
    await React.act(async () => {
      table.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    });
    expect(onCellValue).toHaveBeenCalledWith('ent_3', 'vip', false);

    // ArrowRight to read-only calculated column (2:5): fx bar becomes readOnly, Enter notifies onSkippedReadonly
    await React.act(async () => {
      table.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(fxInput.readOnly).toBe(true);
    await React.act(async () => {
      table.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onSkippedReadonly).toHaveBeenCalledWith(1);

    await view.unmount();
  });

  it('supports inline Status pill picker, Notes textarea popover, and Currency validation + fx currency editing', async () => {
    const onCellsEdited = vi.fn();
    const onCellValue = vi.fn();
    const props = makeGridProps({ onCellsEdited, onCellValue });
    const view = await mountNode(<RecordsGrid {...props} />);
    const table = view.host.querySelector('table[role="grid"]') as HTMLTableElement;

    // 1. Click Status pill cell (0:1) -> opens listbox of StatusPill options -> choose 'won'
    const statusCell = view.host.querySelector('[data-cell="0:1"]') as HTMLElement;
    await React.act(async () => {
      statusCell.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      statusCell.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
    });
    await settle();
    const wonOption = Array.from(document.body.querySelectorAll('[role="option"]')).find((o) =>
      o.textContent?.toLowerCase().includes('won'),
    ) as HTMLElement;
    expect(wonOption).toBeTruthy();
    await React.act(async () => wonOption.click());
    await settle();
    expect(onCellsEdited).toHaveBeenCalledWith([{ rowId: 'ent_1', columnId: 'status', text: 'won' }]);

    // 2. Open Notes popover on (0:3) with F2 -> multiline Textarea -> Enter saves
    await React.act(async () => {
      table.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    await React.act(async () => {
      table.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(view.host.querySelector('[data-cell="0:3"]')?.getAttribute('data-focused')).toBe('true');
    await React.act(async () => {
      table.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true }));
    });
    await settle();
    const notesTextarea = document.body.querySelector('textarea[aria-label="Edit Notes"]') as HTMLTextAreaElement;
    expect(notesTextarea).toBeTruthy();
    await React.act(async () => {
      setInputVal(notesTextarea, 'Confirmed contract terms');
      notesTextarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await settle();
    expect(onCellsEdited).toHaveBeenCalledWith([{ rowId: 'ent_1', columnId: 'notes', text: 'Confirmed contract terms' }]);

    // 3. Move to Currency cell (1:2 = 50000 JPY): popover retains 'JPY' currency option and rejects invalid text
    await React.act(async () => {
      table.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    await React.act(async () => {
      table.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(view.host.querySelector('[data-cell="1:2"]')?.getAttribute('data-focused')).toBe('true');
    await React.act(async () => {
      table.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await settle();
    const amountInput = document.body.querySelector('input[aria-label="Amount"]') as HTMLInputElement;
    expect(amountInput).toBeTruthy();
    const currencyTrigger = document.body.querySelector('[aria-label="Currency"]') as HTMLElement | null;
    if (currencyTrigger) {
      expect(currencyTrigger.textContent).toContain('JPY');
    }

    // Submit invalid text inside popover -> alert shown, onCellValue NOT called
    await React.act(async () => {
      setInputVal(amountInput, 'not-money');
      amountInput.form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(document.body.querySelector('[role="alert"]')?.textContent).toContain('valid non-negative amount');
    expect(onCellValue).not.toHaveBeenCalled();

    // Submit valid shorthand inside popover -> calls onCellValue with parsed minor units
    await React.act(async () => {
      setInputVal(amountInput, '€3,500');
      amountInput.form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(onCellValue).toHaveBeenCalledWith('ent_2', 'value', { amount: 350000, currency: 'EUR', role: 'offered' });

    // Edit currency directly via fx bar: rejects 'abc', accepts '$2,400.50'
    const fxInput = view.host.querySelector('input[aria-label^="Formula bar"]') as HTMLInputElement;
    await React.act(async () => {
      fxInput.focus();
      setInputVal(fxInput, 'abc');
      fxInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(view.host.querySelector('[data-testid="records-fx-bar"] [role="alert"]')?.textContent).toContain('1500 EUR');
    await React.act(async () => {
      setInputVal(fxInput, '$2,400.50');
      fxInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onCellValue).toHaveBeenCalledWith('ent_2', 'value', { amount: 240050, currency: 'USD', role: 'offered' });

    await view.unmount();
  });

  it('computes Sum/Avg/Count for multi-cell range selection, copies formatted TSV, pastes TSV, clears, sorts, and auto-fits', async () => {
    const onPasteAt = vi.fn();
    const onCellsCleared = vi.fn();
    const onSortColumn = vi.fn();
    const onColumnWidth = vi.fn();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText, readText: vi.fn(async () => '') },
    });

    const props = makeGridProps({ onPasteAt, onCellsCleared, onSortColumn, onColumnWidth });
    const view = await mountNode(<RecordsGrid {...props} />);
    const table = view.host.querySelector('table[role="grid"]') as HTMLTableElement;

    // Move to EUR cell (0:2 = 1500), Shift+ArrowDown twice selects (0:2..2:2) -> 2 EUR + 1 JPY mixed currencies
    await React.act(async () => {
      table.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    await React.act(async () => {
      table.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    await React.act(async () => {
      table.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', shiftKey: true, bubbles: true }));
    });
    await React.act(async () => {
      table.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', shiftKey: true, bubbles: true }));
    });
    const statsMixed = view.host.querySelector('[data-testid="records-selection-stats"]');
    expect(statsMixed?.textContent).toContain('Count 3');
    expect(statsMixed?.textContent).toContain('mixed currencies');

    // Copy current 3x1 selection as clean TSV (zero raw JSON braces)
    const setData = vi.fn();
    await React.act(async () => {
      const copyEv = new Event('copy', { bubbles: true, cancelable: true }) as unknown as ClipboardEvent;
      Object.defineProperty(copyEv, 'clipboardData', { value: { setData } });
      table.dispatchEvent(copyEv);
    });
    expect(setData).toHaveBeenCalledWith('text/plain', 'EUR 1,500.00\nJPY 50,000\nEUR 3,500.00');
    expect(writeText).toHaveBeenCalledWith('EUR 1,500.00\nJPY 50,000\nEUR 3,500.00');
    expect(view.host.querySelector('[data-testid="records-sheet-footer"]')?.textContent).toContain('Copied');

    // Move to (0:0) and paste 2x2 TSV matrix
    await React.act(async () => {
      table.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', ctrlKey: true, bubbles: true }));
    });
    await React.act(async () => {
      const pasteEv = new Event('paste', { bubbles: true, cancelable: true }) as unknown as ClipboardEvent;
      Object.defineProperty(pasteEv, 'clipboardData', { value: { getData: () => 'Pasted One\twon\nPasted Two\thot' } });
      table.dispatchEvent(pasteEv);
    });
    expect(onPasteAt).toHaveBeenCalledWith(0, 'name', [['Pasted One', 'won'], ['Pasted Two', 'hot']]);

    // Delete key clears focused cell
    await React.act(async () => {
      table.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
    });
    expect(onCellsCleared).toHaveBeenCalledWith([{ rowId: 'ent_1', columnId: 'name', text: '' }]);

    // Double-click column resizer auto-fits width
    const resizeBtn = view.host.querySelector('button[aria-label="Resize Lead name"]') as HTMLButtonElement;
    await React.act(async () => {
      resizeBtn.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(onColumnWidth).toHaveBeenCalledWith('name', expect.any(Number));

    // Open column dropdown menu and sort Z->A
    const colOptsBtn = view.host.querySelector('button[aria-label="Options for Lead name"]') as HTMLButtonElement;
    await React.act(async () => {
      colOptsBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await settle();
    const sortDescItem = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find((el) =>
      el.textContent?.includes('Sort Z→A'),
    ) as HTMLElement;
    expect(sortDescItem).toBeTruthy();
    await React.act(async () => sortDescItem.click());
    expect(onSortColumn).toHaveBeenCalledWith('name', 'desc');

    await view.unmount();

    // Dedicated same-currency Sum/Avg/Count check across 2 EUR rows
    const eurRows = [buildGridRows()[0]!, buildGridRows()[2]!];
    const eurView = await mountNode(<RecordsGrid {...makeGridProps({ rows: eurRows, totalRows: 2 })} />);
    const eurTable = eurView.host.querySelector('table[role="grid"]') as HTMLTableElement;
    await React.act(async () => {
      eurTable.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    await React.act(async () => {
      eurTable.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    await React.act(async () => {
      eurTable.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', shiftKey: true, bubbles: true }));
    });
    const statsSame = eurView.host.querySelector('[data-testid="records-selection-stats"]');
    expect(statsSame?.textContent).toContain('Count 2');
    expect(statsSame?.textContent).toContain('Sum EUR 5,000.00');
    expect(statsSame?.textContent).toContain('Avg EUR 2,500.00');
    await eurView.unmount();
  });
});

describe('Excel Grid integrated inside RecordsScreen (SSE, 0ms instant filter/sort, 409 comparison)', () => {
  it('mounts RecordsGrid directly without canvas gating, filters/sorts locally in 0ms, and syncs live SSE + 409 resolution', async () => {
    const listeners = new Map<string, Array<(ev: MessageEvent) => void>>();
    class MockEs {
      static CLOSED = 2;
      readyState = 1;
      addEventListener(type: string, cb: (ev: MessageEvent) => void) {
        const list = listeners.get(type) ?? [];
        list.push(cb);
        listeners.set(type, list);
      }
      close = vi.fn();
    }
    const origEs = globalThis.EventSource;
    (globalThis as unknown as Record<string, unknown>)['EventSource'] = MockEs;

    try {
      const cols = buildGridColumns();
      const rows = buildGridRows();
      mockGetRecords.mockResolvedValue({
        lists: [{ id: 'leads', name: 'Leads', source_kind: 'entity', columns: cols, rows, total_rows: 3, next_cursor: null }],
        history: {},
        selected_list_id: 'leads',
        revision: 4,
      });

      const view = await mountNode(
        <RecordsScreen
          workspaceId="ws-excel"
          workspaces={[{ id: 'ws-excel', name: 'Excel Studio' }]}
          userId="usr-owner"
          members={{ 'usr-owner': 'Alice', 'usr-peer': 'Bob' }}
          onSignOut={() => {}}
          onNavigate={() => {}}
          onNavigateToList={() => {}}
        />,
        true,
      );

      await waitForCondition(() => Boolean(view.host.querySelector('[data-testid="records-grid"]')), 'RecordsGrid mounted');
      expect(view.host.querySelector('[data-cell="0:2"]')?.textContent).toBe('EUR 1,500.00');
      mockGetRecords.mockClear();

      // 0ms local search without server refetch
      const searchInput = view.host.querySelector('input[aria-label="Search this list"]') as HTMLInputElement;
      await React.act(async () => setInputVal(searchInput, 'nordic'));
      expect(view.host.textContent).toContain('Nordic Wood');
      expect(view.host.textContent).not.toContain('Tokyo Clinic');
      expect(mockGetRecords).not.toHaveBeenCalled();

      // Clear search and sort by Deal value (numeric major units) locally with 0 refetches
      await React.act(async () => setInputVal(searchInput, ''));
      const valMenuBtn = view.host.querySelector('button[aria-label="Options for Deal value"]') as HTMLButtonElement;
      await React.act(async () => valMenuBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
      await settle();
      const sortAsc = Array.from(document.body.querySelectorAll('[role="menuitem"]')).find((el) =>
        el.textContent?.includes('Sort A→Z'),
      ) as HTMLElement;
      await React.act(async () => sortAsc.click());
      // 1500 EUR < 3500 EUR < 50000 JPY (major unit numeric ascending)
      expect(view.host.querySelector('[data-cell="0:0"]')?.textContent).toBe('Acme Studio');
      expect(view.host.querySelector('[data-cell="1:0"]')?.textContent).toBe('Nordic Wood');
      expect(view.host.querySelector('[data-cell="2:0"]')?.textContent).toBe('Tokyo Clinic');
      expect(mockGetRecords).not.toHaveBeenCalled();

      // Peer SSE event updates non-dirty cell ent_2 with [data-peer="true"] and teammate attribution
      const peerEvt: RecordsStreamChangeEvent = {
        workspace_id: 'ws-excel',
        revision: 5,
        source: 'records_batch',
        actor_user_id: 'usr-peer',
        target_list_ids: ['leads'],
        requires_refresh: false,
        affected_values: [{
          row_ref: { kind: 'entity', id: 'ent_2' },
          column_id: 'name',
          value: 'Tokyo Dental Co',
          display: 'Tokyo Dental Co',
          version: 'pv1:peer',
        }],
        occurred_at: '2026-11-18T10:00:00.000Z',
      };
      await React.act(async () => {
        for (const cb of listeners.get('records_changed') ?? []) {
          cb(new MessageEvent('records_changed', { data: JSON.stringify(peerEvt) }));
        }
      });
      expect(view.host.querySelector('[data-cell="2:0"]')?.textContent).toContain('Tokyo Dental Co');
      expect(view.host.querySelector('[data-cell="2:0"]')?.getAttribute('data-peer')).toBe('true');
      expect(view.host.querySelector('[data-cell="2:0"] [title="Updated by Bob"]')).toBeTruthy();

      // Agent SSE event labels actor as 'Otis'
      const otisEvt: RecordsStreamChangeEvent = {
        workspace_id: 'ws-excel',
        revision: 6,
        source: 'agent',
        target_list_ids: ['leads'],
        requires_refresh: false,
        affected_values: [{
          row_ref: { kind: 'entity', id: 'ent_3' },
          column_id: 'notes',
          value: 'Agent scheduled call',
          display: 'Agent scheduled call',
          version: 'pv1:otis',
        }],
        occurred_at: '2026-11-18T10:01:00.000Z',
      };
      await React.act(async () => {
        for (const cb of listeners.get('records_changed') ?? []) {
          cb(new MessageEvent('records_changed', { data: JSON.stringify(otisEvt) }));
        }
      });
      expect(view.host.querySelector('[data-cell="1:3"] [title="Updated by Otis"]')).toBeTruthy();

      // Edit ent_1 inline via grid -> hit 409 conflict -> banner displays side-by-side comparison -> Keep mine retries cleanly
      const fxInput = view.host.querySelector('input[aria-label^="Formula bar"]') as HTMLInputElement;
      await React.act(async () => {
        fxInput.focus();
        setInputVal(fxInput, 'Acme Local Renamed');
        fxInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      });
      expect(view.host.querySelector('[data-cell="0:0"]')?.className).toContain('otis-records__cell--dirty');

      mockSaveRecords.mockImplementationOnce(async (_ws: string, body: unknown) => {
        const opId = String((body as { operations: Array<{ op_id: string }> }).operations[0]?.op_id ?? 'op_1');
        throw new ApiError(409, 'conflict', 'Concurrent edit detected.', 'req-excel-409', undefined, {
          conflict: {
            op_id: opId,
            target_ref: { kind: 'entity', id: 'ent_1' },
            column_id: 'name',
            reason: 'Concurrent modification.',
            base_token: 'v1',
            current_token: 'pv1:server-9',
            current_value: 'Acme Teammate Saved',
            current_display: 'Acme Teammate Saved',
            updated_at: '2026-11-18T10:02:00.000Z',
          },
        });
      });

      const saveBtn = Array.from(view.host.querySelectorAll('button')).find((b) => b.textContent === 'Save') as HTMLButtonElement;
      await React.act(async () => saveBtn.click());
      await waitForCondition(() => Boolean(view.host.textContent?.includes('Acme Teammate Saved')), '409 comparison banner');
      expect(view.host.textContent).toContain('Your edit');
      expect(view.host.textContent).toContain('Acme Local Renamed');
      expect(view.host.textContent).toContain("Teammate's saved value");
      expect(view.host.textContent).toContain('Acme Teammate Saved');

      mockSaveRecords.mockResolvedValueOnce({
        saved: true,
        status: 'applied',
        save_id: 'save_retry',
        action_id: 'act_retry',
        affected_count: 1,
        affectedCount: 1,
        committed_revision: 7,
        affected_values: [{
          row_ref: { kind: 'entity', id: 'ent_1' },
          column_id: 'name',
          value: 'Acme Local Renamed',
          display: 'Acme Local Renamed',
          version: 'pv1:server-10',
        }],
      });

      const keepMineBtn = Array.from(view.host.querySelectorAll('button')).find((b) => b.textContent === 'Keep mine') as HTMLButtonElement;
      await React.act(async () => keepMineBtn.click());
      const saveRetryBtn = Array.from(view.host.querySelectorAll('button')).find((b) => b.textContent === 'Save') as HTMLButtonElement;
      await React.act(async () => saveRetryBtn.click());
      await settle();

      const retryBody = mockSaveRecords.mock.calls[1]![1] as { operations: Array<{ base_token?: string }> };
      expect(retryBody.operations[0]?.base_token).toBe('pv1:server-9');

      await view.unmount();
    } finally {
      (globalThis as unknown as Record<string, unknown>)['EventSource'] = origEs;
    }
  });
});
