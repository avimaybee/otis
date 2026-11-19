/**
 * @otis/ledger/commands/recordsBatch
 * Pure composition command handler for `records_batch`.
 * Composes existing source handlers (entity, contact, interaction, task, draft)
 * with records definition and custom row operations.
 * In accordance with plans/editable-records.md Sections 5, 8, and 12.
 *
 * Atomicity: the whole chunk validates before any effect; any rejected,
 * conflicted, or clarification-needing op ends the chunk with zero events.
 * No-op cell writes are skipped without events, revision, or quota effect.
 * Unknown ops, duplicate lifecycle creates, missing lifecycle targets, and
 * read-only bindings reject explicitly instead of reporting success.
 */

import type {
  CellBinding,
  CommandResult,
  LedgerEvent,
  RecordRef,
  RecordValue,
  RecordsConflictDetail,
  TaskDue,
  TaskStatus,
  LeadStatus,
} from '@otis/contracts';
import {
  collectCalculationRefs,
  currencyFractionDigits,
  fieldStorageType,
  isPropertyVersionToken,
  parseQuoteAmount,
  propertyCellVersion,
  taskDueVersionKey,
  validateRecordEdit,
  validateRecordValue,
} from '@otis/contracts';
import type { LedgerCommandContext, LedgerProjectionState, RecordsBatchArgs } from '../types.js';
import { createLedgerEvent } from './events.js';
import { formatQuoteText } from '../reducers/fields.js';
import { reduceRecords, ensureRecordsState } from '../reducers/records.js';
import { reduceEntity } from '../reducers/entities.js';
import { reduceBusinessDetails } from '../reducers/business.js';
import { handleCreateEntity } from './createEntity.js';
import { handleDeleteEntity } from './deleteEntity.js';
import { handleSetField } from './setField.js';
import { handleChangeContact } from './contacts.js';
import { handleCreateTask, handleUpdateTask } from './tasks.js';
import { handleRecordDraft } from './recordDraft.js';
import { handleLogEvent } from './logEvent.js';
import { handleReviseInteraction, handleRemoveInteraction } from './interactions.js';

export interface RecordsBatchResultData {
  save_id: string;
  affected_count: number;
  conflict?: RecordsConflictDetail;
  affected_values?: Array<{ row_ref: RecordRef; column_id: string; value: RecordValue; version: string }>;
  id_mappings?: Record<string, string>;
}

function resolveBinding(
  workspaceId: string,
  state: LedgerProjectionState,
  listId: string,
  columnId: string,
  rowRefKind?: string,
): CellBinding {
  // 1. Check custom column definitions
  const colKey = `${workspaceId}:${columnId}`;
  const customCol = state.recordsListColumns?.get(colKey);
  if (customCol?.core_binding_json) {
    try {
      return JSON.parse(customCol.core_binding_json) as CellBinding;
    } catch {
      // fallback
    }
  }

  // 2. Check built-in bindings
  const normalized = columnId.toLowerCase().replace(/^[^:]+:/, '');

  if (listId === 'leads' || rowRefKind === 'entity') {
    if (normalized === 'name') return { kind: 'entity_property', property: 'name' };
    if (normalized === 'status') return { kind: 'entity_property', property: 'status' };
    if (normalized === 'assigned_user_id' || normalized === 'owner' || normalized === 'assignee') {
      return { kind: 'entity_property', property: 'assigned_user_id' };
    }
    if (normalized === 'phone') return { kind: 'entity_contact', method: 'phone' };
    if (normalized === 'email') return { kind: 'entity_contact', method: 'email' };
    if (normalized === 'quote' || normalized === 'value' || normalized === 'deal_value') {
      return { kind: 'interaction', property: 'latest_quote' };
    }
    if (normalized === 'latest_note' || normalized === 'notes') {
      return { kind: 'interaction', property: 'latest_note' };
    }
    return { kind: 'entity_field', field_id: columnId, field_name: normalized };
  }

  if (listId === 'tasks' || rowRefKind === 'task') {
    if (normalized === 'title') return { kind: 'task_property', property: 'title' };
    if (normalized === 'status') return { kind: 'task_property', property: 'status' };
    if (normalized === 'due') return { kind: 'task_property', property: 'due' };
    if (normalized === 'assignee_user_id' || normalized === 'assignee') {
      return { kind: 'task_property', property: 'assignee_user_id' };
    }
    return { kind: 'task_property', property: 'title' };
  }

  if (listId === 'drafts' || rowRefKind === 'draft') {
    if (normalized === 'content_text' || normalized === 'content') {
      return { kind: 'draft_property', property: 'content_text' };
    }
    if (normalized === 'channel') return { kind: 'draft_property', property: 'channel' };
    if (normalized === 'recipient_address' || normalized === 'recipient') {
      return { kind: 'draft_property', property: 'recipient_address' };
    }
    return { kind: 'draft_property', property: 'content_text' };
  }

  if (listId === 'notes' || rowRefKind === 'interaction') {
    return { kind: 'interaction', property: 'latest_note' };
  }

  return { kind: 'custom_row_value', column_id: columnId };
}

/**
 * Display-only columns carry real source bindings for inspection, but saving
 * through them would corrupt the source (e.g. writing a formatted next
 * action into a task title). Only custom lists accept every column; the
 * built-ins restrict saves to their true editors.
 */
const READ_ONLY_COLUMNS: Record<string, Set<string>> = {
  leads: new Set(['next_action', 'kind']),
  tasks: new Set(['entity']),
  drafts: new Set(['entity']),
  notes: new Set(['date', 'type', 'entity', 'actor']),
};

function readOnlyColumnMessage(listId: string, columnId: string): string | null {
  if (READ_ONLY_COLUMNS[listId]?.has(columnId)) {
    return `Column '${columnId}' is read-only. Open the underlying entry to change it.`;
  }
  return null;
}

/**
 * Build a strict quote payload from a semantic cell value. Typed currency
 * objects are validated exactly (minor units, 3-letter code, offered or
 * expected role). A finite number is read as minor units and plain numeric
 * text as major units, both taking the column's currency when known and USD
 * otherwise. Display-formatted text (symbols, role words) is not
 * reverse-parsed: those cells need the typed quote editor, not a guess.
 */
const CURRENCY_SYMBOL_MAP: Record<string, string> = {
  '€': 'EUR',
  '$': 'USD',
  '£': 'GBP',
  '¥': 'JPY',
  '₹': 'INR',
};

const SUPPORTED_ISO_CURRENCIES: ReadonlySet<string> | null =
  typeof Intl !== 'undefined' && typeof Intl.supportedValuesOf === 'function'
    ? new Set(Intl.supportedValuesOf('currency').map((code) => code.toUpperCase()))
    : null;

function normalizeGroupedDecimal(numRaw: string): string | null {
  if (/^\d+(?:\.\d+)?$/.test(numRaw)) return numRaw;
  if (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(numRaw)) return numRaw.replace(/,/g, '');
  return null;
}

/**
 * Parse a semantic quote/money value or inline human shorthand ("1500 EUR",
 * "€3,500", "$3,500.50", "3500", "1500 EUR (expected)") into minor-unit
 * { amount, currency, role }, rejecting non-monetary text cleanly.
 */
function toQuotePayload(
  value: RecordValue,
  defaultCurrency: string,
): { payload?: { amount: number; currency: string; role: 'offered' | 'expected' }; error?: string } {
  const fallbackCurrency = /^[A-Za-z]{3}$/.test(defaultCurrency.trim())
    ? defaultCurrency.trim().toUpperCase()
    : 'USD';

  if (typeof value === 'object' && value !== null && !Array.isArray(value) && 'amount' in value && 'currency' in value) {
    const amount = (value as { amount?: unknown }).amount;
    const currency = (value as { currency?: unknown }).currency;
    const role = (value as { role?: unknown }).role;
    if (!Number.isSafeInteger(amount) || (amount as number) < 0) {
      return { error: 'Quote amount must be non-negative integer minor units.' };
    }
    if (typeof currency !== 'string' || !/^[A-Za-z]{3}$/.test(currency.trim())) {
      return { error: 'Quote currency must be a 3-letter code.' };
    }
    if (role !== undefined && role !== 'offered' && role !== 'expected') {
      return { error: 'Quote role must be offered or expected.' };
    }
    return {
      payload: {
        amount: amount as number,
        currency: currency.trim().toUpperCase(),
        role: role === 'expected' ? 'expected' : 'offered',
      },
    };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return { error: 'Quote value must be a non-negative number.' };
    return { payload: { amount: Math.round(value), currency: fallbackCurrency, role: 'offered' } };
  }
  if (typeof value === 'string') {
    let text = value.trim();
    if (text === '') return { error: 'Quote value must not be empty.' };
    let role: 'offered' | 'expected' = 'offered';
    const roleMatch = /^(.*?)\s*\(\s*(offered|expected)\s*\)\s*$/i.exec(text);
    if (roleMatch) {
      role = roleMatch[2]!.toLowerCase() === 'expected' ? 'expected' : 'offered';
      text = roleMatch[1]!.trim();
    }
    if (!text || /[()-]/.test(text)) {
      return { error: `Cannot read a quote amount from '${value.slice(0, 80)}'.` };
    }

    const match = /^(?:([€$£¥₹]|[A-Za-z]{3})\s*)?([0-9][0-9.,]*)(?:\s*([€$£¥₹]|[A-Za-z]{3}))?$/.exec(text);
    if (!match) {
      return { error: `Cannot read a quote amount from '${value.slice(0, 80)}'.` };
    }
    const prefixCurrency = match[1];
    const numRaw = match[2]!;
    const suffixCurrency = match[3];
    if (prefixCurrency && suffixCurrency) {
      return { error: `Cannot read a quote amount from '${value.slice(0, 80)}'.` };
    }
    const decimalText = normalizeGroupedDecimal(numRaw);
    if (!decimalText) {
      return { error: `Cannot read a quote amount from '${value.slice(0, 80)}'.` };
    }

    const rawCurrency = prefixCurrency ?? suffixCurrency;
    let currency = fallbackCurrency;
    if (rawCurrency) {
      if (CURRENCY_SYMBOL_MAP[rawCurrency]) {
        currency = CURRENCY_SYMBOL_MAP[rawCurrency];
      } else {
        const upper = rawCurrency.toUpperCase();
        if (!/^[A-Z]{3}$/.test(upper) || (SUPPORTED_ISO_CURRENCIES && !SUPPORTED_ISO_CURRENCIES.has(upper))) {
          return { error: `Cannot read a currency code from '${value.slice(0, 80)}'.` };
        }
        currency = upper;
      }
    }

    const amount = parseQuoteAmount(decimalText, currency);
    if (amount === null || amount < 0) {
      return { error: `Quote precision exceeds ${currencyFractionDigits(currency)} decimal places for ${currency}.` };
    }
    return { payload: { amount, currency, role } };
  }
  return { error: 'Quote value must be a currency object, a number, or numeric text.' };
}

