/**
 * Scoped recoverable records draft (R16 Slice C).
 * Normalized authoritative base + RecordEdit overlay feeds the grid, list,
 * inspector, and save patches. One hook instance owns one
 * (user, workspace, list) scope; switching scopes switches instances so
 * drafts never leak across lists, workspaces, or accounts.
 *
 * Undo/redo are grouped operation sets over the op log (LIFO with
 * created-row cascading); overlay recomputes purely from base + ops.
 * Persistence is best-effort through recordsDraftStore; memory editing
 * always works and reports limited recovery when storage is unavailable.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  RecordCell,
  RecordColumn,
  RecordEdit,
  RecordRef,
  RecordRow,
  RecordValue,
} from '@otis/contracts';
import { currencyFractionDigits, quoteMajorUnits, validateRecordEdit, validateRecordsContext } from '@otis/contracts';
import type { RecordsContext } from '@otis/contracts';
import {
  clearRecordsDraft,
  isRecordsDraftDurable,
  loadRecordsDraft,
  storeRecordsDraft,
} from './recordsDraftStore.js';

export interface RecordsBase {
  revision: number;
  rows: RecordRow[];
  columns: RecordColumn[];
  lists: Array<{ id: string; name: string; source_kind: string }>;
}

export interface DraftGroup {
  id: string;
  opIds: string[];
  label: string;
  ops: RecordEdit[];
  replaced?: RecordEdit[];
}

export interface ConflictInfo {
  opId: string | null;
  message: string;
  columnId?: string;
  rowRef?: RecordRef;
  yourValue?: RecordValue;
  currentValue?: RecordValue;
  currentDisplay?: string;
  currentToken?: string;
  updatedAt?: string;
}

export interface SaveManifest {
  saveId: string;
  actionId: string;
  opIds: string[];
  operations: RecordEdit[];
  listId: string;
  chunkIndex: number;
  chunkCount: number;
}

export type SaveStatus =
  | { status: 'clean' }
  | { status: 'saving'; manifest: SaveManifest }
  | { status: 'unknown'; manifest: SaveManifest; message: string }
  | { status: 'conflict'; info: ConflictInfo }
  | { status: 'error'; message: string };

export interface OverlayRow extends RecordRow {
  provisional?: boolean;
  removed?: boolean;
}

function newOpId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
}

/**
 * Predecessor for a coalesced cell edit group: always the value from before
 * the group started, never intermediates and never the just-displaced edit.
 * Undo of `one → two → three` therefore restores the pre-`one` baseline
 * instead of staging a competing `one`. An empty and an unset predecessor
 * both mean "nothing unsaved before this group".
 */
export function mergeEditPredecessors(
  lastReplaced: RecordEdit[] | undefined,
): RecordEdit[] {
  return lastReplaced ?? [];
}