function currencyFromJsonString(jsonStr: string | null | undefined): string | null {
  if (!jsonStr) return null;
  try {
    const parsed = JSON.parse(jsonStr) as Record<string, unknown>;
    if (typeof parsed['currency'] === 'string' && /^[A-Za-z]{3}$/.test(parsed['currency'].trim())) {
      return parsed['currency'].trim().toUpperCase();
    }
  } catch {
    // ignore malformed json
  }
  return null;
}

function latestActiveInteraction(
  state: LedgerProjectionState,
  entityId: string,
  kind: 'note' | 'quote',
) {
  let latest: NonNullable<ReturnType<LedgerProjectionState['interactions']['get']>> | null = null;
  for (const row of state.interactions.values()) {
    if (row.entity_id !== entityId || row.kind !== kind || row.state !== 'active') continue;
    if (!latest || row.occurred_at >= latest.occurred_at) {
      latest = row;
    }
  }
  return latest;
}

function interactionCurrentValue(
  row: NonNullable<ReturnType<LedgerProjectionState['interactions']['get']>>,
): RecordValue | undefined {
  if (!row.head_value_json) return undefined;
  try {
    const head = JSON.parse(row.head_value_json) as Record<string, unknown>;
    if (row.kind === 'quote' && typeof head['amount'] === 'number' && typeof head['currency'] === 'string') {
      return {
        amount: head['amount'],
        currency: head['currency'].toUpperCase(),
        role: head['role'] === 'expected' ? 'expected' : 'offered',
      };
    }
    const text = head['text'] ?? head['summary'] ?? head['notes'];
    return typeof text === 'string' ? text : undefined;
  } catch {
    return undefined;
  }
}

function extractFieldRecordValue(
  stored: { value_text: string | null; value_json: string | null },
  valueType?: string,
): RecordValue {
  if (stored.value_json) {
    try {
      return JSON.parse(stored.value_json) as RecordValue;
    } catch {
      // fall back to text
    }
  }
  if (stored.value_text !== null) {
    if (valueType === 'number') {
      const n = Number(stored.value_text);
      if (Number.isFinite(n)) return n;
    }
    if (valueType === 'boolean') {
      if (stored.value_text === 'true') return true;
      if (stored.value_text === 'false') return false;
    }
    return stored.value_text;
  }
  return null;
}

function existingQuoteCurrency(
  workspaceId: string,
  state: LedgerProjectionState,
  rowRef: RecordRef,
  rowId: string,
  columnId: string,
  binding: CellBinding,
): string {
  if (binding.kind === 'interaction') {
    if (rowRef.kind === 'interaction') {
      return currencyFromJsonString(state.interactions.get(rowId)?.head_value_json) ?? 'USD';
    }
    const latest = latestActiveInteraction(state, rowId, 'quote');
    const fromInter = currencyFromJsonString(latest?.head_value_json);
    if (fromInter) return fromInter;
    const legacy = state.fields.get(`${rowId}:quote`)
      ?? state.fields.get(`${rowId}:value`)
      ?? state.fields.get(`${rowId}:deal_value`);
    return currencyFromJsonString(legacy?.value_json) ?? 'USD';
  }
  if (binding.kind === 'entity_field') {
    return currencyFromJsonString(state.fields.get(`${rowId}:${binding.field_name}`)?.value_json) ?? 'USD';
  }
  if (binding.kind === 'custom_row_value') {
    return currencyFromJsonString(state.recordsValues?.get(`${workspaceId}:${rowId}:${columnId}`)?.value_json) ?? 'USD';
  }
  return 'USD';
}

/** Semantic equality between a stored field row and an incoming value. */
function fieldValueEquals(
  current: { value_text: string | null; value_json: string | null } | undefined,
  value: RecordValue,
): boolean {
  if (!current) return false;
  if (value === null) return current.value_text === null && current.value_json === null;
  if (typeof value === 'string') return current.value_text === value && current.value_json === null;
  if (typeof value === 'number' || typeof value === 'boolean') {
    return current.value_text === String(value);
  }
  return current.value_json === JSON.stringify(value);
}

  // Keep unused function clean: semantic latest quote comparison uses latestActiveInteraction + interactionCurrentValue.

/**
 * True when a cell.set would change nothing, so the batch can skip it
 * without emitting a business event, revision, or quota effect. Unknown or
 * ambiguous current state applies normally rather than being dropped.
 */
function isNoopCellEdit(
  workspaceId: string,
  state: LedgerProjectionState,
  rowRef: RecordRef,
  rowId: string,
  columnId: string,
  binding: CellBinding,
  value: RecordValue,
): boolean {
  if (binding.kind === 'entity_property') {
    const entity = state.entities.get(rowId);
    if (!entity) return false;
    if (binding.property === 'name') return entity.name === String(value ?? '');
    if (binding.property === 'status') return entity.status === String(value ?? '');
    if (binding.property === 'assigned_user_id') {
      return (entity.assigned_user_id ?? null) === (value === null ? null : String(value));
    }
    return false;
  }
  if (binding.kind === 'entity_field') {
    const field = state.fields.get(`${rowId}:${binding.field_name}`);
    if (!field) return value === null;
    const def = state.fieldDefinitions?.get(`${workspaceId}:${binding.field_name}`);
    let comparable = value;
    if ((def?.value_type === 'currency' || binding.field_name === 'quote' || binding.field_name === 'value' || binding.field_name === 'deal_value') && value !== null) {
      const quote = toQuotePayload(value, currencyFromJsonString(field.value_json) ?? 'USD');
      if (quote.payload) comparable = quote.payload as RecordValue;
    }
    return fieldValueEquals(field, comparable);
  }
  if (binding.kind === 'entity_contact') {
    const contacts = [...(state.contacts?.values() ?? [])].filter(
      (c) => c.entity_id === rowId && c.method === binding.method && c.state === 'active',
    );
    if (contacts.length === 0) return value === null || String(value ?? '') === '';
    if (value === null) return contacts.length === 0;
    if (contacts.length !== 1) return false;
    return contacts[0]!.value === String(value);
  }
  if (binding.kind === 'task_property') {
    const task = state.tasks.get(binding.task_id || rowId);
    if (!task) return false;
    if (binding.property === 'title') return task.title === String(value ?? '');
    if (binding.property === 'status') return task.status === String(value ?? '');
    if (binding.property === 'assignee_user_id') {
      return (task.assignee_user_id ?? null) === (value === null ? null : String(value));
    }
    if (binding.property === 'due') {
      if (value === null) return task.due_kind === null;
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
      const due = value as Record<string, unknown>;
      if (due['kind'] === 'date') {
        return task.due_kind === 'date' && task.due_local_date === String(due['local_date'] ?? '');
      }
      if (due['kind'] === 'instant') {
        return task.due_kind === 'instant' && task.due_instant === String(due['at'] ?? '');
      }
      return false;
    }
    return false;
  }
  if (binding.kind === 'draft_property') {
    const draft = state.drafts.get(binding.draft_id || rowId);
    if (!draft) return false;
    if (binding.property === 'content_text') return draft.content_text === String(value ?? '');
    if (binding.property === 'channel') return draft.channel === String(value ?? '');
    if (binding.property === 'recipient_address') {
      return (draft.recipient_address ?? null) === (value === null ? null : String(value));
    }
    return false;
  }
  if (binding.kind === 'interaction' && rowRef.kind === 'interaction') {
    const row = state.interactions.get(rowId);
    if (!row?.head_value_json) return false;
    try {
      const head = JSON.parse(row.head_value_json) as Record<string, unknown>;
      const current = head['text'] ?? head['summary'] ?? head['notes'] ?? '';
      return typeof value === 'string' && current === value;
    } catch {
      return false;
    }
  }
  if (binding.kind === 'interaction' && binding.property === 'latest_note' && typeof value === 'string') {
    // Latest-note writes append a new entry by design; no stored value exists
    // to converge on, so identical text still logs once per explicit save.
    return false;
  }
  if (binding.kind === 'interaction' && binding.property === 'latest_quote') {
    const latestRow = latestActiveInteraction(state, rowId, 'quote');
    const currentVal = latestRow ? interactionCurrentValue(latestRow) : undefined;
    if (!currentVal || typeof currentVal !== 'object' || !('amount' in currentVal)) return false;
    const parsed = toQuotePayload(value, currentVal.currency);
    if (!parsed.payload) return false;
    return (
      parsed.payload.amount === currentVal.amount &&
      parsed.payload.currency === currentVal.currency &&
      parsed.payload.role === (currentVal.role ?? 'offered')
    );
  }
  if (binding.kind === 'custom_row_value') {
    const current = state.recordsValues?.get(`${workspaceId}:${rowId}:${columnId}`);
    if (!current) return value === null;
    const def = state.fieldDefinitions?.get(`${workspaceId}:${columnId}`);
    let comparable = value;
    if (def?.value_type === 'currency' && value !== null) {
      const quote = toQuotePayload(value, currencyFromJsonString(current.value_json) ?? 'USD');
      if (quote.payload) comparable = quote.payload as RecordValue;
    }
    return fieldValueEquals(current, comparable);
  }
  return false;
}

/** Task due shapes accepted from table editing. */
function isValidTaskDue(value: RecordValue): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const due = value as Record<string, unknown>;
  if (due['kind'] === 'date') {
    return typeof due['local_date'] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(due['local_date']) &&
      typeof due['timezone'] === 'string' && !!due['timezone'];
  }
  if (due['kind'] === 'instant') {
    return typeof due['at'] === 'string' && Number.isFinite(Date.parse(due['at'])) &&
      typeof due['timezone'] === 'string' && !!due['timezone'];
  }
  return false;
}

/** A sub-handler result carries effects only when applied; anything else ends the whole chunk. */
function subHandlerFailed(result: { status: string }): boolean {
  return result.status !== 'applied' && result.status !== 'already_applied';
}

function rejected(message: string, code = 'validation_error'): {
  result: CommandResult<RecordsBatchResultData>;
  events: LedgerEvent[];
} {
  return {
    result: { status: 'rejected', error: { code, message } },
    events: [],
  };
}

interface BatchRunner {
  context: LedgerCommandContext;
  saveId: string;
  state: LedgerProjectionState;
  currentSeq: number;
  events: LedgerEvent[];
  affectedValues: Array<{ row_ref: RecordRef; column_id: string; value: RecordValue; version: string }>;
  idAliases: Map<string, string>;
  /**
   * Version resolution deferred until after every reducer (including the
   * final business pass) has touched state, so acknowledgments carry the
   * exact version a follow-up edit must present.
   */
  deferred: Array<{ index: number; rowRef: RecordRef; rowId: string; columnId: string; binding: CellBinding }>;
}

function conflictOutcome(
  run: BatchRunner,
  opId: string,
  targetRef: RecordRef,
  columnId: string,
  baseToken: string,
  currentToken: string,
  currentValue?: RecordValue,
  updatedAt?: string | null,
): { result: CommandResult<RecordsBatchResultData>; events: LedgerEvent[] } {
  return {
    result: {
      status: 'conflict',
      action_id: run.context.action_id,
      summary: 'This value changed while you edited. Review the saved value before overwriting it.',
      data: {
        save_id: run.saveId,
        affected_count: 0,
        conflict: {
          op_id: opId,
          target_ref: targetRef,
          column_id: columnId,
          base_token: baseToken,
          current_token: currentToken,
          ...(currentValue !== undefined ? { current_value: currentValue } : {}),
          ...(updatedAt !== undefined ? { updated_at: updatedAt } : {}),
          reason: 'Concurrent modification.',
        },
      },
    },
    events: [],
  };
}

function structuredTaskDue(task: {
  due_kind: string | null;
  due_local_date: string | null;
  due_instant: string | null;
  due_timezone: string | null;
}): RecordValue {
  if ((task.due_kind === 'date' || task.due_kind === 'date_only') && task.due_local_date && task.due_timezone) {
    return { kind: 'date', local_date: task.due_local_date, timezone: task.due_timezone };
  }
  if (task.due_kind === 'instant' && task.due_instant && task.due_timezone) {
    return { kind: 'instant', at: task.due_instant, timezone: task.due_timezone };
  }
  return null;
}

/**
 * Compare the submitted base precondition against the loaded current state.
 * Different-cell progress never conflicts: only the touched cell is
 * compared using per-property version tokens (or semantic base values for
 * legacy drafts). Editing unrelated columns on the same row succeeds.
 */
function checkBaseConflict(
  run: BatchRunner,
  opId: string,
  rowRef: RecordRef,
  rowId: string,
  columnId: string,
  binding: CellBinding,
  baseToken: string | undefined,
): { result: CommandResult<RecordsBatchResultData>; events: LedgerEvent[] } | null {
  if (!baseToken) return null;
  let token: string | null = null;
  let values: string[] = [];
  let currentValue: RecordValue | undefined;
  let updatedAt: string | null | undefined;

  if (binding.kind === 'entity_property') {
    const entity = run.state.entities.get(rowId);
    if (!entity) return null;
    const propVal = binding.property === 'name'
      ? entity.name
      : binding.property === 'status'
        ? (entity.status || 'new')
        : (entity.assigned_user_id ?? null);
    token = propertyCellVersion('entity', binding.property, propVal);
    currentValue = propVal;
    updatedAt = entity.updated_at;
    values = [propVal === null ? '' : String(propVal)];
  } else if (binding.kind === 'entity_field') {
    const entity = run.state.entities.get(rowId);
    if (!entity) return null;
    const field = run.state.fields.get(`${rowId}:${binding.field_name}`);
    const def = run.state.fieldDefinitions?.get(`${run.context.workspace_id}:${binding.field_name}`);
    if (field) {
      token = field.updated_at || entityUpdatedFallback(run, rowId);
      currentValue = extractFieldRecordValue(field, def?.value_type);
      values = [field.value_text ?? '', field.value_json ?? ''];
      updatedAt = field.updated_at;
    } else {
      token = propertyCellVersion('entity_field', binding.field_name, null);
      currentValue = null;
      values = [];
      updatedAt = null;
    }
  } else if (binding.kind === 'entity_contact') {
    const contacts = [...(run.state.contacts?.values() ?? [])].filter(
      (c) => c.entity_id === rowId && c.method === binding.method && c.state === 'active',
    );
    if (contacts.length > 0) {
      const displayed = contacts.find((c) => (c as unknown as { is_primary?: boolean }).is_primary) ?? contacts[0]!;
      token = displayed.updated_at ?? entityUpdatedFallback(run, rowId);
      currentValue = displayed.value;
      values = contacts.map((c) => c.value);
      updatedAt = displayed.updated_at ?? null;
    } else {
      const legacy = run.state.fields.get(`${rowId}:${binding.method}`);
      if (legacy) {
        token = legacy.updated_at || entityUpdatedFallback(run, rowId);
        currentValue = extractFieldRecordValue(legacy);
        values = [legacy.value_text ?? '', legacy.value_json ?? ''];
        updatedAt = legacy.updated_at;
      } else {
        token = propertyCellVersion('entity_contact', binding.method, null);
        currentValue = null;
        values = [];
        updatedAt = null;
      }
    }
  } else if (binding.kind === 'task_property') {
    const task = run.state.tasks.get(binding.task_id || rowId);
    if (!task) return null;
    const propVal = binding.property === 'title'
      ? task.title
      : binding.property === 'status'
        ? task.status
        : binding.property === 'assignee_user_id'
          ? (task.assignee_user_id ?? null)
          : taskDueVersionKey(task.due_kind, task.due_local_date, task.due_instant, task.due_timezone);
    token = propertyCellVersion('task', binding.property, propVal);
    currentValue = binding.property === 'due' ? structuredTaskDue(task) : propVal;
    updatedAt = task.updated_at;
    values = [
      binding.property === 'due'
        ? taskDueFingerprint(task)
        : (propVal === null ? '' : String(propVal)),
    ];
  } else if (binding.kind === 'draft_property') {
    const draft = run.state.drafts.get(binding.draft_id || rowId);
    if (!draft) return null;
    const propVal = binding.property === 'content_text'
      ? draft.content_text
      : binding.property === 'channel'
        ? draft.channel
        : (draft.recipient_address ?? null);
    token = propertyCellVersion('draft', binding.property, propVal);
    currentValue = propVal;
    updatedAt = draft.updated_at;
    values = [propVal === null ? '' : String(propVal)];
  } else if (binding.kind === 'interaction') {
    if (rowRef.kind === 'interaction') {
      const row = run.state.interactions.get(rowId);
      if (!row) return null;
      token = row.head_event_id;
      currentValue = interactionCurrentValue(row);
      updatedAt = row.updated_at;
      values = [
        typeof currentValue === 'string'
          ? currentValue
          : (currentValue && typeof currentValue === 'object' && 'amount' in currentValue
            ? formatQuoteText(currentValue.amount, currentValue.currency, currentValue.role ?? 'offered')
            : interactionHeadText(row.head_value_json)),
      ];
    } else {
      const kind = binding.property === 'latest_quote'
        ? 'quote'
        : binding.property === 'latest_note'
          ? 'note'
          : null;
      if (kind) {
        const latest = latestActiveInteraction(run.state, rowId, kind);
        if (latest) {
          token = latest.head_event_id;
          currentValue = interactionCurrentValue(latest);
          updatedAt = latest.updated_at;
          values = [
            typeof currentValue === 'string'
              ? currentValue
              : (currentValue && typeof currentValue === 'object' && 'amount' in currentValue
                ? formatQuoteText(currentValue.amount, currentValue.currency, currentValue.role ?? 'offered')
                : interactionHeadText(latest.head_value_json)),
          ];
        } else {
          const legacy = kind === 'quote'
            ? (run.state.fields.get(`${rowId}:quote`)
              ?? run.state.fields.get(`${rowId}:value`)
              ?? run.state.fields.get(`${rowId}:deal_value`))
            : (run.state.fields.get(`${rowId}:notes`)
              ?? run.state.fields.get(`${rowId}:note`));
          if (legacy) {
            token = legacy.updated_at || entityUpdatedFallback(run, rowId);
            currentValue = extractFieldRecordValue(legacy);
            values = [legacy.value_text ?? '', legacy.value_json ?? ''];
            updatedAt = legacy.updated_at;
          } else {
            token = propertyCellVersion('interaction', binding.property, null);
            currentValue = null;
            values = [];
            updatedAt = null;
          }
        }
      }
    }
  } else if (binding.kind === 'custom_row_value') {
    const current = run.state.recordsValues?.get(`${run.context.workspace_id}:${rowId}:${columnId}`);
    const def = run.state.fieldDefinitions?.get(`${run.context.workspace_id}:${columnId}`);
    if (current) {
      token = current.updated_at;
      currentValue = extractFieldRecordValue(current, def?.value_type);
      values = [current.value_text ?? '', current.value_json ?? ''];
      updatedAt = current.updated_at;
    } else {
      token = propertyCellVersion('custom_row_value', columnId, null);
      currentValue = null;
      values = [];
      updatedAt = null;
    }
  }

  if (token === null) return null;
  const matched = isPropertyVersionToken(baseToken)
    ? baseToken === token
    : (baseToken === token || values.includes(baseToken));
  if (matched) return null;
  return conflictOutcome(run, opId, rowRef, columnId, baseToken, token, currentValue, updatedAt);
}

function entityUpdatedFallback(run: BatchRunner, rowId: string): string | null {
  return run.state.entities.get(rowId)?.updated_at ?? null;
}

function taskDueFingerprint(task: {
  due_kind: string | null;
  due_local_date: string | null;
  due_instant: string | null;
}): string {
  if (task.due_kind === 'date') return `date:${task.due_local_date ?? ''}`;
  if (task.due_kind === 'instant') return `instant:${task.due_instant ?? ''}`;
  return 'none';
}

function interactionHeadText(headValueJson: string | null): string {
  if (!headValueJson) return '';
  try {
    const head = JSON.parse(headValueJson) as Record<string, unknown>;
    const text = head['text'] ?? head['summary'] ?? head['notes'] ?? '';
    return typeof text === 'string' ? text : '';
  } catch {
    return '';
  }
}

/**
 * Propagate a composed handler's non-applied outcome. Clarifications and
 * conflicts travel intact so the caller can ask or show mine/saved;
 * rejections keep their code and message.
 */