/** Best-effort display text for a semantic value (server owns canonical formatting). */
export function displayValue(value: RecordValue): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'object') {
    if ('amount' in value && 'currency' in value) {
      const amount = Number((value as { amount: number }).amount);
      const currency = String((value as { currency: string }).currency).toUpperCase();
      if (Number.isFinite(amount) && currency) {
        const digits = currencyFractionDigits(currency);
        const major = quoteMajorUnits(amount, currency);
        return `${currency} ${major.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
      }
    }
    if ('local_date' in value) return String((value as { local_date: string }).local_date);
    if ('instant' in value) return String((value as { instant: string }).instant).slice(0, 16).replace('T', ' ');
    if ('kind' in value) {
      const due = value as Record<string, unknown>;
      if (due['kind'] === 'date') return String(due['local_date'] ?? '');
      if (due['kind'] === 'instant') return String(due['at'] ?? '').slice(0, 16).replace('T', ' ');
    }
    return JSON.stringify(value);
  }
  return String(value);
}

function valuesEqual(a: RecordValue, b: RecordValue): boolean {
  if (a === b) return true;
  const na = a ?? null;
  const nb = b ?? null;
  if (na === nb) return true;
  if (typeof na !== 'object' || typeof nb !== 'object' || na === null || nb === null) return false;
  return JSON.stringify(na) === JSON.stringify(nb);
}

function opTargetsRow(op: RecordEdit, rowId: string): boolean {
  switch (op.op) {
    case 'cell.set':
    case 'cell.clear':
    case 'row.remove':
    case 'row.restore':
      return op.row_ref.id === rowId;
    case 'item.edit':
    case 'item.remove':
      return op.source_ref.id === rowId;
    case 'row.create':
      return op.row_ref.id === rowId;
    default:
      return false;
  }
}

/**
 * Pure overlay: base rows/columns plus the op log. Unknown op targets are
 * ignored for display (the server rejects them honestly at save).
 * Uses lazy copy-on-write so single-cell edits only clone the touched row.
 */
export function applyOpsToBase(
  base: RecordsBase,
  ops: RecordEdit[],
): { rows: OverlayRow[]; columns: RecordColumn[]; removedIds: Set<string>; pendingLists: Array<{ id: string; name: string; source_kind: string }> } {
  if (ops.length === 0) {
    return {
      rows: base.rows,
      columns: base.columns,
      removedIds: new Set<string>(),
      pendingLists: base.lists ?? [],
    };
  }

  const baseRowMap = new Map<string, RecordRow>();
  const rows = new Map<string, OverlayRow>();
  for (const row of base.rows) {
    baseRowMap.set(row.id, row);
    rows.set(row.id, row);
  }
  let columns = base.columns;
  let columnsCloned = false;
  const ensureColumns = (): RecordColumn[] => {
    if (!columnsCloned) {
      columns = [...base.columns];
      columnsCloned = true;
    }
    return columns;
  };

  const removedIds = new Set<string>();
  const createdOrder: string[] = [];
  let pendingLists = base.lists ?? [];
  let listsCloned = false;
  const ensureLists = (): Array<{ id: string; name: string; source_kind: string }> => {
    if (!listsCloned) {
      pendingLists = (base.lists ?? []).map((l) => ({ ...l }));
      listsCloned = true;
    }
    return pendingLists;
  };

  const getMutableRow = (rowId: string): OverlayRow | null => {
    if (removedIds.has(rowId)) return null;
    const current = rows.get(rowId);
    if (!current) return null;
    if (current === baseRowMap.get(rowId)) {
      const cloned: OverlayRow = { ...current };
      rows.set(rowId, cloned);
      return cloned;
    }
    return current;
  };

  for (const op of ops) {
    switch (op.op) {
      case 'cell.set': {
        const row = getMutableRow(op.row_ref.id);
        if (!row) break;
        const display = displayValue(op.value);
        row.cells = { ...row.cells, [op.column_id]: display };
        const baseCell = baseRowMap.get(row.id)?.record_cells?.[op.column_id] ?? null;
        row.record_cells = {
          ...row.record_cells,
          [op.column_id]: {
            value: op.value,
            state: baseCell?.state ?? 'clear',
            version: baseCell?.version ?? 'draft',
            binding: baseCell?.binding ?? { kind: 'custom_row_value', column_id: op.column_id },
            editable: baseCell?.editable ?? true,
          },
        };
        break;
      }
      case 'cell.clear': {
        const row = getMutableRow(op.row_ref.id);
        if (!row) break;
        const nextCells = { ...row.cells };
        delete nextCells[op.column_id];
        row.cells = nextCells;
        const baseCell = baseRowMap.get(row.id)?.record_cells?.[op.column_id] ?? null;
        if (baseCell) {
          row.record_cells = { ...row.record_cells, [op.column_id]: { ...baseCell, value: null } };
        } else if (row.record_cells) {
          const nextRecordCells = { ...row.record_cells };
          delete nextRecordCells[op.column_id];
          row.record_cells = nextRecordCells;
        }
        break;
      }
      case 'row.create': {
        if (rows.has(op.row_ref.id)) break;
        const cells: Record<string, string> = {};
        const recordCells: Record<string, RecordCell> = {};
        for (const [key, value] of Object.entries(op.initial_values ?? {})) {
          cells[key] = displayValue(value as RecordValue);
          recordCells[key] = {
            value: value as RecordValue,
            state: 'clear',
            version: 'draft',
            binding: { kind: 'custom_row_value', column_id: key },
            editable: true,
          };
        }
        rows.set(op.row_ref.id, {
          id: op.row_ref.id,
          ref: op.row_ref,
          cells,
          record_cells: recordCells,
          provisional: true,
        });
        createdOrder.push(op.row_ref.id);
        break;
      }
      case 'row.remove': {
        if (rows.has(op.row_ref.id)) removedIds.add(op.row_ref.id);
        break;
      }
      case 'row.restore': {
        removedIds.delete(op.row_ref.id);
        break;
      }
      case 'item.edit': {
        const row = getMutableRow(op.source_ref.id);
        if (!row) break;
        const payload = op.payload as Record<string, RecordValue>;
        const nextCells = { ...row.cells };
        for (const [key, value] of Object.entries(payload)) {
          nextCells[key] = displayValue(value);
        }
        row.cells = nextCells;
        break;
      }
      case 'item.remove': {
        if (rows.has(op.source_ref.id)) removedIds.add(op.source_ref.id);
        break;
      }
      case 'field.create': {
        if (!columns.some((c) => c.id === op.field_id)) {
          ensureColumns().push({
            id: op.field_id,
            name: op.label,
            type: op.type,
            binding: { kind: 'custom_row_value', column_id: op.field_id },
            capabilities: { sortable: true, filterable: true, editable: true },
          });
        }
        break;
      }
      case 'field.update': {
        columns = ensureColumns().map((c) => (c.id === op.field_id
          ? { ...c, name: op.label ?? c.name, type: op.type ?? c.type }
          : c));
        break;
      }
      case 'field.archive': {
        columns = ensureColumns().filter((c) => c.id !== op.field_id);
        break;
      }
      case 'field.restore': {
        break;
      }
      case 'list.create': {
        if (!pendingLists.some((l) => l.id === op.list_id)) {
          ensureLists().push({ id: op.list_id, name: op.name, source_kind: op.source_kind });
        }
        break;
      }
      case 'list.update': {
        const lists = ensureLists();
        const existing = lists.find((l) => l.id === op.list_id);
        if (existing && op.name) existing.name = op.name;
        break;
      }
      default:
        break;
    }
  }

  let ordered: OverlayRow[];
  if (createdOrder.length === 0) {
    ordered = [...rows.values()];
  } else {
    const createdSet = new Set(createdOrder);
    ordered = [];
    for (const id of createdOrder) {
      const created = rows.get(id);
      if (created) ordered.push(created);
    }
    for (const row of rows.values()) {
      if (!createdSet.has(row.id)) ordered.push(row);
    }
  }
  return { rows: ordered, columns, removedIds, pendingLists };
}

/**
 * Merge a durable assistant patch onto the authoritative base: drop invalid
 * ops, attach saved preconditions so the later manual save still conflicts
 * honestly, and leave provisional rows precondition-free. Pure and
 * single-application by patch id at the call site.
 */
export function mergeRecordsPatch(
  baseRows: RecordRow[],
  operations: RecordEdit[],
): RecordEdit[] {
  const staged: RecordEdit[] = [];
  for (const op of operations) {
    const check = validateRecordEdit(op);
    if (!check.valid) continue;
    if ((op.op === 'cell.set' || op.op === 'cell.clear') && op.base_token === undefined) {
      const row = baseRows.find((r) => r.id === op.row_ref.id);
      const version = row?.record_cells?.[op.column_id]?.version;
      staged.push(version && version !== 'draft' ? { ...op, base_token: version } : op);
    } else {
      staged.push(op);
    }
  }
  return staged;
}

export interface RecordsContextInput {
  listId: string;
  draftId: string;
  generation: number;
  dirty: boolean;
  selectedRows: RecordRef[];
  visibleRows: RecordRef[];
  columnIds: string[];
  search: string;
  sort: { column_id: string; direction: 'asc' | 'desc' };
  operations: RecordEdit[];
}

/**
 * Build the frozen assistant target for a turn composed beside the grid.
 * Called once per send; returns null instead of a malformed target so
 * ordinary chat never invents table scope. An oversized delta retains its
 * draft target without the inline delta and asks for a narrower scope,
 * instead of silently dropping draft write protection.
 */
export function buildRecordsContext(input: RecordsContextInput): RecordsContext | null {
  try {
    const ops = input.operations;
    const omitted = ops.length > 100;
    const context: RecordsContext = {
      list_id: input.listId,
      target: input.dirty
        ? { mode: 'draft', draft_id: input.draftId, generation: input.generation }
        : { mode: 'saved' },
      selected_rows: input.selectedRows.slice(0, 200),
      selected_columns: input.columnIds.slice(0, 200),
      visible_row_order: input.visibleRows.slice(0, 200),
      query: {
        list_id: input.listId,
        ...(input.search ? { search: input.search } : {}),
        sort: { column_id: input.sort.column_id, direction: input.sort.direction },
      },
      ...(ops.length > 0 ? { draft_delta: ops.slice(0, 100) } : {}),
      ...(omitted ? { draft_delta_omitted: true as const } : {}),
    };
    const check = validateRecordsContext(context);
    if (check.valid) return context;
    const tooLarge = !check.valid && check.message.includes('over the') && check.message.includes('inline limit');
    if (tooLarge) {
      const narrowed: RecordsContext = {
        ...context,
        selected_rows: context.selected_rows.slice(0, 20),
        selected_columns: context.selected_columns.slice(0, 20),
        visible_row_order: context.visible_row_order.slice(0, 20),
      };
      delete (narrowed as { draft_delta?: unknown }).draft_delta;
      if (ops.length > 0) narrowed.draft_delta_omitted = true;
      const recheck = validateRecordsContext(narrowed);
      return recheck.valid ? narrowed : null;
    }
    return null;
  } catch {
    return null;
  }
}

export interface UseRecordsDraftOptions {
  userId: string;
  workspaceId: string;
  listId: string;
  base: RecordsBase;
}

export interface RecordsDraftApi {
  draftId: string;
  generation: number;
  ops: RecordEdit[];
  rows: OverlayRow[];
  columns: RecordColumn[];
  removedIds: Set<string>;
  pendingLists: Array<{ id: string; name: string; source_kind: string }>;
  dirtyCount: number;
  canUndo: boolean;
  canRedo: boolean;
  saveStatus: SaveStatus;
  storageDurable: boolean;
  setCell: (rowRef: RecordRef, columnId: string, value: RecordValue) => void;
  clearCell: (rowRef: RecordRef, columnId: string) => void;
  createRow: (kind: RecordRef['kind'], initialValues?: Record<string, RecordValue>) => string;
  removeRow: (rowRef: RecordRef) => void;
  restoreRow: (rowRef: RecordRef) => void;
  createField: (label: string, type: RecordColumn['type']) => string;
  updateField: (fieldId: string, label?: string) => void;
  archiveField: (fieldId: string) => void;
  createList: (name: string) => string;
  undo: () => void;
  redo: () => void;
  discard: () => void;
  beginSave: (chunk?: { operations: RecordEdit[]; chunkIndex: number; chunkCount: number; saveId?: string }) => SaveManifest | null;
  stageOps: (label: string, ops: RecordEdit[]) => void;
  ackSave: (
    manifest: SaveManifest,
    response: { affected_values?: Array<{ row_ref: RecordRef; column_id: string; version: string; value?: RecordValue }>; id_mappings?: Record<string, string> },
  ) => RecordEdit[];
  failSave: (manifest: SaveManifest, message: string, unknownOutcome: boolean) => void;
  setConflict: (info: ConflictInfo) => void;
  clearConflict: (strategy: 'keep-mine' | 'use-saved') => void;
}

export function useRecordsDraft(options: UseRecordsDraftOptions): RecordsDraftApi {
  const { userId, workspaceId, listId, base } = options;
  const scopeKey = `${userId}:${workspaceId}:${listId}`;
  const scopeRef = useRef(scopeKey);
  const [draftId, setDraftId] = useState(() => `drd_${crypto.randomUUID()}`);
  const [generation, setGeneration] = useState(0);
  const [ops, setOps] = useState<RecordEdit[]>([]);
  const [undoStack, setUndoStack] = useState<DraftGroup[]>([]);
  const [redoStack, setRedoStack] = useState<DraftGroup[]>([]);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>({ status: 'clean' });
  const [resumed, setResumed] = useState(false);
  const persistTimer = useRef<number | null>(null);

  const baseRowMap = useMemo(() => new Map(base.rows.map((r) => [r.id, r])), [base.rows]);
  const baseRowMapRef = useRef(baseRowMap);
  baseRowMapRef.current = baseRowMap;
  const baseRevisionRef = useRef(base.revision);
  baseRevisionRef.current = base.revision;
  const listIdRef = useRef(listId);
  listIdRef.current = listId;
  const draftIdRef = useRef(draftId);
  draftIdRef.current = draftId;
  const opsRef = useRef(ops);
  opsRef.current = ops;
  const undoStackRef = useRef(undoStack);
  undoStackRef.current = undoStack;
  const redoStackRef = useRef(redoStack);
  redoStackRef.current = redoStack;
  const saveStatusRef = useRef(saveStatus);
  saveStatusRef.current = saveStatus;
  // Synchronous mirrors: acknowledged/persisted state must never depend on
  // whether React has flushed a render yet (RR16). Mutators that run back
  // to back in one tick (ackSave → beginSave) observe exact values.
  const generationRef = useRef(generation);

  const setOpsSync = useCallback((nextOps: RecordEdit[]) => {
    opsRef.current = nextOps;
    setOps(nextOps);
  }, []);
  const setUndoSync = useCallback((nextUndo: DraftGroup[]) => {
    undoStackRef.current = nextUndo;
    setUndoStack(nextUndo);
  }, []);
  const setRedoSync = useCallback((nextRedo: DraftGroup[]) => {
    redoStackRef.current = nextRedo;
    setRedoStack(nextRedo);
  }, []);
  const setSaveStatusSync = useCallback((nextStatus: SaveStatus) => {
    saveStatusRef.current = nextStatus;
    setSaveStatus(nextStatus);
  }, []);
  const bumpGenerationSync = useCallback(() => {
    generationRef.current += 1;
    setGeneration(generationRef.current);
  }, []);

  // Explicit scope ownership: switching list/workspace/account flushes the
  // previous scope synchronously and resets hook state, so edits never leak
  // across scopes and the recovery flag cannot retain a prior scope.
  useEffect(() => {
    if (scopeRef.current === scopeKey) return;
    const [prevUser, prevWs, prevList] = scopeRef.current.split(':');
    const prevOps = opsRef.current;
    const prevStatus = saveStatusRef.current;
    try {
      if (prevOps.length > 0 && prevUser && prevWs && prevList) {
        const pending = prevStatus.status === 'unknown' || prevStatus.status === 'saving'
          ? (prevStatus as { manifest?: SaveManifest }).manifest ?? null
          : null;
        storeRecordsDraft(prevUser, prevWs, prevList, {
          draftId: `drd_flushed_${Date.now()}`,
          generation: 0,
          baseRevision: -1,
          operations: prevOps,
          ...(pending ? { pendingSave: { saveId: pending.saveId, actionId: pending.actionId, opIds: pending.opIds, operations: pending.operations, listId: pending.listId, chunkIndex: pending.chunkIndex, chunkCount: pending.chunkCount } } : {}),
        });
      }
    } catch {
      // Best effort flush; new scope still resets.
    }
    scopeRef.current = scopeKey;
    const nextDraftId = `drd_${crypto.randomUUID()}`;
    draftIdRef.current = nextDraftId;
    setDraftId(nextDraftId);
    setOpsSync([]);
    setUndoSync([]);
    setRedoSync([]);
    setSaveStatusSync({ status: 'clean' });
    generationRef.current = 0;
    setGeneration(0);
    setResumed(false);
  }, [scopeKey, setOpsSync, setUndoSync, setRedoSync, setSaveStatusSync]);

  // Resume a persisted draft for this exact scope once its base arrives.
  useEffect(() => {
    if (resumed) return;
    setResumed(true);
    const stored = loadRecordsDraft(userId, workspaceId, listId);
    if (!stored) return;
    if (stored.pendingSave && Array.isArray(stored.pendingSave.operations) && stored.pendingSave.operations.length > 0) {
      const manifest: SaveManifest = {
        saveId: stored.pendingSave.saveId,
        actionId: stored.pendingSave.actionId,
        opIds: stored.pendingSave.opIds,
        operations: stored.pendingSave.operations as RecordEdit[],
        listId: stored.pendingSave.listId,
        chunkIndex: stored.pendingSave.chunkIndex,
        chunkCount: stored.pendingSave.chunkCount,
      };
      const valid = (stored.operations as unknown[]).filter(
        (op): op is RecordEdit => !!op && typeof op === 'object' && typeof (op as RecordEdit).op === 'string' && typeof (op as RecordEdit).op_id === 'string',
      );
      setOpsSync(valid);
      generationRef.current = stored.generation + 1;
      setGeneration(stored.generation + 1);
      setUndoSync([{ id: newOpId('grp'), opIds: valid.map((op) => op.op_id), label: 'Recovered draft', ops: valid }]);
      setSaveStatusSync({ status: 'unknown', manifest, message: 'A previous save response was lost. Retry with the same save before editing further.' });
      return;
    }
    if (!stored || stored.operations.length === 0) return;
    const valid = (stored.operations as unknown[]).filter(
      (op): op is RecordEdit => !!op && typeof op === 'object' && typeof (op as RecordEdit).op === 'string' && typeof (op as RecordEdit).op_id === 'string',
    );
    if (valid.length === 0) return;
    setOpsSync(valid);
    generationRef.current = stored.generation + 1;
    setGeneration(stored.generation + 1);
    setUndoSync([{ id: newOpId('grp'), opIds: valid.map((op) => op.op_id), label: 'Recovered draft', ops: valid }]);
  }, [resumed, userId, workspaceId, listId, setOpsSync, setUndoSync, setSaveStatusSync]);

  // Persist coalesced: at most one write per 400ms of editing, plus flush
  // on hide/unload. The in-flight/unknown manifest travels with the ops so a
  // reload recovers the exact immutable retry payload. Storage failure keeps
  // memory editing usable.
  useEffect(() => {
    if (!resumed) return;
    if (persistTimer.current !== null) window.clearTimeout(persistTimer.current);
    persistTimer.current = window.setTimeout(() => {
      const pending = saveStatus.status === 'unknown' || saveStatus.status === 'saving' ? saveStatus.manifest : null;
      generationRef.current = generation;
      if (ops.length === 0 && !pending) {
        clearRecordsDraft(userId, workspaceId, listId);
      } else {
        storeRecordsDraft(userId, workspaceId, listId, {
          draftId, generation, baseRevision: base.revision, operations: ops,
          ...(pending ? { pendingSave: { saveId: pending.saveId, actionId: pending.actionId, opIds: pending.opIds, operations: pending.operations, listId: pending.listId, chunkIndex: pending.chunkIndex, chunkCount: pending.chunkCount } } : {}),
        });
      }
    }, 400);
    return () => {
      if (persistTimer.current !== null) window.clearTimeout(persistTimer.current);
    };
  }, [ops, resumed, userId, workspaceId, listId, draftId, generation, base.revision, saveStatus]);

  useEffect(() => {
    const flush = () => {
      const pending = saveStatusRef.current.status === 'unknown' || saveStatusRef.current.status === 'saving'
        ? (saveStatusRef.current as { manifest: SaveManifest }).manifest
        : null;
      const currentOps = opsRef.current;
      if (currentOps.length === 0 && !pending) {
        clearRecordsDraft(userId, workspaceId, listId);
      } else {
        storeRecordsDraft(userId, workspaceId, listId, {
          draftId: draftIdRef.current, generation: generationRef.current, baseRevision: baseRevisionRef.current, operations: currentOps,
          ...(pending ? { pendingSave: { saveId: pending.saveId, actionId: pending.actionId, opIds: pending.opIds, operations: pending.operations, listId: pending.listId, chunkIndex: pending.chunkIndex, chunkCount: pending.chunkCount } } : {}),
        });
      }
    };
    const onHide = () => { if (document.visibilityState === 'hidden') flush(); };
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', flush);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', flush);
    };
  }, [userId, workspaceId, listId]);

  const overlay = useMemo(() => applyOpsToBase(base, ops), [base, ops]);

  const pushGroup = useCallback((label: string, nextOps: RecordEdit[], groupOpIds: string[], replaced?: RecordEdit[]) => {
    const payloads = nextOps.filter((op) => groupOpIds.includes(op.op_id));
    setOpsSync(nextOps);
    setUndoSync([
      ...undoStackRef.current,
      { id: newOpId('grp'), opIds: groupOpIds, label, ops: payloads, ...(replaced && replaced.length > 0 ? { replaced } : {}) },
    ]);
    setRedoSync([]);
    bumpGenerationSync();
  }, [setOpsSync, setUndoSync, setRedoSync, bumpGenerationSync]);

  const setCell = useCallback((rowRef: RecordRef, columnId: string, value: RecordValue) => {
    const baseCell = baseRowMapRef.current.get(rowRef.id)?.record_cells?.[columnId] ?? null;
    const baseValue = baseCell?.value ?? null;
    const currentOps = opsRef.current;
    const replaced = currentOps.filter((op) =>
      (op.op === 'cell.set' || op.op === 'cell.clear') &&
      op.row_ref.kind === rowRef.kind && op.row_ref.id === rowRef.id && op.column_id === columnId
    );
    const others = replaced.length === 0 ? currentOps : currentOps.filter((op) => !replaced.includes(op));
    // Editing back to the saved value clears dirtiness instead of staging a no-op.
    if (baseCell && valuesEqual(baseValue, value)) {
      if (replaced.length > 0) {
        setOpsSync(others);
        setUndoSync([...undoStackRef.current, { id: newOpId('grp'), opIds: [], label: `Revert ${columnId}`, ops: [], replaced }]);
        setRedoSync([]);
        bumpGenerationSync();
      }
      return;
    }
    if (replaced.length === 1 && replaced[0]!.op === 'cell.set' && valuesEqual(replaced[0]!.value, value)) {
      return;
    }
    // Unique operation identity per edit: acknowledgement removes only the
    // exact submitted generation, so an edit made while Save is in flight is
    // retained and rebased instead of discarded with the older value.
    const opId = `op_cell_${crypto.randomUUID().slice(0, 8)}`;
    const op: RecordEdit = {
      op: 'cell.set', op_id: opId, row_ref: rowRef, column_id: columnId,
      value, base_token: baseCell?.version,
    };
    setOpsSync([...others, op]);
    // Continuous typing on one cell coalesces into its existing group by cell
    // coordinates. Undo must restore the value from before the group, so the
    // group keeps only its original predecessor, never intermediates.
    const stack = undoStackRef.current;
    const last = stack[stack.length - 1];
    const lastOp = last?.ops[0];
    if (last && last.ops.length === 1 && lastOp &&
      (lastOp.op === 'cell.set' || lastOp.op === 'cell.clear') &&
      lastOp.row_ref.id === rowRef.id && lastOp.column_id === columnId) {
      const original = mergeEditPredecessors(last.replaced);
      setUndoSync([...stack.slice(0, -1), { ...last, opIds: [opId], ops: [op], ...(original.length > 0 ? { replaced: original } : {}) }]);
    } else {
      setUndoSync([...stack, { id: newOpId('grp'), opIds: [opId], label: `Edit ${columnId}`, ops: [op], ...(replaced.length > 0 ? { replaced } : {}) }]);
    }
    setRedoSync([]);
    bumpGenerationSync();
  }, [setOpsSync, setUndoSync, setRedoSync, bumpGenerationSync]);

  const clearCell = useCallback((rowRef: RecordRef, columnId: string) => {
    const opId = `op_cell_${crypto.randomUUID().slice(0, 8)}`;
    const baseCell = baseRowMapRef.current.get(rowRef.id)?.record_cells?.[columnId] ?? null;
    const op: RecordEdit = {
      op: 'cell.clear', op_id: opId, row_ref: rowRef, column_id: columnId,
      base_token: baseCell?.version,
    };
    const currentOps = opsRef.current;
    const replaced = currentOps.filter((o) =>
      (o.op === 'cell.set' || o.op === 'cell.clear') &&
      o.row_ref.kind === rowRef.kind && o.row_ref.id === rowRef.id && o.column_id === columnId
    );
    const others = replaced.length === 0 ? currentOps : currentOps.filter((o) => !replaced.includes(o));
    pushGroup(`Clear ${columnId}`, [...others, op], [opId], replaced);
  }, [pushGroup]);

  const createRow = useCallback((kind: RecordRef['kind'], initialValues?: Record<string, RecordValue>) => {
    const tempId = `row_${crypto.randomUUID()}`;
    const opId = `op_row_${tempId}`;
    const op: RecordEdit = {
      op: 'row.create', op_id: opId,
      row_ref: { kind, id: tempId }, list_id: listIdRef.current, initial_values: initialValues,
    };
    pushGroup('Add row', [...opsRef.current, op], [opId]);
    return tempId;
  }, [pushGroup]);

  const removeRow = useCallback((rowRef: RecordRef) => {
    const opId = newOpId('op_del');
    const op: RecordEdit = { op: 'row.remove', op_id: opId, row_ref: rowRef };
    pushGroup('Remove row', [...opsRef.current, op], [opId]);
  }, [pushGroup]);

  const restoreRow = useCallback((rowRef: RecordRef) => {
    const opId = newOpId('op_restore');
    const op: RecordEdit = { op: 'row.restore', op_id: opId, row_ref: rowRef };
    pushGroup('Restore row', [...opsRef.current, op], [opId]);
  }, [pushGroup]);

  const createField = useCallback((label: string, type: RecordColumn['type']) => {
    const fieldId = `fld_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const opId = `op_field_${fieldId}`;
    const op: RecordEdit = { op: 'field.create', op_id: opId, field_id: fieldId, list_id: listIdRef.current, label, type };
    pushGroup(`Add column ${label}`, [...opsRef.current, op], [opId]);
    return fieldId;
  }, [pushGroup]);

  const updateField = useCallback((fieldId: string, label?: string) => {
    const opId = newOpId('op_field_upd');
    const op: RecordEdit = { op: 'field.update', op_id: opId, field_id: fieldId, label };
    pushGroup('Rename column', [...opsRef.current, op], [opId]);
  }, [pushGroup]);

  const archiveField = useCallback((fieldId: string) => {
    const opId = newOpId('op_field_arch');
    const op: RecordEdit = { op: 'field.archive', op_id: opId, field_id: fieldId };
    pushGroup('Remove column', [...opsRef.current, op], [opId]);
  }, [pushGroup]);

  const createList = useCallback((name: string) => {
    // A new list asks for a name only and starts with a Name column; rows
    // are added explicitly afterwards, never fabricated.
    const nextListId = `lst_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const fieldId = `fld_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const listOp: RecordEdit = { op: 'list.create', op_id: newOpId('op_list'), list_id: nextListId, name, source_kind: 'custom' };
    const fieldOp: RecordEdit = { op: 'field.create', op_id: newOpId('op_field'), field_id: fieldId, list_id: nextListId, label: 'Name', type: 'text' };
    pushGroup(`Create list ${name}`, [...opsRef.current, listOp, fieldOp], [listOp.op_id, fieldOp.op_id]);
    return nextListId;
  }, [pushGroup]);

  const undo = useCallback(() => {
    const stack = undoStackRef.current;
    const group = stack[stack.length - 1];
    if (!group) return;
    setUndoSync(stack.slice(0, -1));
    setRedoSync([...redoStackRef.current, group]);
    let next = opsRef.current.filter((op) => !group.opIds.includes(op.op_id));
    // Undoing a row creation also drops edits staged on that draft-only row.
    const createdIds = group.ops
      .filter((op): op is Extract<RecordEdit, { op: 'row.create' }> => op.op === 'row.create')
      .map((op) => op.row_ref.id);
    if (createdIds.length > 0) {
      next = next.filter((op) => !createdIds.some((id) => opTargetsRow(op, id)));
    }
    // Restore the predecessor unsaved value when an edit replaced one:
    // editing A, then B, then A again undoes to the prior unsaved A.
    if (group.replaced && group.replaced.length > 0) {
      const present = new Set(next.map((op) => op.op_id));
      for (const rep of group.replaced) {
        if (!present.has(rep.op_id)) next.push(rep);
      }
    }
    setOpsSync(next);
    bumpGenerationSync();
  }, [setUndoSync, setRedoSync, setOpsSync, bumpGenerationSync]);

  const redo = useCallback(() => {
    const stack = redoStackRef.current;
    const group = stack[stack.length - 1];
    if (!group) return;
    setRedoSync(stack.slice(0, -1));
    setUndoSync([...undoStackRef.current, group]);
    let next = [...opsRef.current];
    if (group.replaced && group.replaced.length > 0) {
      const replacedIds = new Set(group.replaced.map((op) => op.op_id));
      next = next.filter((op) => !replacedIds.has(op.op_id));
    }
    const present = new Set(next.map((op) => op.op_id));
    setOpsSync([...next, ...group.ops.filter((op) => !present.has(op.op_id))]);
    bumpGenerationSync();
  }, [setRedoSync, setUndoSync, setOpsSync, bumpGenerationSync]);

  const discard = useCallback(() => {
    setOpsSync([]);
    setUndoSync([]);
    setRedoSync([]);
    setSaveStatusSync({ status: 'clean' });
    bumpGenerationSync();
    clearRecordsDraft(userId, workspaceId, listId);
  }, [userId, workspaceId, listId, setOpsSync, setUndoSync, setRedoSync, setSaveStatusSync, bumpGenerationSync]);

  /** Stage an externally built op group (paste, fill, assistant patch) as one undo unit. */
  const stageOps = useCallback((label: string, staged: RecordEdit[]) => {
    if (staged.length === 0) return;
    const cellKey = (op: RecordEdit): string | null => {
      if (op.op === 'cell.set' || op.op === 'cell.clear') {
        return `cell:${op.row_ref.kind}:${op.row_ref.id}:${op.column_id}`;
      }
      return null;
    };
    const stagedCellKeys = new Set(staged.map(cellKey).filter((k): k is string => !!k));
    const stagedIds = new Set(staged.map((op) => op.op_id));
    const current = opsRef.current;
    const replaced = current.filter((op) => {
      const key = cellKey(op);
      if (key && stagedCellKeys.has(key)) return true;
      return stagedIds.has(op.op_id);
    });
    const kept = current.filter((op) => !replaced.includes(op));
    setOpsSync([...kept, ...staged]);
    const ids = staged.map((op) => op.op_id);
    setUndoSync([...undoStackRef.current, { id: newOpId('grp'), opIds: ids, label, ops: staged, ...(replaced.length > 0 ? { replaced } : {}) }]);
    setRedoSync([]);
    bumpGenerationSync();
  }, [setOpsSync, setUndoSync, setRedoSync, bumpGenerationSync]);

  const beginSave = useCallback((chunk?: { operations: RecordEdit[]; chunkIndex: number; chunkCount: number; saveId?: string }): SaveManifest | null => {
    const chunkOps = chunk?.operations ?? opsRef.current;
    if (chunkOps.length === 0) return null;
    const manifest: SaveManifest = {
      saveId: chunk?.saveId ?? `save_${crypto.randomUUID()}`,
      actionId: `act_rec_${crypto.randomUUID()}`,
      opIds: chunkOps.map((op) => op.op_id),
      operations: chunkOps,
      listId,
      chunkIndex: chunk?.chunkIndex ?? 0,
      chunkCount: chunk?.chunkCount ?? 1,
    };
    setSaveStatusSync({ status: 'saving', manifest });
    try {
      // Persist the live draft, not the captured render snapshot: chunk 2
      // begins after chunk 1 was acknowledged, so the closure ops would
      // resurrect already-saved operations on a hard termination.
      const liveOps = opsRef.current;
      storeRecordsDraft(userId, workspaceId, listId, {
        draftId: draftIdRef.current, generation: generationRef.current, baseRevision: baseRevisionRef.current, operations: liveOps,
        pendingSave: {
          saveId: manifest.saveId, actionId: manifest.actionId, opIds: manifest.opIds,
          operations: manifest.operations, listId, chunkIndex: manifest.chunkIndex, chunkCount: manifest.chunkCount,
        },
      });
    } catch {
      // Memory editing stays usable.
    }
    return manifest;
  }, [listId, userId, workspaceId, setSaveStatusSync]);

  const ackSave = useCallback((manifest: SaveManifest, response: {
    affected_values?: Array<{ row_ref: RecordRef; column_id: string; version: string; value?: RecordValue }>;
    id_mappings?: Record<string, string>;
  }): RecordEdit[] => {
    const mappings = response.id_mappings ?? {};
    const versions = new Map(
      (response.affected_values ?? []).map((v) => [`${v.row_ref.kind}:${v.row_ref.id}:${v.column_id}`, v.version]),
    );
    const remapId = (id: string): string => mappings[id] ?? id;
    // Compute from the ref synchronously: a render may not have flushed
    // yet, and the next chunk begins in this same tick. The ref assignment
    // below keeps every later synchronous read exact.
    const rebase = (op: RecordEdit): RecordEdit => {
      if (op.op === 'cell.set' || op.op === 'cell.clear') {
        const newId = remapId(op.row_ref.id);
        const version = versions.get(`${op.row_ref.kind}:${newId}:${op.column_id}`)
          ?? versions.get(`${op.row_ref.kind}:${op.row_ref.id}:${op.column_id}`);
        return { ...op, row_ref: { ...op.row_ref, id: newId }, base_token: version ?? op.base_token };
      }
      if (op.op === 'row.remove' || op.op === 'row.restore') {
        return { ...op, row_ref: { ...op.row_ref, id: remapId(op.row_ref.id) } };
      }
      if (op.op === 'item.edit' || op.op === 'item.remove') {
        return { ...op, source_ref: { ...op.source_ref, id: remapId(op.source_ref.id) } };
      }
      return op;
    };
    // Acknowledge only the exact submitted operation identities: newer edits
    // made during the flight carry different IDs and survive, rebased onto
    // the authoritative returned versions and remapped IDs.
    const ackedIds = new Set(manifest.opIds);
    const remaining = opsRef.current
      .filter((op) => !ackedIds.has(op.op_id))
      .map(rebase);
    setOpsSync(remaining);
    setSaveStatusSync({ status: 'clean' });
    bumpGenerationSync();
    // Acknowledged operations leave local Undo history: surviving during-flight
    // edits keep their groups, pruned to live operations only. Cleared
    // predecessors are set explicitly: spreading the old group would
    // otherwise resurrect an acknowledged `replaced` array.
    const pruneGroup = (group: DraftGroup): DraftGroup | null => {
      const liveOps = group.ops.filter((op) => !ackedIds.has(op.op_id));
      const liveReplaced = (group.replaced ?? []).filter((op) => !ackedIds.has(op.op_id));
      if (liveOps.length === 0 && liveReplaced.length === 0) return null;
      const pruned: DraftGroup = {
        id: group.id,
        opIds: liveOps.map((op) => op.op_id),
        label: group.label,
        ops: liveOps,
      };
      if (liveReplaced.length > 0) pruned.replaced = liveReplaced;
      return pruned;
    };
    setUndoSync(undoStackRef.current.map(pruneGroup).filter((g): g is DraftGroup => g !== null));
    setRedoSync(redoStackRef.current.map(pruneGroup).filter((g): g is DraftGroup => g !== null));
    try {
      if (remaining.length === 0) {
        clearRecordsDraft(userId, workspaceId, listId);
      } else {
        storeRecordsDraft(userId, workspaceId, listId, {
          draftId: draftIdRef.current, generation: generationRef.current, baseRevision: baseRevisionRef.current, operations: remaining,
        });
      }
    } catch {
      // Best effort.
    }
    return remaining;
  }, [userId, workspaceId, listId, setOpsSync, setSaveStatusSync, bumpGenerationSync, setUndoSync, setRedoSync]);

  const failSave = useCallback((manifest: SaveManifest, message: string, unknownOutcome: boolean) => {
    // The manifest (exact save/action ids plus payload) is retained: an
    // aborted fetch never rolls back an accepted commit, so retry reuses the
    // identical immutable payload instead of inventing a new one. Unknown
    // outcomes persist the manifest for reload recovery; deterministic
    // rejections do not.
    if (unknownOutcome) {
      try {
        storeRecordsDraft(userId, workspaceId, listId, {
          draftId: draftIdRef.current, generation: generationRef.current, baseRevision: baseRevisionRef.current, operations: opsRef.current,
          pendingSave: {
            saveId: manifest.saveId, actionId: manifest.actionId, opIds: manifest.opIds,
            operations: manifest.operations, listId: manifest.listId,
            chunkIndex: manifest.chunkIndex, chunkCount: manifest.chunkCount,
          },
        });
      } catch {
        // Memory editing stays usable.
      }
    }
    setSaveStatusSync(unknownOutcome
      ? { status: 'unknown', manifest, message }
      : { status: 'error', message });
  }, [userId, workspaceId, listId, setSaveStatusSync]);

  const setConflict = useCallback((info: ConflictInfo) => {
    setSaveStatusSync({ status: 'conflict', info });
  }, [setSaveStatusSync]);

  const clearConflict = useCallback((strategy: 'keep-mine' | 'use-saved') => {
    const currentStatus = saveStatusRef.current;
    if (currentStatus.status !== 'conflict') return;
    if (strategy === 'use-saved') {
      const opId = currentStatus.info.opId;
      if (opId) {
        setOpsSync(opsRef.current.filter((op) => op.op_id !== opId));
        setUndoSync([...undoStackRef.current, { id: newOpId('grp'), opIds: [], label: 'Accept saved value', ops: [] }]);
      }
      // Without an operation identity the conflict cannot name its target:
      // keep the entire draft for narrow review instead of discarding it.
    } else {
      // Keep mine is a reviewed correction: refresh the conflicted operation's
      // base precondition to the current server version so the retry does not
      // false-conflict against its own prior Save.
      const opId = currentStatus.info.opId;
      const currentToken = currentStatus.info.currentToken;
      if (opId && currentToken) {
        setOpsSync(opsRef.current.map((op) =>
          op.op_id === opId && ('base_token' in op) ? { ...op, base_token: currentToken } : op
        ));
      }
    }
    setSaveStatusSync({ status: 'clean' });
    bumpGenerationSync();
  }, [setOpsSync, setUndoSync, setSaveStatusSync, bumpGenerationSync]);

  const storageDurable = useMemo(() => isRecordsDraftDurable(), []);

  return useMemo(() => ({
    draftId,
    generation,
    ops,
    rows: overlay.rows,
    columns: overlay.columns,
    removedIds: overlay.removedIds,
    pendingLists: overlay.pendingLists,
    dirtyCount: ops.length,
    canUndo: undoStack.length > 0,
    canRedo: redoStack.length > 0,
    saveStatus,
    storageDurable,
    setCell,
    clearCell,
    createRow,
    removeRow,
    restoreRow,
    createField,
    updateField,
    archiveField,
    createList,
    undo,
    redo,
    discard,
    beginSave,
    stageOps,
    ackSave,
    failSave,
    setConflict,
    clearConflict,
  }), [
    draftId,
    generation,
    ops,
    overlay.rows,
    overlay.columns,
    overlay.removedIds,
    overlay.pendingLists,
    undoStack.length,
    redoStack.length,
    saveStatus,
    storageDurable,
    setCell,
    clearCell,
    createRow,
    removeRow,
    restoreRow,
    createField,
    updateField,
    archiveField,
    createList,
    undo,
    redo,
    discard,
    beginSave,
    stageOps,
    ackSave,
    failSave,
    setConflict,
    clearConflict,
  ]);
}