function propagateSubResult(
  result: { status: string; error?: { code: string; message: string } },
): { result: CommandResult<RecordsBatchResultData>; events: LedgerEvent[] } | null {
  if (!subHandlerFailed(result)) return null;
  if (result.status === 'needs_clarification' || result.status === 'conflict') {
    return { result: result as CommandResult<RecordsBatchResultData>, events: [] };
  }
  return {
    result: {
      status: 'rejected',
      error: result.error ?? { code: 'rejected', message: 'Composed operation was rejected.' },
    },
    events: [],
  };
}

function bindingVersion(
  state: LedgerProjectionState,
  workspaceId: string,
  rowRef: RecordRef,
  rowId: string,
  columnId: string,
  binding: CellBinding,
): string {
  if (binding.kind === 'entity_property') {
    const entity = state.entities.get(rowId);
    if (!entity) return propertyCellVersion('entity', binding.property, null);
    const propVal = binding.property === 'name'
      ? entity.name
      : binding.property === 'status'
        ? (entity.status || 'new')
        : (entity.assigned_user_id ?? null);
    return propertyCellVersion('entity', binding.property, propVal);
  }
  if (binding.kind === 'entity_field') {
    return state.fields.get(`${rowId}:${binding.field_name}`)?.updated_at
      ?? propertyCellVersion('entity_field', binding.field_name, null);
  }
  if (binding.kind === 'entity_contact') {
    const contacts = [...(state.contacts?.values() ?? [])].filter(
      (c) => c.entity_id === rowId && c.method === binding.method && c.state === 'active',
    );
    const displayed = contacts.find((c) => (c as unknown as { is_primary?: boolean }).is_primary) ?? contacts[0];
    return displayed?.updated_at
      ?? state.fields.get(`${rowId}:${binding.method}`)?.updated_at
      ?? propertyCellVersion('entity_contact', binding.method, null);
  }
  if (binding.kind === 'task_property') {
    const task = state.tasks.get(binding.task_id || rowId);
    if (!task) return propertyCellVersion('task', binding.property, null);
    const propVal = binding.property === 'title'
      ? task.title
      : binding.property === 'status'
        ? task.status
        : binding.property === 'assignee_user_id'
          ? (task.assignee_user_id ?? null)
          : taskDueVersionKey(task.due_kind, task.due_local_date, task.due_instant, task.due_timezone);
    return propertyCellVersion('task', binding.property, propVal);
  }
  if (binding.kind === 'draft_property') {
    const draft = state.drafts.get(binding.draft_id || rowId);
    if (!draft) return propertyCellVersion('draft', binding.property, null);
    const propVal = binding.property === 'content_text'
      ? draft.content_text
      : binding.property === 'channel'
        ? draft.channel
        : (draft.recipient_address ?? null);
    return propertyCellVersion('draft', binding.property, propVal);
  }
  if (binding.kind === 'interaction') {
    if (rowRef.kind === 'interaction') {
      return state.interactions.get(rowId)?.head_event_id ?? String(Date.now());
    }
    const kind = binding.property === 'latest_quote'
      ? 'quote'
      : binding.property === 'latest_note'
        ? 'note'
        : null;
    if (kind) {
      const latest = latestActiveInteraction(state, rowId, kind);
      if (latest) return latest.head_event_id;
    }
    return propertyCellVersion('interaction', binding.property, null);
  }
  if (binding.kind === 'custom_row_value') {
    return state.recordsValues?.get(`${workspaceId}:${rowId}:${columnId}`)?.updated_at
      ?? propertyCellVersion('custom_row_value', columnId, null);
  }
  return String(Date.now());
}

function trackApplied(run: BatchRunner, rowRef: RecordRef, columnId: string, value: RecordValue, version?: string): void {
  const fallback = version ?? String(run.currentSeq);
  run.affectedValues.push({ row_ref: rowRef, column_id: columnId, value, version: fallback });
}

function trackAppliedForBinding(
  run: BatchRunner,
  rowRef: RecordRef,
  rowId: string,
  columnId: string,
  binding: CellBinding,
  value: RecordValue,
): void {
  // The version resolves after every reducer has run (see the end of
  // handleRecordsBatch): reading it here would capture pre-reducer state.
  run.deferred.push({
    index: run.affectedValues.length,
    rowRef, rowId, columnId, binding,
  });
  run.affectedValues.push({ row_ref: rowRef, column_id: columnId, value, version: '' });
}

function resolveDeferredVersions(run: BatchRunner): void {
  for (const entry of run.deferred) {
    const version = bindingVersion(run.state, run.context.workspace_id, entry.rowRef, entry.rowId, entry.columnId, entry.binding);
    const slot = run.affectedValues[entry.index];
    if (slot) slot.version = version;
  }
  run.deferred.length = 0;
}

/**
 * Apply one semantic cell value through its canonical source handler.
 * Returns a terminal chunk outcome, or null when the edit applied.
 */
function applyCellValue(
  run: BatchRunner,
  rowRef: RecordRef,
  columnId: string,
  binding: CellBinding,
  value: RecordValue,
  opId: string,
  baseToken?: string,
): { result: CommandResult<RecordsBatchResultData>; events: LedgerEvent[] } | null {
  const { context } = run;
  const rowId = rowRef.id;
  const fail = (message: string, code = 'validation_error') => rejected(`[op ${opId}] ${message}`, code);
  // Calculated columns are derived and read-only; editing an input restages
  // the output through the normal read, never through a direct write.
  if (binding.kind === 'custom_row_value') {
    const def = run.state.fieldDefinitions?.get(`${context.workspace_id}:${columnId}`);
    if (def?.calculation_json) {
      return fail('Calculated columns are read-only. Edit an input field instead.');
    }
  }
  const conflicted = checkBaseConflict(run, opId, rowRef, rowId, columnId, binding, baseToken);
  if (conflicted) return conflicted;

  if (binding.kind === 'entity_property') {
    const entity = run.state.entities.get(rowId);
    if (!entity) return fail(`Entity '${rowId}' not found.`, 'not_found');
    if (binding.property === 'kind') {
      return fail('Record type is display-only. It cannot be edited from the table.');
    }
    if (binding.property === 'name') {
      if (value === null || String(value).trim() === '') return fail('Name must not be empty.');
      const evt = createLedgerEvent(run.context, run.currentSeq++, {
        entity_id: rowId,
        kind: 'entity_renamed',
        payload: { new_name: String(value) },
      });
      run.events.push(evt);
      reduceEntity(run.state.entities, run.state.aliases, evt);
      trackAppliedForBinding(run, rowRef, rowId, columnId, binding, value);
      return null;
    }
    const fieldName = binding.property === 'status' ? 'status' : 'assigned_user_id';
    const res = handleSetField(run.context, run.state, run.currentSeq, {
      entity_id: rowId,
      field_name: fieldName,
      value,
    });
    const propagated = propagateSubResult(res.result);
    if (propagated) return propagated;
    run.events.push(...res.events);
    run.currentSeq += res.events.length;
    if (res.nextState) run.state = res.nextState;
    const updatedEntity = run.state.entities.get(rowId);
    const trackedValue: RecordValue = binding.property === 'status'
      ? (updatedEntity?.status ?? (typeof value === 'string' ? value.trim().toLowerCase() : value))
      : (updatedEntity?.assigned_user_id ?? (value === null ? null : String(value)));
    trackAppliedForBinding(run, rowRef, rowId, columnId, binding, trackedValue);
    return null;
  }

  if (binding.kind === 'entity_field') {
    const def = run.state.fieldDefinitions?.get(`${context.workspace_id}:${binding.field_name}`);
    const existingField = run.state.fields.get(`${rowId}:${binding.field_name}`);
    let writeValue = value;
    if (
      writeValue !== null &&
      (def?.value_type === 'currency' || binding.field_name === 'quote' || binding.field_name === 'value' || binding.field_name === 'deal_value')
    ) {
      const parsed = toQuotePayload(
        writeValue,
        existingQuoteCurrency(context.workspace_id, run.state, rowRef, rowId, columnId, binding),
      );
      if (!parsed.payload) return fail(parsed.error ?? 'Invalid currency amount.');
      writeValue = parsed.payload as RecordValue;
    }
    const res = handleSetField(run.context, run.state, run.currentSeq, {
      entity_id: rowId,
      field_name: binding.field_name,
      value: writeValue,
      ...(existingField?.state === 'clear' && existingField.source_event_id
        ? { supersedes_event_id: existingField.source_event_id }
        : {}),
    });
    const propagated = propagateSubResult(res.result);
    if (propagated) return propagated;
    run.events.push(...res.events);
    run.currentSeq += res.events.length;
    if (res.nextState) run.state = res.nextState;
    trackAppliedForBinding(run, rowRef, rowId, columnId, binding, writeValue);
    return null;
  }

  if (binding.kind === 'entity_contact') {
    if (!run.state.contacts) run.state.contacts = new Map();
    const method = binding.method;
    const active = [...run.state.contacts.values()].filter(
      (c) => c.entity_id === rowId && c.method === method && c.state === 'active',
    );
    const isClear = value === null || String(value ?? '') === '';
    // Trusted source resolution: the displayed cell is the primary active
    // contact when one exists; a legacy entity_field shadow only wins when
    // no canonical contact exists. Never trust a client-supplied contact_id.
    if (active.length === 0) {
      const legacy = run.state.fields.get(`${rowId}:${method}`);
      if (legacy) {
        const legacyBinding: CellBinding = { kind: 'entity_field', field_id: method, field_name: method as 'phone' | 'email' extends never ? never : string } as CellBinding;
        return applyCellValue(run, rowRef, columnId, legacyBinding, value, opId, baseToken);
      }
      if (isClear) return null;
    } else if (active.length === 1) {
      binding = { ...binding, contact_id: active[0]!.id };
    } else {
      const primary = active.find((c) => (c as unknown as { is_primary?: boolean }).is_primary) ?? active[0]!;
      if (isClear) {
        return fail(`Multiple ${method} contacts exist. Remove the specific entry instead of clearing the cell.`);
      }
      binding = { ...binding, contact_id: primary.id };
    }
    const contactId = binding.kind === 'entity_contact' ? binding.contact_id : undefined;
    const contactMethod = binding.kind === 'entity_contact' ? binding.method : method;
    const resolved = contactId ? run.state.contacts?.get(contactId) : undefined;
    const res = handleChangeContact(run.context, run.state, run.currentSeq, {
      entity_id: rowId,
      contact_id: contactId,
      operation: isClear ? 'remove' : 'save',
      method: contactMethod,
      // Removal carries no value: an empty string fails contact validation.
      // The revision of the exact displayed contact travels as the precondition.
      ...(isClear ? {} : { value: String(value ?? '') }),
      ...(resolved ? { expected_revision: resolved.revision } : {}),
    });
    const propagated = propagateSubResult(res.result);
    if (propagated) return propagated;
    run.events.push(...res.events);
    run.currentSeq += res.events.length;
    if (res.nextState) run.state = res.nextState;
    trackAppliedForBinding(run, rowRef, rowId, columnId, binding, value);
    return null;
  }

  if (binding.kind === 'task_property') {
    const taskId = binding.task_id || rowId;
    const patch: Record<string, unknown> = { task_id: taskId };
    if (binding.property === 'title') patch['title'] = String(value ?? '');
    else if (binding.property === 'status') {
      if (value !== 'open' && value !== 'done' && value !== 'cancelled') {
        return fail(`Invalid task status '${String(value)}'.`);
      }
      patch['status'] = value as TaskStatus;
    } else if (binding.property === 'due') {
      if (value !== null && !isValidTaskDue(value)) {
        return fail('Invalid task due: use null, {kind: date, local_date, timezone}, or {kind: instant, at, timezone}.');
      }
      patch['due'] = value as TaskDue;
    } else if (binding.property === 'assignee_user_id') {
      patch['assignee_user_id'] = value === null ? null : String(value);
    }
    const res = handleUpdateTask(run.context, run.state, run.currentSeq, patch as unknown as Parameters<typeof handleUpdateTask>[3]);
    const propagated = propagateSubResult(res.result);
    if (propagated) return propagated;
    run.events.push(...res.events);
    run.currentSeq += res.events.length;
    if (res.nextState) run.state = res.nextState;
    trackAppliedForBinding(run, rowRef, rowId, columnId, binding, value);
    return null;
  }

  if (binding.kind === 'draft_property') {
    const draftId = binding.draft_id || rowId;
    const patch: Record<string, unknown> = { draft_id: draftId };
    if (binding.property === 'content_text') patch['content_text'] = value === null ? '' : String(value);
    else if (binding.property === 'channel') patch['channel'] = value;
    else if (binding.property === 'recipient_address') {
      patch['recipient_address'] = value === null ? null : String(value);
    }
    const res = handleRecordDraft(run.context, run.state, run.currentSeq, patch as unknown as Parameters<typeof handleRecordDraft>[3]);
    const propagated = propagateSubResult(res.result);
    if (propagated) return propagated;
    run.events.push(...res.events);
    run.currentSeq += res.events.length;
    if (res.nextState) run.state = res.nextState;
    trackAppliedForBinding(run, rowRef, rowId, columnId, binding, value);
    return null;
  }

  if (binding.kind === 'interaction') {
    if (rowRef.kind === 'interaction') {
      const interRow = run.state.interactions.get(rowId);
      if (!interRow) return fail(`Interaction '${rowId}' not found.`, 'not_found');
      let payload: Record<string, unknown>;
      if (typeof value === 'object' && value !== null && !('amount' in value) && !('local_date' in value) && !('instant' in value)) {
        payload = value as Record<string, unknown>;
      } else if (interRow.kind === 'note' && typeof value === 'string') {
        if (!value.trim()) return fail('Note text must not be empty. Remove the entry instead of clearing it.');
        payload = { text: value };
      } else if (interRow.kind === 'quote') {
        const quote = toQuotePayload(
          value,
          existingQuoteCurrency(context.workspace_id, run.state, rowRef, rowId, columnId, binding),
        );
        if (!quote.payload) return fail(quote.error ?? 'Invalid quote value.');
        payload = quote.payload;
      } else if (typeof value === 'string') {
        return fail(`Editing a ${interRow.kind} entry needs its typed fields. Open the entry to correct it.`);
      } else {
        return fail(`Unsupported value for a ${interRow.kind} entry.`);
      }
      if (baseToken && baseToken !== interRow.head_event_id) {
        return conflictOutcome(run, opId, rowRef, columnId, baseToken, interRow.head_event_id, interactionCurrentValue(interRow), interRow.updated_at);
      }
      const res = handleReviseInteraction(run.context, run.state, run.currentSeq, {
        interaction_id: rowId,
        expected_head_event_id: interRow.head_event_id,
        kind: interRow.kind,
        payload,
      });
      const propagated = propagateSubResult(res.result);
      if (propagated) return propagated;
      run.events.push(...res.events);
      run.currentSeq += res.events.length;
      if (res.nextState) run.state = res.nextState;
      const trackedValue = interRow.kind === 'quote' ? (payload as RecordValue) : value;
      trackAppliedForBinding(run, rowRef, rowId, columnId, binding, trackedValue);
      return null;
    }
    if (value === null || (typeof value === 'string' && value.trim() === '')) {
      return fail('Clearing a latest note or quote needs its entry removed. Remove the entry instead.');
    }
    if (binding.property === 'latest_note') {
      const hasActiveNote = [...run.state.interactions.values()].some(
        (r) => r.entity_id === rowId && r.kind === 'note' && r.state === 'active',
      );
      if (!hasActiveNote) {
        const legacy = run.state.fields.get(`${rowId}:notes`) ?? run.state.fields.get(`${rowId}:note`);
        if (legacy) {
          const legacyBinding: CellBinding = { kind: 'entity_field', field_id: legacy.field_name, field_name: legacy.field_name };
          return applyCellValue(run, rowRef, columnId, legacyBinding, value, opId, baseToken);
        }
      }
      const res = handleLogEvent(run.context, run.state, run.currentSeq, {
        entity_id: rowId,
        kind: 'note',
        payload: { text: String(value) },
      });
      const propagated = propagateSubResult(res.result);
      if (propagated) return propagated;
      run.events.push(...res.events);
      run.currentSeq += res.events.length;
      if (res.nextState) run.state = res.nextState;
      trackAppliedForBinding(run, rowRef, rowId, columnId, binding, value);
      return null;
    }
    if (binding.property === 'latest_quote') {
      const hasActiveQuote = [...run.state.interactions.values()].some(
        (r) => r.entity_id === rowId && r.kind === 'quote' && r.state === 'active',
      );
      if (!hasActiveQuote) {
        const legacy = run.state.fields.get(`${rowId}:quote`)
          ?? run.state.fields.get(`${rowId}:value`)
          ?? run.state.fields.get(`${rowId}:deal_value`);
        if (legacy) {
          const legacyBinding: CellBinding = { kind: 'entity_field', field_id: legacy.field_name, field_name: legacy.field_name };
          return applyCellValue(run, rowRef, columnId, legacyBinding, value, opId, baseToken);
        }
      }
      const quote = toQuotePayload(
        value,
        existingQuoteCurrency(context.workspace_id, run.state, rowRef, rowId, columnId, binding),
      );
      if (!quote.payload) return fail(quote.error ?? 'Invalid quote value.');
      const res = handleLogEvent(run.context, run.state, run.currentSeq, {
        entity_id: rowId,
        kind: 'quote',
        payload: quote.payload,
      });
      const propagated = propagateSubResult(res.result);
      if (propagated) return propagated;
      run.events.push(...res.events);
      run.currentSeq += res.events.length;
      if (res.nextState) run.state = res.nextState;
      trackAppliedForBinding(run, rowRef, rowId, columnId, binding, quote.payload as RecordValue);
      return null;
    }
    return fail(`Unsupported interaction binding '${binding.property}'.`);
  }

  // Custom row value: validate against the durable definition type so grid,
  // row form, and tool saves share one typed owner. Invalid input rejects
  // with its reason and the client retains the draft for review.
  const rowKey = `${context.workspace_id}:${rowId}`;
  const existingRow = run.state.recordsRows?.get(rowKey);
  if (!existingRow) return fail(`Row '${rowId}' not found.`, 'not_found');
  const def = run.state.fieldDefinitions?.get(`${context.workspace_id}:${columnId}`);
  let normalizedValue = value;
  if (def) {
    if (def.value_type === 'number' && value !== null && typeof value !== 'number') {
      return fail(`Column '${columnId}' needs a number. Open the row form to correct '${String(value).slice(0, 80)}'.`);
    }
    if (def.value_type === 'boolean' && value !== null && typeof value !== 'boolean') {
      return fail(`Column '${columnId}' needs true or false.`);
    }
    if (def.value_type === 'currency' && value !== null) {
      const quote = toQuotePayload(
        value,
        existingQuoteCurrency(context.workspace_id, run.state, rowRef, rowId, columnId, binding),
      );
      if (!quote.payload) return fail(quote.error ?? `Column '${columnId}' needs a valid currency amount.`);
      normalizedValue = quote.payload as RecordValue;
    }
    if (def.value_type === 'date' && value !== null && (typeof value !== 'object' || (!('local_date' in (value as object)) && !('instant' in (value as object))))) {
      return fail(`Column '${columnId}' needs a date.`);
    }
  }
  const valKey = `${context.workspace_id}:${rowId}:${columnId}`;
  const evt = createLedgerEvent(run.context, run.currentSeq++, {
    kind: 'record_cell_changed',
    payload: { row_ref: rowRef, column_id: columnId, value: normalizedValue, binding },
  });
  run.events.push(evt);
  reduceRecords(run.state, evt);
  void valKey;
  trackAppliedForBinding(run, rowRef, rowId, columnId, binding, normalizedValue);
  return null;
}

/**
 * Remove or archive the source behind a row ref: entities delete with
 * history, tasks cancel, drafts archive, interactions remove, custom rows
 * archive. Memory entries are explicitly read-only here.
 */
function applySourceRemoval(
  run: BatchRunner,
  rowRef: RecordRef,
  baseToken: string | undefined,
  opId: string,
): { result: CommandResult<RecordsBatchResultData>; events: LedgerEvent[] } | null {
  const fail = (message: string, code = 'validation_error') => rejected(`[op ${opId}] ${message}`, code);
  const rowId = run.idAliases.get(rowRef.id) ?? rowRef.id;

  if (rowRef.kind === 'memory') {
    return fail('Remembered facts are read-only in table editing. Correct or forget them from the conversation.');
  }
  if (rowRef.kind === 'entity') {
    const res = handleDeleteEntity(run.context, run.state, run.currentSeq, { entity_id: rowId, confirm: 'yes' });
    const propagated = propagateSubResult(res.result);
    if (propagated) return propagated;
    run.events.push(...res.events);
    run.currentSeq += res.events.length;
    if (res.nextState) run.state = res.nextState;
    return null;
  }
  if (rowRef.kind === 'task') {
    const res = handleUpdateTask(run.context, run.state, run.currentSeq, { task_id: rowId, status: 'cancelled' } as Parameters<typeof handleUpdateTask>[3]);
    const propagated = propagateSubResult(res.result);
    if (propagated) return propagated;
    run.events.push(...res.events);
    run.currentSeq += res.events.length;
    if (res.nextState) run.state = res.nextState;
    return null;
  }
  if (rowRef.kind === 'draft') {
    const res = handleRecordDraft(run.context, run.state, run.currentSeq, { draft_id: rowId, status: 'archived' });
    const propagated = propagateSubResult(res.result);
    if (propagated) return propagated;
    run.events.push(...res.events);
    run.currentSeq += res.events.length;
    if (res.nextState) run.state = res.nextState;
    return null;
  }
  if (rowRef.kind === 'interaction') {
    const interRow = run.state.interactions.get(rowId);
    if (!interRow) return fail(`Interaction '${rowId}' not found.`, 'not_found');
    if (baseToken && baseToken !== interRow.head_event_id) {
      const colId = interRow.kind === 'quote' ? 'value' : 'summary';
      return conflictOutcome(run, opId, rowRef, colId, baseToken, interRow.head_event_id, interactionCurrentValue(interRow), interRow.updated_at);
    }
    const res = handleRemoveInteraction(run.context, run.state, run.currentSeq, {
      interaction_id: rowId,
      expected_head_event_id: interRow.head_event_id,
    });
    const propagated = propagateSubResult(res.result);
    if (propagated) return propagated;
    run.events.push(...res.events);
    run.currentSeq += res.events.length;
    if (res.nextState) run.state = res.nextState;
    return null;
  }
  const existingRow = run.state.recordsRows?.get(`${run.context.workspace_id}:${rowId}`);
  if (!existingRow) return fail(`Row '${rowId}' not found.`, 'not_found');
  const evt = createLedgerEvent(run.context, run.currentSeq++, {
    kind: 'record_row_archived',
    payload: { row_ref: { ...rowRef, id: rowId } },
  });
  run.events.push(evt);
  reduceRecords(run.state, evt);
  return null;
}

/**
 * Translate an item.edit into the bound source: entity/task/draft fields go
 * through their canonical cells, interactions revise, custom rows set cells.
 * Memory stays explicitly read-only.
 */
function applyItemEdit(
  run: BatchRunner,
  listId: string,
  sourceRef: RecordRef,
  payload: Record<string, unknown>,
  baseToken: string | undefined,
  origin: { row_ref: RecordRef; column_id: string } | undefined,
  opId: string,
): { result: CommandResult<RecordsBatchResultData>; events: LedgerEvent[] } | null {
  const fail = (message: string, code = 'validation_error') => rejected(`[op ${opId}] ${message}`, code);
  const rowId = run.idAliases.get(sourceRef.id) ?? sourceRef.id;
  const rowRef: RecordRef = { ...sourceRef, id: rowId };

  if (sourceRef.kind === 'memory') {
    return fail('Remembered facts are read-only in table editing. Correct or forget them from the conversation.');
  }
  if (sourceRef.kind === 'interaction') {
    const interRow = run.state.interactions.get(rowId);
    if (!interRow) return fail(`Interaction '${rowId}' not found.`, 'not_found');
    if (baseToken && baseToken !== interRow.head_event_id) {
      const colId = origin?.column_id ?? (interRow.kind === 'quote' ? 'value' : 'summary');
      return conflictOutcome(run, opId, rowRef, colId, baseToken, interRow.head_event_id, interactionCurrentValue(interRow), interRow.updated_at);
    }
    const kind = typeof payload['kind'] === 'string' ? String(payload['kind']) : interRow.kind;
    if (kind !== interRow.kind) return fail(`Cannot change an entry from ${interRow.kind} to ${kind}.`);
    const fields = (payload['payload'] ?? payload) as Record<string, unknown>;
    if (!fields || typeof fields !== 'object') return fail('Interaction edit needs a payload object.');
    const res = handleReviseInteraction(run.context, run.state, run.currentSeq, {
      interaction_id: rowId,
      expected_head_event_id: interRow.head_event_id,
      kind,
      payload: fields as Record<string, unknown>,
    });
    const propagated = propagateSubResult(res.result);
    if (propagated) return propagated;
    run.events.push(...res.events);
    run.currentSeq += res.events.length;
    if (res.nextState) run.state = res.nextState;
    if (origin) {
      const newHead = run.state.interactions.get(rowId)?.head_event_id ?? String(run.currentSeq);
      trackApplied(run, rowRef, origin.column_id, (fields['text'] ?? fields['summary'] ?? '') as RecordValue, newHead);
    }
    return null;
  }
  if (sourceRef.kind === 'custom') {
    for (const [columnId, value] of Object.entries(payload)) {
      const binding = resolveBinding(run.context.workspace_id, run.state, listId, columnId, 'custom');
      if (value === null || value === undefined) continue;
      const valueCheck = validateRecordValue(value);
      if (!valueCheck.valid) return fail(`Invalid value for '${columnId}': ${valueCheck.message}`);
      if (isNoopCellEdit(run.context.workspace_id, run.state, rowRef, rowId, columnId, binding, value as RecordValue)) continue;
      const outcome = applyCellValue(run, rowRef, columnId, binding, value as RecordValue, opId, baseToken);
      if (outcome) return outcome;
    }
    return null;
  }
  for (const [fieldKey, value] of Object.entries(payload)) {
    if (fieldKey === 'kind') continue;
    const columnId = origin && Object.keys(payload).length === 1 ? origin.column_id : fieldKey;
    const binding = resolveBinding(run.context.workspace_id, run.state, listId, columnId, sourceRef.kind);
    if (value === null || value === undefined) continue;
    const outcome = applyCellValue(run, rowRef, columnId, binding, value as RecordValue, opId, baseToken);
    if (outcome) return outcome;
  }
  return null;
}

export function handleRecordsBatch(
  context: LedgerCommandContext,
  state: LedgerProjectionState,
  nextSequence: number,
  args: RecordsBatchArgs,
): {
  result: CommandResult<RecordsBatchResultData>;
  events: LedgerEvent[];
  nextState?: LedgerProjectionState;
  actionCost?: number;
} {
  if (!args || !Array.isArray(args.operations)) {
    return rejected('Missing operations array in records batch.');
  }

  // One user Save chunk stays atomic in one D1 batch: larger pastes arrive
  // as serial chunks with stable action ids, never as one unbounded commit.
  if (args.operations.length > 30) {
    return rejected('Records save chunk cannot exceed 30 operations. Split larger pastes into serial atomic chunks.');
  }

  if (args.operations.length === 0) {
    return {
      result: {
        status: 'already_applied',
        action_id: context.action_id,
        summary: 'No record operations to apply.',
        data: { save_id: args.save_id, affected_count: 0 },
      },
      events: [],
      nextState: state,
      actionCost: 0,
    };
  }

  // Validate every operation before any effect: one invalid op rejects its
  // atomic chunk and the client keeps its draft.
  for (const op of args.operations) {
    const check = validateRecordEdit(op);
    if (!check.valid) {
      const tag = check.op_id ? `[op ${check.op_id}] ` : '';
      return rejected(`${tag}${check.message}`, check.code);
    }
  }

  // Normalize intra-chunk duplicates: an identical repeat is a no-op, while
  // two different values for one cell in one chunk are contradictory.
  const cellSetFirst = new Map<string, string>();
  const skippedOpIds = new Set<string>();
  for (const op of args.operations) {
    if (op.op !== 'cell.set') continue;
    const key = `${op.row_ref.kind}:${op.row_ref.id}:${op.column_id}`;
    const fingerprint = JSON.stringify(op.value ?? null);
    const first = cellSetFirst.get(key);
    if (first === undefined) {
      cellSetFirst.set(key, fingerprint);
    } else if (first === fingerprint) {
      skippedOpIds.add(op.op_id);
    } else {
      return rejected(
        `[op ${op.op_id}] Contradictory duplicate: cell '${op.column_id}' is set twice with different values in one save.`,
      );
    }
  }

  // Fold same-chunk cell values into new-row creations: the normal UI stages
  // row.create separately from its cell values, so the creation handler would
  // otherwise reject a nameless row before the later cell op can supply it.
  // Merged values are validated by the creation path; the later cell op then
  // applies as a no-op or a genuine correction against the remapped id.
  const createdRowIds = new Set(
    args.operations.filter((op) => op.op === 'row.create').map((op) => `${op.row_ref.kind}:${op.row_ref.id}`),
  );
  const foldedInitialValues = new Map<string, Record<string, RecordValue>>();
  if (createdRowIds.size > 0) {
    for (const op of args.operations) {
      if (op.op !== 'cell.set' || skippedOpIds.has(op.op_id)) continue;
      const key = `${op.row_ref.kind}:${op.row_ref.id}`;
      if (!createdRowIds.has(key)) continue;
      let merged = foldedInitialValues.get(key);
      if (!merged) {
        merged = {};
        foldedInitialValues.set(key, merged);
      }
      merged[op.column_id] = op.value;
    }
    for (const op of args.operations) {
      if (op.op !== 'row.create') continue;
      const key = `${op.row_ref.kind}:${op.row_ref.id}`;
      const folded = foldedInitialValues.get(key);
      if (!folded || Object.keys(folded).length === 0) continue;
      op.initial_values = { ...(op.initial_values ?? {}), ...folded };
    }
  }

  ensureRecordsState(state);
  const run: BatchRunner = {
    context,
    saveId: args.save_id,
    state,
    currentSeq: nextSequence,
    events: [],
    affectedValues: [],
    idAliases: new Map<string, string>(),
    deferred: [],
  };
  let appliedCount = 0;

  for (const op of args.operations) {
    if (skippedOpIds.has(op.op_id)) continue;
    const eventsBefore = run.events.length;
    const fail = (message: string, code = 'validation_error') => rejected(`[op ${op.op_id}] ${message}`, code);

    switch (op.op) {
      case 'cell.set':
      case 'cell.clear': {
        const rowId = run.idAliases.get(op.row_ref.id) ?? op.row_ref.id;
        const rowRef: RecordRef = { ...op.row_ref, id: rowId };
        const value = op.op === 'cell.set' ? op.value : null;
        const binding = resolveBinding(context.workspace_id, run.state, args.list_id, op.column_id, op.row_ref.kind);

        const readOnly = readOnlyColumnMessage(args.list_id, op.column_id);
        if (readOnly) return fail(readOnly);
        if (op.op === 'cell.set' && isNoopCellEdit(context.workspace_id, run.state, op.row_ref, rowId, op.column_id, binding, value)) {
          break;
        }
        if (op.op === 'cell.clear' && binding.kind === 'interaction') {
          return fail('Clearing a latest note or quote needs its entry removed. Remove the entry instead.');
        }
        const outcome = applyCellValue(run, rowRef, op.column_id, binding, value, op.op_id, op.base_token);
        if (outcome) return outcome;
        break;
      }

      case 'item.edit': {
        const outcome = applyItemEdit(run, args.list_id, op.source_ref, op.payload, op.base_token, op.origin, op.op_id);
        if (outcome) return outcome;
        break;
      }

      case 'item.remove': {
        const outcome = applySourceRemoval(run, op.source_ref, op.base_token, op.op_id);
        if (outcome) return outcome;
        break;
      }

      case 'row.create': {
        const list = run.state.recordsLists?.get(`${context.workspace_id}:${op.list_id}`);
        // A durable list definition wins; otherwise the row kind decides, so
        // a task or draft staged from another list still lands canonically.
        const sourceKind = list?.source_kind
          || (op.list_id === 'leads' ? 'entity'
            : op.list_id === 'tasks' || op.row_ref.kind === 'task' ? 'task'
              : op.list_id === 'drafts' || op.row_ref.kind === 'draft' ? 'draft'
                : op.list_id === 'notes' || op.row_ref.kind === 'interaction' ? 'interaction' : 'custom');

        if (sourceKind === 'entity') {
          const initialName = String(
            op.initial_values?.['name'] ||
              op.initial_values?.['leads:name'] ||
              '',
          ).trim();
          if (!initialName) {
            return fail('Name the record before saving. Empty leads are not created.');
          }
          let initialStatus = (op.initial_values?.['status'] ||
            op.initial_values?.['leads:status']) as LeadStatus | undefined;
          if (typeof initialStatus === 'string') {
            const normalized = initialStatus.toLowerCase().replace(/lead/i, '').trim();
            if (['new', 'cold', 'warm', 'hot', 'won', 'lost', 'deprioritized'].includes(normalized)) {
              initialStatus = normalized as LeadStatus;
            }
          }
          const res = handleCreateEntity(run.context, run.state, run.currentSeq, {
            name: initialName,
            initial_status: initialStatus,
          });
          const propagated = propagateSubResult(res.result);
          if (propagated) return propagated;
          run.events.push(...res.events);
          run.currentSeq += res.events.length;
          if (res.nextState) run.state = res.nextState;

          const createdEntityId = res.result.data?.entity_id || op.row_ref.id;
          run.idAliases.set(op.row_ref.id, createdEntityId);
          trackAppliedForBinding(
            run,
            { kind: 'entity', id: createdEntityId },
            createdEntityId,
            'name',
            { kind: 'entity_property', property: 'name' },
            initialName,
          );

          if (op.initial_values) {
            for (const [k, v] of Object.entries(op.initial_values)) {
              if (k === 'name' || k === 'status' || k === 'leads:name' || k === 'leads:status' || v === null || v === undefined || v === '') continue;
              if (k === 'phone' || k === 'leads:phone' || (k === 'contact' && !String(v).includes('@'))) {
                if (!run.state.contacts) run.state.contacts = new Map();
                const cRes = handleChangeContact(run.context, run.state, run.currentSeq, {
                  entity_id: createdEntityId,
                  operation: 'save',
                  method: 'phone',
                  value: String(v),
                });
                const cPropagated = propagateSubResult(cRes.result);
                if (cPropagated) return cPropagated;
                run.events.push(...cRes.events);
                run.currentSeq += cRes.events.length;
                if (cRes.nextState) run.state = cRes.nextState;
                trackAppliedForBinding(run, { kind: 'entity', id: createdEntityId }, createdEntityId, 'phone', { kind: 'entity_contact', method: 'phone' }, String(v));
              } else if (k === 'email' || k === 'leads:email' || (k === 'contact' && String(v).includes('@'))) {
                if (!run.state.contacts) run.state.contacts = new Map();
                const cRes = handleChangeContact(run.context, run.state, run.currentSeq, {
                  entity_id: createdEntityId,
                  operation: 'save',
                  method: 'email',
                  value: String(v),
                });
                const cPropagated = propagateSubResult(cRes.result);
                if (cPropagated) return cPropagated;
                run.events.push(...cRes.events);
                run.currentSeq += cRes.events.length;
                if (cRes.nextState) run.state = cRes.nextState;
                trackAppliedForBinding(run, { kind: 'entity', id: createdEntityId }, createdEntityId, 'email', { kind: 'entity_contact', method: 'email' }, String(v));
              } else if (k === 'notes' || k === 'leads:notes') {
                const nRes = handleLogEvent(run.context, run.state, run.currentSeq, {
                  entity_id: createdEntityId,
                  kind: 'note',
                  payload: { text: String(v) },
                });
                const nPropagated = propagateSubResult(nRes.result);
                if (nPropagated) return nPropagated;
                run.events.push(...nRes.events);
                run.currentSeq += nRes.events.length;
                if (nRes.nextState) run.state = nRes.nextState;
                trackAppliedForBinding(run, { kind: 'entity', id: createdEntityId }, createdEntityId, 'notes', { kind: 'interaction', property: 'latest_note' }, String(v));
              } else if (k === 'value' || k === 'leads:value' || k === 'quote' || k === 'leads:quote') {
                const quote = toQuotePayload(v as RecordValue, 'USD');
                if (!quote.payload) return fail(quote.error ?? 'Invalid quote value.');
                const qRes = handleLogEvent(run.context, run.state, run.currentSeq, {
                  entity_id: createdEntityId,
                  kind: 'quote',
                  payload: quote.payload,
                });
                const qPropagated = propagateSubResult(qRes.result);
                if (qPropagated) return qPropagated;
                run.events.push(...qRes.events);
                run.currentSeq += qRes.events.length;
                if (qRes.nextState) run.state = qRes.nextState;
                trackAppliedForBinding(run, { kind: 'entity', id: createdEntityId }, createdEntityId, 'value', { kind: 'interaction', property: 'latest_quote' }, quote.payload as RecordValue);
              } else {
                const fieldName = k.replace(/^leads:/, '');
                const def = run.state.fieldDefinitions?.get(`${context.workspace_id}:${fieldName}`);
                let fieldWriteVal: unknown = typeof v === 'string' ? v : v;
                if (def?.value_type === 'currency') {
                  const quote = toQuotePayload(v as RecordValue, 'USD');
                  if (!quote.payload) return fail(quote.error ?? 'Invalid currency amount.');
                  fieldWriteVal = quote.payload;
                } else if (def?.value_type !== 'number' && def?.value_type !== 'boolean' && typeof v !== 'string') {
                  fieldWriteVal = String(v);
                }
                const fRes = handleSetField(run.context, run.state, run.currentSeq, {
                  entity_id: createdEntityId,
                  field_name: fieldName,
                  value: fieldWriteVal,
                });
                const fPropagated = propagateSubResult(fRes.result);
                if (fPropagated) return fPropagated;
                run.events.push(...fRes.events);
                run.currentSeq += fRes.events.length;
                if (fRes.nextState) run.state = fRes.nextState;
                trackAppliedForBinding(
                  run,
                  { kind: 'entity', id: createdEntityId },
                  createdEntityId,
                  k,
                  { kind: 'entity_field', field_id: fieldName, field_name: fieldName },
                  fieldWriteVal as RecordValue,
                );
              }
            }
          }
        } else if (sourceKind === 'task') {
          const title = String(op.initial_values?.['title'] || op.initial_values?.['tasks:title'] || '').trim();
          if (!title) {
            return fail('Give the task a title before saving.');
          }
          const assigneeRaw = op.initial_values?.['assignee_user_id'] ?? op.initial_values?.['assignee'] ?? op.initial_values?.['tasks:assignee'];
          const entityRaw = op.initial_values?.['entity_id'] ?? op.initial_values?.['entity'];
          const res = handleCreateTask(run.context, run.state, run.currentSeq, {
            title,
            entity_id: typeof entityRaw === 'string' && entityRaw ? entityRaw : null,
            assignee_user_id: typeof assigneeRaw === 'string' && assigneeRaw ? assigneeRaw : undefined,
            due: (op.initial_values?.['due'] || op.initial_values?.['tasks:due']) as TaskDue | undefined,
            explicit_no_deadline: !op.initial_values?.['due'] && !op.initial_values?.['tasks:due'],
          });
          const propagated = propagateSubResult(res.result);
          if (propagated) return propagated;
          run.events.push(...res.events);
          run.currentSeq += res.events.length;
          if (res.nextState) run.state = res.nextState;
          const createdTaskId = res.result.data?.task_id;
          if (createdTaskId) {
            run.idAliases.set(op.row_ref.id, createdTaskId);
          }
        } else if (sourceKind === 'draft') {
          const content = String(op.initial_values?.['content_text'] || op.initial_values?.['drafts:content_text'] || '').trim();
          if (!content) {
            return fail('Write the draft message before saving.');
          }
          const channelValue = String(op.initial_values?.['channel'] || op.initial_values?.['drafts:channel'] || 'whatsapp');
          const recipientRaw = op.initial_values?.['recipient_address'] ?? op.initial_values?.['recipient'] ?? op.initial_values?.['drafts:recipient_address'];
          const entityRaw = op.initial_values?.['entity_id'] ?? op.initial_values?.['entity'];
          const res = handleRecordDraft(run.context, run.state, run.currentSeq, {
            content_text: content,
            channel: (['whatsapp', 'email', 'sms', 'other'].includes(channelValue)
              ? channelValue
              : 'whatsapp') as 'whatsapp' | 'email' | 'sms' | 'other',
            recipient_address: typeof recipientRaw === 'string' && recipientRaw ? recipientRaw : null,
            entity_id: typeof entityRaw === 'string' && entityRaw ? entityRaw : null,
          });
          const propagated = propagateSubResult(res.result);
          if (propagated) return propagated;
          run.events.push(...res.events);
          run.currentSeq += res.events.length;
          if (res.nextState) run.state = res.nextState;
          const createdDraftId = res.result.data?.draft_id;
          if (createdDraftId) {
            run.idAliases.set(op.row_ref.id, createdDraftId);
          }
        } else if (sourceKind === 'interaction') {
          // Notes-list rows are logged entries, optionally attached to an
          // entity. An empty entry is rejected instead of saved blank.
          const text = String(
            op.initial_values?.['text'] || op.initial_values?.['summary'] || op.initial_values?.['notes'] || '',
          ).trim();
          if (!text) {
            return fail('Write the note before saving.');
          }
          const entityRef = op.initial_values?.['entity_id'] ?? op.initial_values?.['entity'];
          const res = handleLogEvent(run.context, run.state, run.currentSeq, {
            entity_id: typeof entityRef === 'string' && entityRef ? entityRef : null,
            kind: 'note',
            payload: { text },
          });
          const propagated = propagateSubResult(res.result);
          if (propagated) return propagated;
          run.events.push(...res.events);
          run.currentSeq += res.events.length;
          if (res.nextState) run.state = res.nextState;
          const createdRoot = res.result.data && typeof res.result.data === 'object'
            ? (res.result.data as { event_id?: string }).event_id : undefined;
          if (createdRoot) {
            run.idAliases.set(op.row_ref.id, createdRoot);
            trackAppliedForBinding(
              run,
              { kind: 'interaction', id: createdRoot },
              createdRoot,
              'summary',
              { kind: 'interaction', property: 'latest_note' },
              text,
            );
          }
        } else {
          // Custom row: client IDs are scoped to this workspace and collide loudly.
          const existingRow = run.state.recordsRows?.get(`${context.workspace_id}:${op.row_ref.id}`);
          if (existingRow && existingRow.status === 'active') {
            return fail(`Row '${op.row_ref.id}' already exists.`, 'collision');
          }
          let normalizedInitialValues = op.initial_values;
          if (op.initial_values) {
            const nextInitial: Record<string, RecordValue> = {};
            for (const [colId, val] of Object.entries(op.initial_values)) {
              const def = run.state.fieldDefinitions?.get(`${context.workspace_id}:${colId}`);
              if (def?.value_type === 'currency' && val !== null && val !== undefined) {
                const quote = toQuotePayload(val, 'USD');
                if (!quote.payload) return fail(quote.error ?? `Column '${colId}' needs a valid currency amount.`);
                nextInitial[colId] = quote.payload as RecordValue;
              } else {
                nextInitial[colId] = val;
              }
            }
            normalizedInitialValues = nextInitial;
          }
          const evt = createLedgerEvent(run.context, run.currentSeq++, {
            kind: 'record_row_created',
            payload: {
              list_id: op.list_id,
              row_ref: op.row_ref,
              initial_values: normalizedInitialValues,
            },
          });
          run.events.push(evt);
          reduceRecords(run.state, evt);
          run.idAliases.set(op.row_ref.id, op.row_ref.id);
          if (normalizedInitialValues) {
            for (const [colId, val] of Object.entries(normalizedInitialValues)) {
              if (val !== undefined) {
                trackAppliedForBinding(
                  run,
                  { kind: 'custom', id: op.row_ref.id },
                  op.row_ref.id,
                  colId,
                  { kind: 'custom_row_value', column_id: colId },
                  val,
                );
              }
            }
          }
        }
        break;
      }

      case 'row.remove': {
        const outcome = applySourceRemoval(run, op.row_ref, op.base_token, op.op_id);
        if (outcome) return outcome;
        break;
      }

      case 'row.restore': {
        if (op.row_ref.kind !== 'custom') {
          return fail('Only custom rows restore here. Entity, task, draft, and interaction recovery uses Undo.');
        }
        const existingRow = run.state.recordsRows?.get(`${context.workspace_id}:${op.row_ref.id}`);
        if (!existingRow) return fail(`Row '${op.row_ref.id}' not found.`, 'not_found');
        if (existingRow.status === 'active') break;
        const evt = createLedgerEvent(run.context, run.currentSeq++, {
          kind: 'record_row_restored',
          payload: { row_ref: op.row_ref },
        });
        run.events.push(evt);
        reduceRecords(run.state, evt);
        break;
      }

      case 'field.create': {
        const fieldKey = `${context.workspace_id}:${op.field_id}`;
        if (run.state.fieldDefinitions?.get(fieldKey)) {
          return fail(`Field '${op.field_id}' already exists.`, 'collision');
        }
        const evtDef = createLedgerEvent(run.context, run.currentSeq++, {
          kind: 'field_definition_created',
          payload: {
            field_id: op.field_id,
            label: op.label,
            type: op.type,
            options: op.options,
          },
        });
        run.events.push(evtDef);
        reduceRecords(run.state, evtDef);

        if (op.list_id) {
          const colId = op.field_id;
          const evtCol = createLedgerEvent(run.context, run.currentSeq++, {
            kind: 'record_column_created',
            payload: {
              column_id: colId,
              list_id: op.list_id,
              name: op.label,
              type: op.type,
              options: op.options,
              field_id: op.field_id,
            },
          });
          run.events.push(evtCol);
          reduceRecords(run.state, evtCol);
        }
        break;
      }

      case 'field.update': {
        const existing = run.state.fieldDefinitions?.get(`${context.workspace_id}:${op.field_id}`);
        if (!existing) return fail(`Field '${op.field_id}' not found.`, 'not_found');
        // Incompatible conversions keep their originals: create a successor
        // definition instead of reinterpreting stored values in place.
        if (op.type) {
          const nextStorage = fieldStorageType(op.type);
          if (nextStorage && nextStorage !== existing.value_type) {
            return fail(`Changing '${op.field_id}' from ${existing.value_type} to ${nextStorage} would reinterpret saved values. Create a new field instead; the original stays intact.`);
          }
        }
        const evt = createLedgerEvent(run.context, run.currentSeq++, {
          kind: 'field_definition_updated',
          payload: {
            field_id: op.field_id,
            label: op.label,
            type: op.type,
            options: op.options,
          },
        });
        run.events.push(evt);
        reduceRecords(run.state, evt);
        break;
      }

      case 'field.archive':
      case 'field.restore': {
        const colKey = `${context.workspace_id}:${op.field_id}`;
        const directCol = run.state.recordsListColumns?.get(colKey);
        let resolvedColumnId: string | null = directCol ? op.field_id : null;
        if (!resolvedColumnId && run.state.recordsListColumns) {
          for (const col of run.state.recordsListColumns.values()) {
            if (col.field_id === op.field_id) {
              resolvedColumnId = col.id;
              break;
            }
          }
        }
        const existingDef = run.state.fieldDefinitions?.get(colKey);
        if (!resolvedColumnId && !existingDef) return fail(`Field '${op.field_id}' not found.`, 'not_found');
        const evt = createLedgerEvent(run.context, run.currentSeq++, {
          kind: op.op === 'field.archive' ? 'record_column_archived' : 'record_column_restored',
          payload: { column_id: resolvedColumnId ?? op.field_id },
        });
        run.events.push(evt);
        reduceRecords(run.state, evt);
        break;
      }

      case 'list.create': {
        const listKey = `${context.workspace_id}:${op.list_id}`;
        if (run.state.recordsLists?.get(listKey)) {
          return fail(`List '${op.list_id}' already exists.`, 'collision');
        }
        const evt = createLedgerEvent(run.context, run.currentSeq++, {
          kind: 'record_list_created',
          payload: {
            list_id: op.list_id,
            name: op.name,
            source_kind: op.source_kind,
          },
        });
        run.events.push(evt);
        reduceRecords(run.state, evt);
        break;
      }

      case 'list.update':
      case 'list.archive':
      case 'list.restore': {
        const existing = run.state.recordsLists?.get(`${context.workspace_id}:${op.list_id}`);
        if (!existing) return fail(`List '${op.list_id}' not found.`, 'not_found');
        const kind = op.op === 'list.update' ? 'record_list_updated'
          : op.op === 'list.archive' ? 'record_list_archived' : 'record_list_restored';
        const evt = createLedgerEvent(run.context, run.currentSeq++, {
          kind,
          payload: {
            list_id: op.list_id,
            name: op.op === 'list.update' ? (op.name ?? existing.name) : existing.name,
          },
        });
        run.events.push(evt);
        reduceRecords(run.state, evt);
        break;
      }

      case 'calculation.define': {
        const existing = run.state.fieldDefinitions?.get(`${context.workspace_id}:${op.field_id}`);
        if (!existing) return fail(`Field '${op.field_id}' not found. Define the field before its calculation.`, 'not_found');
        // The rule output must match the field's stored type: numbers derive
        // numbers, currency derives currency.
        const expectedStorage = op.expression_tree.output_type === 'currency' ? 'currency' : 'number';
        if (existing.value_type !== expectedStorage) {
          return fail(`Calculation output ${op.expression_tree.output_type} does not match '${op.field_id}' stored as ${existing.value_type}.`);
        }
        // References must resolve to known definitions (already saved or
        // created earlier in this same batch), never to future guesses.
        const missing = collectCalculationRefs(op.expression_tree.expression).filter(
          (refId) => !run.state.fieldDefinitions?.has(`${context.workspace_id}:${refId}`),
        );
        if (missing.length > 0) {
          return fail(`Calculation references unknown fields: ${missing.join(', ')}. Define inputs first.`);
        }
        const evt = createLedgerEvent(run.context, run.currentSeq++, {
          kind: 'calculation_defined',
          payload: {
            field_id: op.field_id,
            expression_tree: op.expression_tree,
            description: op.description,
          },
        });
        run.events.push(evt);
        reduceRecords(run.state, evt);
        break;
      }

      default:
        return fail(`Unsupported operation '${(op as { op: string }).op}'.`, 'unsupported_operation');
    }
    if (run.events.length > eventsBefore) appliedCount++;
  }

  for (const event of run.events) {
    reduceBusinessDetails(run.state, event);
  }

  // Versions resolve here, after every reducer has touched final state, so
  // acknowledgments carry the exact token a follow-up edit must present.
  resolveDeferredVersions(run);

  // Every operation matched saved state: pin the logical action without a
  // business event, revision, or quota effect.
  if (appliedCount === 0) {
    return {
      result: {
        status: 'already_applied',
        action_id: context.action_id,
        summary: 'No record changes: every operation already matched the saved state.',
        data: { save_id: args.save_id, affected_count: 0 },
      },
      events: [],
      nextState: run.state,
      actionCost: 0,
    };
  }

  return {
    result: {
      status: 'applied',
      action_id: context.action_id,
      affected_resource_ids: [args.list_id],
      summary: `Applied ${appliedCount} record edit operations to list '${args.list_id}'.`,
      data: {
        save_id: args.save_id,
        affected_count: appliedCount,
        affected_values: run.affectedValues,
        id_mappings: Object.fromEntries(run.idAliases),
      },
    },
    events: run.events,
    nextState: run.state,
    actionCost: Math.max(1, args.operations.length),
  };
}
