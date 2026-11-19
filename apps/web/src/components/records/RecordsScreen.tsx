import { useCallback, useEffect, useMemo, useRef, useState, lazy, Suspense, Component, type ReactNode } from 'react';
import { Toaster, toast } from 'sonner';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '../ui/button.js';
import { HistoryNav } from '../HistoryNav.js';
import { SettingsPane } from '../SettingsPane.js';
import { WorkspaceShellDialogs } from '../WorkspaceShellDialogs.js';
import { FollowUps } from '../FollowUps.js';
import { SavedMemorySheet } from '../SavedMemorySheet.js';
import { WorkspaceHistorySearch } from '../WorkspaceHistorySearch.js';
import { SparklesIcon, MenuIcon } from '../icons.js';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '../ui/dropdown-menu.js';
import { api, ApiError } from '../../api/client.js';
import { useNavChats, fetchMoreChats, qk } from '../../api/queries.js';
import { isLocalDateOverdue } from '../../i18n/format.js';
import type {
  RecordColumn,
  RecordList,
  RecordRef,
  RecordRow,
  RecordValue,
} from './types.js';
import { quoteMajorUnits, type RecordsPresenceEntry, type RecordsResponse, type RecordsStreamChangeEvent, type RecordsStreamPresenceEvent } from '@otis/contracts';
import { RecordsControlBar, RecordsEditBar, type RecordConflictComparison, type SortSpec } from './RecordsControlBar.js';
import { buildSaveChunks, remapPendingChunks, planPaste, parseMoneyInput, type GridCellEdit } from './gridCore.js';
import { RecordsImportDialog, buildSafeCsv } from './RecordsImportDialog.js';
import { RecordRowList } from './RecordRowList.js';
import { RecordRowEditor } from './RecordRowEditor.js';
import { AddColumnDialog } from './AddColumnDialog.js';
import { AddListDialog } from './AddListDialog.js';
import { RecordsHistorySheet } from './RecordsHistorySheet.js';
import { AskOtisPane } from './AskOtisPane.js';
import { UnifiedSearchDialog } from '../UnifiedSearchDialog.js';
import { DuplicateMergeDialog } from '../DuplicateMergeDialog.js';
import { useRecordsDraft, buildRecordsContext, displayValue, mergeRecordsPatch, type OverlayRow, type RecordsBase, type SaveManifest } from './useRecordsDraft.js';
import { storeRecordsDraft, loadRecordsDraft } from './recordsDraftStore.js';
import type { RecordEdit, RecordFieldType } from './types.js';

const RecordsGridLazy = lazy(() => import('./RecordsGrid.js').then((m) => ({ default: m.RecordsGrid })));

/** A grid crash never takes the page down: reload or switch to Card view. */
class GridErrorBoundary extends Component<
  { children: ReactNode; onSwitchCards: () => void },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (this.state.failed) {
      return (
        <div role="alert" className="flex flex-col items-start gap-3 p-6 text-sm text-foreground">
          <p className="font-medium">The spreadsheet grid hit a display error. Your saved data and draft are safe.</p>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" type="button" onClick={() => this.setState({ failed: false })}>
              Reload spreadsheet
            </Button>
            <Button variant="ghost" size="sm" type="button" onClick={this.props.onSwitchCards}>
              Switch to Card view
            </Button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

interface CustomSavedView {
  id: string;
  name: string;
  search: string;
  statusFilter: string | null;
  sort: SortSpec;
  hiddenColumns: string[];
}

export interface RecordsScreenProps {
  workspaceId: string;
  listId?: string | null;
  viewId?: string | null;
  workspaces: { id: string; name: string; role?: string }[];
  userId: string;
  members: Record<string, string>;
  onSignOut: () => void;
  onNavigate: (workspace: string, chat: string | null, replace?: boolean) => void;
  onNavigateToList?: (workspace: string, listId: string, replace?: boolean, viewId?: string | null) => void;
  onRefreshSession?: () => Promise<void>;
}

const PAGE_LIMIT = 50;
const PEER_HIGHLIGHT_MS = 5000;
const AUTO_SAVE_DEBOUNCE_MS = 600;

const DEFAULT_SORTS: Record<string, SortSpec> = {
  leads: { column: 'created', dir: 'asc' },
  tasks: { column: 'due', dir: 'asc' },
  notes: { column: 'occurred', dir: 'desc' },
  drafts: { column: 'updated', dir: 'desc' },
};

function defaultSortForList(listId: string): SortSpec {
  return DEFAULT_SORTS[listId] ?? { column: 'created', dir: 'asc' };
}

function listKindOf(sourceKind: string | undefined, fallback: RecordRef['kind']): RecordRef['kind'] {
  if (sourceKind === 'entity' || sourceKind === 'task' || sourceKind === 'interaction' || sourceKind === 'draft' || sourceKind === 'custom') {
    return sourceKind;
  }
  return fallback;
}

function parseTextInput(column: RecordColumn, text: string, existingValue?: RecordValue): RecordValue {
  if (column.type === 'number') {
    if (text.trim() === '') return text;
    const numeric = Number(text);
    return Number.isFinite(numeric) ? numeric : text;
  }
  if (column.type === 'boolean') {
    const lowered = text.trim().toLowerCase();
    if (lowered === 'true' || lowered === 'yes') return true;
    if (lowered === 'false' || lowered === 'no') return false;
    return text;
  }
  if (column.type === 'currency' || column.id === 'value' || column.id === 'quote') {
    if (text.trim() === '') return text;
    const existingObj = existingValue && typeof existingValue === 'object' && 'currency' in existingValue
      ? (existingValue as { currency?: string; role?: string })
      : null;
    const fallbackCurrency = existingObj?.currency ? String(existingObj.currency) : 'USD';
    const fallbackRole = existingObj?.role === 'expected' ? 'expected' : 'offered';
    const parsed = parseMoneyInput(text, fallbackCurrency, fallbackRole);
    if (!parsed) return text;
    if (column.id === 'value' || column.id === 'quote' || column.binding?.kind === 'interaction') {
      return parsed;
    }
    return { amount: parsed.amount, currency: parsed.currency };
  }
  if (column.type === 'date' || column.id === 'due') {
    const trimmed = text.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      const isTaskDue = column.id === 'due' || column.binding?.kind === 'task_property';
      if (isTaskDue) {
        const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
        return { kind: 'date', local_date: trimmed, timezone };
      }
      return { local_date: trimmed };
    }
    return text;
  }
  return text;
}

function parseSortableNumber(raw: string): number | null {
  const cleaned = raw.trim().replace(/,/g, '');
  if (!cleaned || !/^-?\d+(\.\d+)?$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function parseSortableMoney(row: OverlayRow, columnId: string): { value: number; currency: string } | null {
  const semantic = row.record_cells?.[columnId]?.value;
  if (semantic && typeof semantic === 'object' && 'amount' in semantic && 'currency' in semantic) {
    const code = String((semantic as { currency: string }).currency).toUpperCase();
    const major = quoteMajorUnits(Number((semantic as { amount: number }).amount), code);
    if (Number.isFinite(major)) return { value: major, currency: code };
  }
  if (typeof semantic === 'number' && Number.isFinite(semantic)) {
    return { value: semantic, currency: '' };
  }
  const text = row.cells[columnId] ?? '';
  if (!text.trim()) return null;
  const parsed = parseMoneyInput(text);
  if (parsed) {
    return { value: quoteMajorUnits(parsed.amount, parsed.currency), currency: parsed.currency };
  }
  const num = parseSortableNumber(text);
  return num !== null ? { value: num, currency: '' } : null;
}

function parseSortableDate(row: OverlayRow, columnId: string): number | null {
  const semantic = row.record_cells?.[columnId]?.value;
  if (semantic && typeof semantic === 'object') {
    if ('local_date' in semantic) {
      const ms = Date.parse(String((semantic as { local_date: string }).local_date));
      return Number.isFinite(ms) ? ms : null;
    }
    if ('instant' in semantic) {
      const ms = Date.parse(String((semantic as { instant: string }).instant));
      return Number.isFinite(ms) ? ms : null;
    }
    if ('kind' in semantic) {
      const due = semantic as Record<string, unknown>;
      if (due['kind'] === 'date' && typeof due['local_date'] === 'string') {
        const ms = Date.parse(due['local_date']);
        return Number.isFinite(ms) ? ms : null;
      }
      if (due['kind'] === 'instant' && typeof due['at'] === 'string') {
        const ms = Date.parse(due['at']);
        return Number.isFinite(ms) ? ms : null;
      }
    }
  }
  const text = (row.cells[columnId] ?? '').trim();
  if (!text) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : null;
}

function rowTextForSort(row: OverlayRow, columnId: string): string {
  const direct = row.cells[columnId];
  if (direct !== undefined && direct !== '') return direct;
  if (columnId === 'updated') return row.updatedAt ?? row.lifecycle_token ?? '';
  if (columnId === 'occurred') return row.cells['date'] ?? '';
  return '';
}

function compareOverlayRows(
  a: OverlayRow,
  b: OverlayRow,
  column: RecordColumn | undefined,
  columnId: string,
  dir: 'asc' | 'desc',
): number {
  const sign = dir === 'desc' ? -1 : 1;
  const aText = rowTextForSort(a, columnId).trim();
  const bText = rowTextForSort(b, columnId).trim();

  if (column?.type === 'currency' || columnId === 'value' || columnId === 'quote') {
    const am = parseSortableMoney(a, columnId);
    const bm = parseSortableMoney(b, columnId);
    if (!am && !bm) return a.id.localeCompare(b.id);
    if (!am) return 1;
    if (!bm) return -1;
    if (am.value !== bm.value) return (am.value - bm.value) * sign;
    if (am.currency !== bm.currency) return am.currency.localeCompare(bm.currency) * sign;
    return a.id.localeCompare(b.id);
  }

  if (column?.type === 'number') {
    const an = typeof a.record_cells?.[columnId]?.value === 'number'
      ? (a.record_cells[columnId]!.value as number)
      : parseSortableNumber(aText);
    const bn = typeof b.record_cells?.[columnId]?.value === 'number'
      ? (b.record_cells[columnId]!.value as number)
      : parseSortableNumber(bText);
    if (an === null && bn === null) return a.id.localeCompare(b.id);
    if (an === null) return 1;
    if (bn === null) return -1;
    if (an !== bn) return (an - bn) * sign;
    return a.id.localeCompare(b.id);
  }

  if (column?.type === 'date' || columnId === 'due' || columnId === 'date' || columnId === 'updated' || columnId === 'occurred') {
    const ad = parseSortableDate(a, columnId) ?? (aText ? Date.parse(aText) : Number.NaN);
    const bd = parseSortableDate(b, columnId) ?? (bText ? Date.parse(bText) : Number.NaN);
    const aValid = typeof ad === 'number' && Number.isFinite(ad);
    const bValid = typeof bd === 'number' && Number.isFinite(bd);
    if (aValid && bValid) {
      if (ad !== bd) return (ad - bd) * sign;
      return a.id.localeCompare(b.id);
    }
    if (!aText && !bText) return a.id.localeCompare(b.id);
    if (!aText) return 1;
    if (!bText) return -1;
    const cmp = aText.localeCompare(bText, undefined, { sensitivity: 'base', numeric: true });
    return cmp !== 0 ? cmp * sign : a.id.localeCompare(b.id);
  }

  if (column?.type === 'boolean') {
    const ab = aText.toLowerCase() === 'true' ? 1 : aText.toLowerCase() === 'false' ? 0 : null;
    const bb = bText.toLowerCase() === 'true' ? 1 : bText.toLowerCase() === 'false' ? 0 : null;
    if (ab === null && bb === null) return a.id.localeCompare(b.id);
    if (ab === null) return 1;
    if (bb === null) return -1;
    if (ab !== bb) return (ab - bb) * sign;
    return a.id.localeCompare(b.id);
  }

  if (!aText && !bText) return a.id.localeCompare(b.id);
  if (!aText) return 1;
  if (!bText) return -1;
  const cmp = aText.localeCompare(bText, undefined, { sensitivity: 'base', numeric: true });
  return cmp !== 0 ? cmp * sign : a.id.localeCompare(b.id);
}

interface RecordsPatchPayload {
  listId?: string;
  targetListIds?: string[];
  committedRevision?: number;
  operations?: RecordEdit[];
  affectedValues?: Array<{
    row_ref: RecordRef;
    column_id: string;
    value: RecordValue;
    display?: string;
    version: string;
  }>;
  idMappings?: Record<string, string>;
  members?: Record<string, string>;
}

function patchRowsWithValues(
  rows: RecordRow[],
  patch: RecordsPatchPayload,
): RecordRow[] {
  const mappings = patch.idMappings ?? {};
  const valuesByRowId = new Map<string, NonNullable<RecordsPatchPayload['affectedValues']>>();
  for (const av of patch.affectedValues ?? []) {
    const targetId = mappings[av.row_ref.id] ?? av.row_ref.id;
    let bucket = valuesByRowId.get(targetId);
    if (!bucket) {
      bucket = [];
      valuesByRowId.set(targetId, bucket);
    }
    bucket.push(av);
  }

  const removedIds = new Set<string>();
  const createdRows: RecordRow[] = [];
  for (const op of patch.operations ?? []) {
    if (op.op === 'row.remove') {
      removedIds.add(mappings[op.row_ref.id] ?? op.row_ref.id);
    } else if (op.op === 'item.remove') {
      removedIds.add(mappings[op.source_ref.id] ?? op.source_ref.id);
    } else if (op.op === 'row.create') {
      const realId = mappings[op.row_ref.id] ?? op.row_ref.id;
      const cells: Record<string, string> = {};
      const recordCells: NonNullable<RecordRow['record_cells']> = {};
      for (const [colId, val] of Object.entries(op.initial_values ?? {})) {
        cells[colId] = displayValue(val as RecordValue);
        recordCells[colId] = {
          value: val as RecordValue,
          state: 'clear',
          version: 'saved',
          binding: { kind: 'custom_row_value', column_id: colId },
          editable: true,
        };
      }
      createdRows.push({
        id: realId,
        ref: { kind: op.row_ref.kind, id: realId },
        source: op.row_ref.kind,
        cells,
        record_cells: recordCells,
      });
    }
  }

  let changed = removedIds.size > 0 || createdRows.length > 0;
  let nextRows = rows.filter((row) => !removedIds.has(row.id));

  if (createdRows.length > 0) {
    const existingIds = new Set(nextRows.map((r) => r.id));
    const toPrepend = createdRows.filter((r) => !existingIds.has(r.id));
    if (toPrepend.length > 0) {
      nextRows = [...toPrepend, ...nextRows];
    }
  }

  if (valuesByRowId.size > 0) {
    nextRows = nextRows.map((row) => {
      const updates = valuesByRowId.get(row.id);
      if (!updates || updates.length === 0) return row;
      changed = true;
      const nextCells = { ...row.cells };
      const nextRecordCells = { ...(row.record_cells ?? {}) };
      for (const av of updates) {
        const assigneeFallback = (av.column_id === 'assignee' || av.column_id === 'assignee_user_id') && typeof av.value === 'string'
          ? patch.members?.[av.value]
          : undefined;
        const formatted = av.display ?? assigneeFallback ?? displayValue(av.value);
        if (av.value === null && formatted === '') {
          delete nextCells[av.column_id];
        } else {
          nextCells[av.column_id] = formatted;
        }
        const prevCell = nextRecordCells[av.column_id];
        nextRecordCells[av.column_id] = {
          value: av.value,
          state: prevCell?.state ?? 'clear',
          version: av.version,
          binding: prevCell?.binding ?? { kind: 'custom_row_value', column_id: av.column_id },
          editable: prevCell?.editable ?? true,
          ...(prevCell?.source ? { source: prevCell.source } : {}),
        };
      }
      return { ...row, cells: nextCells, record_cells: nextRecordCells };
    });
  }

  return changed ? nextRows : rows;
}

function patchRecordsResponseData(
  current: RecordsResponse | undefined,
  patch: RecordsPatchPayload,
): RecordsResponse | undefined {
  if (!current) return current;
  let nextLists = current.lists.map((list) => {
    let nextColumns = list.columns;
    let nextName = list.name;
    let totalDelta = 0;

    const targetListMatch = patch.targetListIds && patch.targetListIds.length > 0
      ? patch.targetListIds.includes(list.id)
      : (!patch.listId || list.id === patch.listId);

    if (targetListMatch) {
      for (const op of patch.operations ?? []) {
        if (op.op === 'field.create' && !nextColumns.some((c) => c.id === op.field_id)) {
          nextColumns = [
            ...nextColumns,
            {
              id: op.field_id,
              name: op.label,
              type: op.type,
              binding: { kind: 'custom_row_value', column_id: op.field_id },
              capabilities: { sortable: true, filterable: true, editable: true },
            },
          ];
        } else if (op.op === 'field.update') {
          nextColumns = nextColumns.map((c) =>
            c.id === op.field_id ? { ...c, name: op.label ?? c.name, type: op.type ?? c.type } : c,
          );
        } else if (op.op === 'field.archive') {
          nextColumns = nextColumns.filter((c) => c.id !== op.field_id);
        } else if (op.op === 'list.update' && op.list_id === list.id && op.name) {
          nextName = op.name;
        } else if (op.op === 'row.create') {
          totalDelta += 1;
        } else if (op.op === 'row.remove' || op.op === 'item.remove') {
          totalDelta -= 1;
        }
      }
    }

    const shouldPatchRows = patch.targetListIds && patch.targetListIds.length > 0
      ? targetListMatch
      : true;
    const nextRows = shouldPatchRows ? patchRowsWithValues(list.rows, patch) : list.rows;
    const nextTotal = typeof list.total_rows === 'number'
      ? Math.max(0, list.total_rows + totalDelta)
      : list.total_rows;

    if (
      nextRows === list.rows
      && nextColumns === list.columns
      && nextName === list.name
      && nextTotal === list.total_rows
    ) {
      return list;
    }

    return {
      ...list,
      name: nextName,
      columns: nextColumns,
      rows: nextRows,
      ...(typeof nextTotal === 'number' ? { total_rows: nextTotal } : {}),
    };
  });

  for (const op of patch.operations ?? []) {
    if (op.op === 'list.create' && !nextLists.some((l) => l.id === op.list_id)) {
      nextLists = [
        ...nextLists,
        {
          id: op.list_id,
          name: op.name,
          source_kind: op.source_kind,
          columns: [
            {
              id: 'name',
              name: 'Name',
              type: 'text',
              width: 200,
              is_core: true,
              isCore: true,
              capabilities: { sortable: true, filterable: true, editable: true },
            },
          ],
          rows: [],
          total_rows: 0,
          next_cursor: null,
        },
      ];
    }
  }

  return {
    ...current,
    lists: nextLists,
    revision: typeof patch.committedRevision === 'number' ? patch.committedRevision : current.revision,
  };
}

/** One-line human summary of staged operations for review banners. */
function describePatchOps(ops: import('@otis/contracts').RecordEdit[]): string {
  const parts = ops.slice(0, 3).map((op) => {
    switch (op.op) {
      case 'cell.set': return `set ${op.column_id}`;
      case 'cell.clear': return `clear ${op.column_id}`;
      case 'row.create': return 'add a row';
      case 'row.remove': return 'remove a row';
      case 'row.restore': return 'restore a row';
      case 'item.edit': return 'edit an entry';
      case 'item.remove': return 'remove an entry';
      case 'field.create': return `add column ${op.label}`;
      case 'list.create': return `create list ${op.name}`;
      case 'calculation.define': return 'define a calculation';
      default: return 'change definitions';
    }
  });
  return parts.join(' · ') + (ops.length > 3 ? ` · +${ops.length - 3} more` : '');
}

export function RecordsScreen(props: RecordsScreenProps) {
  const queryClient = useQueryClient();
  const [activeListId, setActiveListId] = useState<string>(() => props.listId ?? 'leads');
  const [searchInput, setSearchInput] = useState('');
  const [serverSearch, setServerSearch] = useState('');
  const [sorts, setSorts] = useState<Record<string, SortSpec>>({});
  const [serverSorts, setServerSorts] = useState<Record<string, SortSpec>>({});
  const [statusFilter, setStatusFilter] = useState<string | null>(null);
  const [serverStatusFilter, setServerStatusFilter] = useState<string | null>(null);
  const [autoSave, setAutoSave] = useState(false);
  const [liveStatus, setLiveStatus] = useState<'connecting' | 'live' | 'resyncing' | 'closed'>(() =>
    typeof globalThis.EventSource === 'undefined' ? 'closed' : 'connecting',
  );
  const [recentPeerCells, setRecentPeerCells] = useState<
    Record<string, { rowId: string; columnId: string; actorName?: string; timestamp: number }>
  >({});
  const [viewMode, setViewMode] = useState<'grid' | 'cards'>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 767px)').matches ? 'cards' : 'grid',
  );
  const [hiddenColumns, setHiddenColumns] = useState<Set<string>>(new Set());
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [copying, setCopying] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState<string | null>(null);
  const [selectedRowForEditor, setSelectedRowForEditor] = useState<RecordRow | null>(null);
  const [isAddColumnOpen, setIsAddColumnOpen] = useState(false);
  const [isAddListOpen, setIsAddListOpen] = useState(false);
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);
  const [isAskOtisOpen, setIsAskOtisOpen] = useState(false);
  const [suggestedQuestion, setSuggestedQuestion] = useState<string | null>(null);
  const [sidebarChatId, setSidebarChatId] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [isUnifiedSearchOpen, setIsUnifiedSearchOpen] = useState(false);
  const [isDuplicatesOpen, setIsDuplicatesOpen] = useState(false);
  const [isImportOpen, setIsImportOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [followUpsOpen, setFollowUpsOpen] = useState(false);
  const [savedMemoryOpen, setSavedMemoryOpen] = useState(false);
  const [historySearchOpen, setHistorySearchOpen] = useState(false);
  const [activeViewId, setActiveViewId] = useState<string>(() => props.viewId ?? 'all');
  const [customViews, setCustomViews] = useState<CustomSavedView[]>([]);
  const [peerPresenceAll, setPeerPresenceAll] = useState<RecordsPresenceEntry[]>([]);
  const lastPresenceRef = useRef<{ key: string; at: number }>({ key: '', at: 0 });
  const [isNavDrawerOpen, setIsNavDrawerOpen] = useState(false);
  const [savedMessage, setSavedMessage] = useState<string | null>(null);
  const [extraRows, setExtraRows] = useState<RecordRow[]>([]);
  const [extraCursor, setExtraCursor] = useState<string | null | undefined>(undefined);
  const [loadingMore, setLoadingMore] = useState(false);
  const [undoingId, setUndoingId] = useState<string | null>(null);
  const gridRegionRef = useRef<HTMLDivElement>(null);
  const ownSaveIdsRef = useRef<string[]>([]);
  const lastSyncAtRef = useRef<number>(Date.now());
  const savedMessageTimerRef = useRef<number | null>(null);
  const peerClearTimerRef = useRef<number | null>(null);

  const sort: SortSpec = sorts[activeListId] ?? defaultSortForList(activeListId);
  const serverSort: SortSpec = serverSorts[activeListId] ?? defaultSortForList(activeListId);

  useEffect(() => {
    if (props.listId && props.listId !== activeListId) {
      setActiveListId(props.listId);
    }
  }, [props.listId]);

  useEffect(() => {
    setActiveViewId(props.viewId ?? 'all');
  }, [props.viewId, activeListId]);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(`otis:records-views:${props.userId}:${props.workspaceId}:${activeListId}`);
      if (!raw) {
        setCustomViews([]);
        return;
      }
      const parsed = JSON.parse(raw) as unknown;
      setCustomViews(Array.isArray(parsed) ? (parsed as CustomSavedView[]).slice(0, 8) : []);
    } catch {
      setCustomViews([]);
    }
  }, [props.userId, props.workspaceId, activeListId]);

  // Reset server search/filter when workspace or active list changes.
  useEffect(() => {
    setServerSearch('');
    setServerStatusFilter(null);
  }, [props.workspaceId, activeListId]);

  // A new server query scope resets paging, selection, and transient banners.
  useEffect(() => {
    setExtraRows([]);
    setExtraCursor(undefined);
    setSelectedIds([]);
    setSelectedRowForEditor(null);
  }, [props.workspaceId, activeListId, serverSearch, serverSort.column, serverSort.dir, serverStatusFilter]);

  const recordsQuery = useQuery({
    queryKey: qk.records(props.userId, props.workspaceId, activeListId, {
      search: serverSearch,
      sort: `${serverSort.column}:${serverSort.dir}`,
      status: serverStatusFilter ?? '',
    }),
    queryFn: ({ signal }) => api.getRecords(props.workspaceId, {
      list_id: activeListId,
      search: serverSearch || undefined,
      status: serverStatusFilter ?? undefined,
      sort: { column_id: serverSort.column, direction: serverSort.dir },
      limit: PAGE_LIMIT,
    }, signal),
    staleTime: 15_000,
  });

  const response: RecordsResponse | undefined = recordsQuery.data;
  const serverLists = useMemo(() => response?.lists ?? [], [response]);
  const activeServerList: RecordList | undefined = useMemo(
    () => serverLists.find((l) => l.id === activeListId) ?? serverLists[0],
    [serverLists, activeListId],
  );
  const history = useMemo(() => response?.history ?? {}, [response]);

  const effectiveNextCursor = extraCursor === undefined ? (activeServerList?.next_cursor ?? null) : extraCursor;
  const hasNextPage = effectiveNextCursor !== null;
  // When the unfiltered list is completely loaded in memory, search, status filter,
  // and sorting execute locally in 0 ms with zero D1 network roundtrips.
  const isCompleteLocal = Boolean(activeServerList)
    && serverSearch === ''
    && serverStatusFilter === null
    && !hasNextPage;

  // Sync search/status/sort to the server ONLY when the list is paged or already server-filtered.
  useEffect(() => {
    if (!activeServerList || isCompleteLocal) return;
    const trimmed = searchInput.trim();
    if (trimmed === serverSearch) return;
    if (trimmed === '') {
      setServerSearch('');
      return;
    }
    const timer = window.setTimeout(() => setServerSearch(trimmed), 350);
    return () => window.clearTimeout(timer);
  }, [activeServerList, isCompleteLocal, searchInput, serverSearch]);

  useEffect(() => {
    if (!activeServerList || isCompleteLocal) return;
    if (statusFilter === serverStatusFilter) return;
    setServerStatusFilter(statusFilter);
  }, [activeServerList, isCompleteLocal, statusFilter, serverStatusFilter]);

  useEffect(() => {
    if (!activeServerList || isCompleteLocal) return;
    if (sort.column === serverSort.column && sort.dir === serverSort.dir) return;
    setServerSorts((prev) => ({ ...prev, [activeListId]: sort }));
  }, [activeServerList, isCompleteLocal, activeListId, sort, serverSort]);

  const base: RecordsBase = useMemo(() => ({
    revision: response?.revision ?? 0,
    rows: extraRows.length > 0 ? [...(activeServerList?.rows ?? []), ...extraRows] : (activeServerList?.rows ?? []),
    columns: activeServerList?.columns ?? [],
    lists: serverLists.map((l) => ({ id: l.id, name: l.name, source_kind: l.source_kind ?? 'custom' })),
  }), [response?.revision, activeServerList, extraRows, serverLists]);

  const draft = useRecordsDraft({ userId: props.userId, workspaceId: props.workspaceId, listId: activeListId, base });

  const allLists = useMemo(() => {
    const known = new Map(serverLists.map((l) => [l.id, { id: l.id, name: l.name, total: l.total_rows ?? null }] as const));
    for (const pending of draft.pendingLists) {
      if (!known.has(pending.id)) known.set(pending.id, { id: pending.id, name: pending.name, total: null });
    }
    return [...known.values()];
  }, [serverLists, draft.pendingLists]);

  // Personal view preferences: widths and order persist per scope, never as
  // business events. Hidden columns ride alongside in component state.
  const [columnWidths, setColumnWidths] = useState<Record<string, number>>({});
  const [columnOrder, setColumnOrder] = useState<string[] | null>(null);

  const visibleColumns = useMemo(() => {
    const ordered = columnOrder
      ? [...draft.columns].sort((a, b) => {
        const rank = new Map(columnOrder.map((id, index) => [id, index]));
        return (rank.get(a.id) ?? 9999) - (rank.get(b.id) ?? 9999);
      })
      : draft.columns;
    return ordered.filter((c) => !hiddenColumns.has(c.id));
  }, [draft.columns, hiddenColumns, columnOrder]);

  const columnById = useMemo(() => new Map(draft.columns.map((c) => [c.id, c])), [draft.columns]);

  const sortOptions = useMemo(() => {
    const options: Array<{ id: string; label: string }> = [];
    const seen = new Set<string>();
    const add = (id: string, label: string) => {
      if (!id || seen.has(id)) return;
      seen.add(id);
      options.push({ id, label });
    };
    if (activeListId === 'tasks') {
      add('due', 'Due date');
      add('created', 'Created');
    } else if (activeListId === 'notes') {
      add('occurred', 'Date');
    } else if (activeListId === 'drafts') {
      add('updated', 'Recently changed');
    } else {
      add('created', 'Created');
      add('updated', 'Recently changed');
    }
    for (const col of draft.columns) {
      if (col.capabilities?.sortable === false) continue;
      add(col.id, col.name);
    }
    return options;
  }, [activeListId, draft.columns]);

  const effectiveSearch = isCompleteLocal ? searchInput.trim() : serverSearch;
  const effectiveStatus = isCompleteLocal ? statusFilter : serverStatusFilter;

  const builtInViews = useMemo(() => {
    const views: Array<{ id: string; name: string; custom?: boolean }> = [{ id: 'all', name: 'All' }];
    if (activeListId === 'leads') {
      views.push(
        { id: 'warm_hot', name: 'Warm & Hot' },
        { id: 'mine', name: 'Assigned to me' },
        { id: 'missing_contact', name: 'Missing contact' },
      );
    } else if (activeListId === 'tasks') {
      views.push(
        { id: 'open', name: 'Open' },
        { id: 'overdue', name: 'Overdue' },
        { id: 'mine', name: 'Assigned to me' },
      );
    } else if (draft.columns.some((c) => c.id === 'assignee' || c.id === 'assignee_user_id')) {
      views.push({ id: 'mine', name: 'Assigned to me' });
    }
    for (const cv of customViews) {
      views.push({ id: cv.id, name: cv.name, custom: true });
    }
    return views;
  }, [activeListId, draft.columns, customViews]);

  const filteredRows = useMemo(() => {
    const activeRows = draft.rows.filter((r) => !draft.removedIds.has(r.id));
    const applyBuiltInView = (list: OverlayRow[]): OverlayRow[] => {
      if (activeViewId === 'warm_hot') {
        return list.filter((row) => {
          const st = String(row.cells['status'] ?? row.record_cells?.['status']?.value ?? '').trim().toLowerCase();
          return st === 'warm' || st === 'hot';
        });
      }
      if (activeViewId === 'open') {
        return list.filter((row) => {
          const st = String(row.cells['status'] ?? row.record_cells?.['status']?.value ?? '').trim().toLowerCase();
          return st !== 'done' && st !== 'cancelled' && st !== 'completed';
        });
      }
      if (activeViewId === 'overdue') {
        return list.filter((row) => {
          const st = String(row.cells['status'] ?? row.record_cells?.['status']?.value ?? '').trim().toLowerCase();
          if (['done', 'cancelled', 'completed', 'won'].includes(st)) return false;
          const dueText = String(row.cells['due'] ?? '');
          return isLocalDateOverdue(dueText);
        });
      }
      if (activeViewId === 'mine') {
        const myName = (props.members[props.userId] ?? '').trim().toLowerCase();
        return list.filter((row) => {
          const semantic = row.record_cells?.['assignee']?.value ?? row.record_cells?.['assignee_user_id']?.value;
          if (semantic === props.userId) return true;
          const text = String(row.cells['assignee'] ?? row.cells['assignee_user_id'] ?? '').trim().toLowerCase();
          return Boolean(myName && text === myName);
        });
      }
      if (activeViewId === 'missing_contact') {
        return list.filter((row) => {
          const phone = String(row.cells['phone'] ?? '').trim();
          const email = String(row.cells['email'] ?? '').trim();
          return !phone && !email;
        });
      }
      return list;
    };

    if (!isCompleteLocal) return applyBuiltInView(activeRows);

    const searchNeedle = searchInput.trim().toLowerCase();
    const statusNeedle = statusFilter ? statusFilter.trim().toLowerCase() : null;

    let matching = applyBuiltInView(activeRows);
    if (statusNeedle || searchNeedle) {
      matching = matching.filter((row) => {
        if (statusNeedle) {
          const rowStatus = String(row.cells['status'] ?? row.record_cells?.['status']?.value ?? '').trim().toLowerCase();
          if (rowStatus !== statusNeedle) return false;
        }
        if (searchNeedle) {
          if (row.id.toLowerCase().includes(searchNeedle)) return true;
          for (const val of Object.values(row.cells)) {
            if (val && val.toLowerCase().includes(searchNeedle)) return true;
          }
          return false;
        }
        return true;
      });
    }

    const sortCol = columnById.get(sort.column);
    if (sort.column === serverSort.column && sort.dir === serverSort.dir) {
      return matching;
    }
    if (sort.column === serverSort.column && sort.dir !== serverSort.dir && !sortCol && sort.column !== 'updated' && sort.column !== 'occurred') {
      const provisional = matching.filter((r) => r.provisional);
      const saved = matching.filter((r) => !r.provisional).reverse();
      return provisional.length > 0 ? [...provisional, ...saved] : saved;
    }
    return [...matching].sort((a, b) => compareOverlayRows(a, b, sortCol, sort.column, sort.dir));
  }, [draft.rows, draft.removedIds, isCompleteLocal, searchInput, statusFilter, activeViewId, props.members, props.userId, columnById, sort, serverSort]);

  // Changed rows the active search/status excludes stay pinned with an explanation.
  const pinnedRows = useMemo(() => {
    if (!effectiveSearch && !effectiveStatus) return [];
    const dirtyIds = new Set<string>();
    for (const op of draft.ops) {
      if (op.op === 'cell.set' || op.op === 'cell.clear') dirtyIds.add(op.row_ref.id);
      else if (op.op === 'row.create') dirtyIds.add(op.row_ref.id);
    }
    const visibleIds = new Set(filteredRows.map((f) => f.id));
    return draft.rows.filter(
      (r) => !draft.removedIds.has(r.id) && (dirtyIds.has(r.id) || r.provisional) && !visibleIds.has(r.id),
    );
  }, [effectiveSearch, effectiveStatus, draft.ops, draft.rows, draft.removedIds, filteredRows]);

  const displayRows = useMemo(
    () => (pinnedRows.length > 0 ? [...pinnedRows, ...filteredRows] : filteredRows),
    [pinnedRows, filteredRows],
  );

  // Dirty markers for the grid and editor: overlay rows already carry edited
  // values, so markers only flag which cells differ from the saved base.
  const dirtyCells = useMemo(() => {
    const markers: Record<string, { rowId: string; columnId: string; baseValue: string; currentValue: string; timestamp: number }> = {};
    for (const op of draft.ops) {
      if (op.op === 'cell.set') {
        markers[`${op.row_ref.id}:${op.column_id}`] = {
          rowId: op.row_ref.id,
          columnId: op.column_id,
          baseValue: '',
          currentValue: typeof op.value === 'string' ? op.value : displayValue(op.value),
          timestamp: 0,
        };
      } else if (op.op === 'cell.clear') {
        markers[`${op.row_ref.id}:${op.column_id}`] = {
          rowId: op.row_ref.id, columnId: op.column_id, baseValue: '', currentValue: '', timestamp: 0,
        };
      }
    }
    return markers;
  }, [draft.ops]);

  // Saved base versions for conflict preconditions on grid gestures.
  const baseVersions = useMemo(() => {
    const map = new Map<string, string>();
    for (const row of base.rows) {
      for (const [columnId, cell] of Object.entries(row.record_cells ?? {})) {
        map.set(`${row.id}:${columnId}`, cell.version);
      }
    }
    return map;
  }, [base]);

  // Stable refs so grid & editor callbacks stay memoized across single-cell edits.
  const rowsRef = useRef(draft.rows);
  rowsRef.current = draft.rows;
  const baseRowsRef = useRef(base.rows);
  baseRowsRef.current = base.rows;
  const columnByIdRef = useRef(columnById);
  columnByIdRef.current = columnById;
  const visibleColumnsRef = useRef(visibleColumns);
  visibleColumnsRef.current = visibleColumns;
  const filteredRowsRef = useRef(filteredRows);
  filteredRowsRef.current = filteredRows;
  const baseVersionsRef = useRef(baseVersions);
  baseVersionsRef.current = baseVersions;
  const activeServerListRef = useRef(activeServerList);
  activeServerListRef.current = activeServerList;
  const selectedIdsRef = useRef(selectedIds);
  selectedIdsRef.current = selectedIds;

  const refOfRow = useCallback((rowId: string): RecordRef => {
    const overlay = rowsRef.current.find((r) => r.id === rowId);
    if (overlay?.ref) return overlay.ref;
    const kind = listKindOf(activeServerListRef.current?.source_kind, 'custom');
    return { kind, id: rowId };
  }, []);

  // Personal view preferences load for this scope (state declared above).
  useEffect(() => {
    setColumnWidths({});
    setColumnOrder(null);
    try {
      const raw = localStorage.getItem(`otis:records-view:${props.userId}:${props.workspaceId}:${activeListId}`);
      if (raw) {
        const parsed = JSON.parse(raw) as { widths?: Record<string, number>; order?: string[] };
        if (parsed.widths) setColumnWidths(parsed.widths);
        if (Array.isArray(parsed.order)) setColumnOrder(parsed.order);
      }
    } catch {
      // Personal prefs are best effort; the grid works without them.
    }
  }, [props.userId, props.workspaceId, activeListId]);
  useEffect(() => {
    try {
      localStorage.setItem(
        `otis:records-view:${props.userId}:${props.workspaceId}:${activeListId}`,
        JSON.stringify({ widths: columnWidths, order: columnOrder }),
      );
    } catch {
      // Best effort.
    }
  }, [columnWidths, columnOrder, props.userId, props.workspaceId, activeListId]);

  const [pasteReview, setPasteReview] = useState<{ rows: Array<{ rowId: string; values: string[] }> } | null>(null);
  const [patchReviews, setPatchReviews] = useState<import('@otis/contracts').RecordsPatch[]>([]);

  // Durable assistant patches: apply once when the draft they target is the
  // open one; otherwise keep them reviewable without painting another scope.
  const handleRecordsPatch = useCallback((patch: import('@otis/contracts').RecordsPatch) => {
    const target = patch.draft;
    const matchesOpen = target.mode === 'draft' && target.draft_id === draft.draftId && target.generation === draft.generation;
    if (!matchesOpen) {
      setPatchReviews((prev) => (prev.some((p) => p.patch_id === patch.patch_id) ? prev : [...prev, patch]));
      return;
    }
    // Merge onto the authoritative base: attach saved preconditions so the
    // later manual save still conflicts honestly, and drop anything invalid.
    const staged = mergeRecordsPatch(rowsRef.current, patch.operations);
    if (staged.length > 0) {
      draft.stageOps(`Otis proposal (${staged.length})`, staged);
      toast.success(`Otis proposed ${staged.length} edit${staged.length === 1 ? '' : 's'} — review, then Save.`);
    }
    setPatchReviews((prev) => prev.filter((p) => p.patch_id !== patch.patch_id));
  }, [draft]);

  const [skippedNotice, setSkippedNotice] = useState<string | null>(null);
  const skippedTimer = useRef<number | null>(null);
  const flagSkipped = useCallback((count: number, what: string) => {
    setSkippedNotice(`${count} ${what} need${count === 1 ? 's' : ''} the row form and ${count === 1 ? 'was' : 'were'} kept unchanged.`);
    if (skippedTimer.current !== null) window.clearTimeout(skippedTimer.current);
    skippedTimer.current = window.setTimeout(() => setSkippedNotice(null), 5000);
  }, []);

  const stageGridEdits = useCallback((label: string, edits: GridCellEdit[]) => {
    const cols = columnByIdRef.current;
    const versions = baseVersionsRef.current;
    const currentRows = rowsRef.current;
    const rowMap = new Map(currentRows.map((r) => [r.id, r]));
    const ops: RecordEdit[] = edits.map((edit) => {
      const column = cols.get(edit.columnId);
      const existingVal = rowMap.get(edit.rowId)?.record_cells?.[edit.columnId]?.value;
      return {
        op: 'cell.set',
        op_id: `op_cell_${crypto.randomUUID().slice(0, 8)}`,
        row_ref: refOfRow(edit.rowId),
        column_id: edit.columnId,
        value: column ? parseTextInput(column, edit.text, existingVal) : edit.text,
        base_token: versions.get(`${edit.rowId}:${edit.columnId}`),
      };
    });
    draft.stageOps(label, ops);
  }, [draft.stageOps, refOfRow]);

  const handleGridCellsEdited = useCallback((edits: GridCellEdit[]) => {
    stageGridEdits(`Edit ${edits.length} ${edits.length === 1 ? 'cell' : 'cells'}`, edits);
  }, [stageGridEdits]);

  const handleGridFillRange = useCallback((edits: GridCellEdit[]) => {
    stageGridEdits(`Fill ${edits.length} ${edits.length === 1 ? 'cell' : 'cells'}`, edits);
  }, [stageGridEdits]);

  const handleSkippedReadonly = useCallback((count: number) => {
    flagSkipped(count, 'structured cells');
  }, [flagSkipped]);

  const handleGridClear = useCallback((cells: GridCellEdit[]) => {
    const versions = baseVersionsRef.current;
    const ops: RecordEdit[] = cells.map((edit) => ({
      op: 'cell.clear',
      op_id: `op_cell_${crypto.randomUUID().slice(0, 8)}`,
      row_ref: refOfRow(edit.rowId),
      column_id: edit.columnId,
      base_token: versions.get(`${edit.rowId}:${edit.columnId}`),
    }));
    draft.stageOps(`Clear ${cells.length} cells`, ops);
  }, [draft.stageOps, refOfRow]);

  const listKind = listKindOf(activeServerList?.source_kind, 'custom');

  const handleGridPaste = useCallback((startRowIndex: number, startColumnId: string, values: string[][]) => {
    const cols = visibleColumnsRef.current;
    const colMap = columnByIdRef.current;
    const versions = baseVersionsRef.current;
    const currentFiltered = filteredRowsRef.current;
    const plan = planPaste(
      cols,
      currentFiltered.map((r) => r.id),
      startRowIndex,
      startColumnId,
      values,
      {
        makeRowId: () => `row_${crypto.randomUUID()}`,
        listKind,
        listId: activeListId,
        refOf: (rowId, isNew) => (isNew ? { kind: listKind, id: rowId } : refOfRow(rowId)),
        baseOf: (rowId, columnId) => versions.get(`${rowId}:${columnId}`),
      },
    );
    if (plan.ops.length > 0) {
      const typedOps = plan.ops.map((op) => {
        if (op.op !== 'cell.set') return op;
        const column = colMap.get(op.column_id);
        if (!column || typeof op.value !== 'string') return op;
        return { ...op, value: parseTextInput(column, op.value) };
      });
      draft.stageOps(`Paste ${values.length} rows`, typedOps);
    }
    if (plan.reviewRows.length > 0) {
      setPasteReview({ rows: plan.reviewRows });
    }
    if (plan.skippedStructured > 0) flagSkipped(plan.skippedStructured, 'structured cells');
  }, [listKind, activeListId, refOfRow, draft.stageOps, flagSkipped]);

  const handleCellChange = useCallback((rowId: string, columnId: string, next: string) => {
    const column = columnByIdRef.current.get(columnId);
    if (next === '') {
      draft.clearCell(refOfRow(rowId), columnId);
      return;
    }
    const existingVal = rowsRef.current.find((r) => r.id === rowId)?.record_cells?.[columnId]?.value;
    draft.setCell(refOfRow(rowId), columnId, column ? parseTextInput(column, next, existingVal) : next);
  }, [draft.clearCell, draft.setCell, refOfRow]);

  const handleCellValue = useCallback((rowId: string, columnId: string, next: RecordValue) => {
    draft.setCell(refOfRow(rowId), columnId, next);
  }, [draft.setCell, refOfRow]);

  const handleAddRow = useCallback(() => {
    const kind = listKindOf(activeServerListRef.current?.source_kind, 'custom');
    draft.createRow(kind);
  }, [draft.createRow]);

  const handleDeleteRow = useCallback((rowId: string) => {
    draft.removeRow(refOfRow(rowId));
    setSelectedRowForEditor((prev) => (prev?.id === rowId ? null : prev));
  }, [draft.removeRow, refOfRow]);

  const handleOpenRow = useCallback((rowId: string) => {
    const row = rowsRef.current.find((r) => r.id === rowId);
    if (row) setSelectedRowForEditor(row);
  }, []);

  const handleSortColumn = useCallback((columnId: string, direction: 'asc' | 'desc') => {
    const lid = activeListIdRef.current;
    setSorts((prev) => ({ ...prev, [lid]: { column: columnId, dir: direction } }));
  }, []);

  const handleHideColumn = useCallback((id: string) => {
    setHiddenColumns((prev) => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  }, []);

  const handleToggleColumn = useCallback((id: string) => {
    setHiddenColumns((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleRenameColumn = useCallback((columnId: string, label: string) => {
    draft.updateField(columnId, label);
  }, [draft.updateField]);

  const handleRemoveColumn = useCallback((columnId: string) => {
    draft.archiveField(columnId);
  }, [draft.archiveField]);

  const handleColumnWidth = useCallback((columnId: string, width: number) => {
    setColumnWidths((prev) => ({ ...prev, [columnId]: width }));
  }, []);

  const handleColumnOrder = useCallback((order: string[]) => {
    setColumnOrder(order);
  }, []);

  const handleSelectionChange = useCallback((ids: string[]) => {
    setSelectedIds(ids);
  }, []);

  const handleAddColumn = useCallback((label: string, type: RecordFieldType) => {
    const fieldId = draft.createField(label, type);
    setIsAddColumnOpen(false);
    // A retained paste review lands its first kept value per row into the
    // new column as one more group, instead of vanishing with the dialog.
    if (pasteReview) {
      const fillOps: RecordEdit[] = [];
      for (const entry of pasteReview.rows) {
        const first = entry.values.find((text) => text.trim() !== '');
        if (first === undefined) continue;
        fillOps.push({
          op: 'cell.set',
          op_id: `op_cell_${crypto.randomUUID().slice(0, 8)}`,
          row_ref: refOfRow(entry.rowId),
          column_id: fieldId,
          value: first,
        });
      }
      if (fillOps.length > 0) draft.stageOps(`Fill new column ${label}`, fillOps);
      setPasteReview(null);
    }
  }, [draft.createField, draft.stageOps, refOfRow, pasteReview]);

  const handleCreateList = useCallback((name: string) => {
    // Stage the creation manifest under the destination scope before
    // switching: the hook flushes the current draft to the old scope on
    // switch, so staging here first would lose the new list's draft.
    const trimmed = name.trim();
    if (!trimmed) return;
    const newListId = `lst_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const newFieldId = `fld_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const creationOps: RecordEdit[] = [
      { op: 'list.create', op_id: `op_list_${crypto.randomUUID().slice(0, 8)}`, list_id: newListId, name: trimmed, source_kind: 'custom' },
      { op: 'field.create', op_id: `op_field_${crypto.randomUUID().slice(0, 8)}`, field_id: newFieldId, list_id: newListId, label: 'Name', type: 'text' },
    ];
    try {
      const existing = loadRecordsDraft(props.userId, props.workspaceId, newListId);
      const merged = [...(existing?.operations as RecordEdit[] ?? []), ...creationOps];
      storeRecordsDraft(props.userId, props.workspaceId, newListId, {
        draftId: existing?.draftId ?? `drd_${crypto.randomUUID()}`,
        generation: (existing?.generation ?? 0) + 1,
        baseRevision: existing?.baseRevision ?? -1,
        operations: merged,
      });
    } catch {
      // The new scope still opens; its draft simply starts empty.
    }
    setIsAddListOpen(false);
    setActiveListId(newListId);
    props.onNavigateToList?.(props.workspaceId, newListId);
  }, [props]);

  const invalidateRecords = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['otis', props.userId, props.workspaceId, 'records'] });
    setExtraRows([]);
    setExtraCursor(undefined);
  }, [queryClient, props.userId, props.workspaceId]);

  const refreshQuietly = useCallback(() => {
    void queryClient.invalidateQueries({
      queryKey: ['otis', props.userId, props.workspaceId, 'records'],
      refetchType: 'active',
    });
  }, [queryClient, props.userId, props.workspaceId]);

  const applyCachePatch = useCallback((patch: RecordsPatchPayload) => {
    const withMembers: RecordsPatchPayload = patch.members ? patch : { ...patch, members: membersRef.current };
    queryClient.setQueriesData<RecordsResponse>(
      { queryKey: ['otis', props.userId, props.workspaceId, 'records'] },
      (old) => patchRecordsResponseData(old, withMembers),
    );
    setExtraRows((prev) => (prev.length > 0 ? patchRowsWithValues(prev, withMembers) : prev));
  }, [queryClient, props.userId, props.workspaceId]);

  const scheduleSavedBannerClear = useCallback(() => {
    if (savedMessageTimerRef.current !== null) window.clearTimeout(savedMessageTimerRef.current);
    savedMessageTimerRef.current = window.setTimeout(() => setSavedMessage(null), 4000);
  }, []);

  const handleSave = useCallback(async (manifestOverride?: SaveManifest) => {
    // Fence every async continuation to the scope captured here through
    // current refs: a list, workspace, account, or draft switch mid-flight
    // must not let an old response acknowledge, conflict, or fail a
    // different draft. When the UI has moved on, the old scope's pending
    // receipt is preserved independently (see below).
    const saveScope = { userId: props.userId, workspaceId: props.workspaceId, listId: activeListId, draftId: draft.draftId };
    const live = () =>
      scopeRef.current.userId === saveScope.userId &&
      scopeRef.current.workspaceId === saveScope.workspaceId &&
      scopeRef.current.listId === saveScope.listId &&
      scopeRef.current.draftId === saveScope.draftId;
    const recordOwnSaveId = (id: string) => {
      const next = [...ownSaveIdsRef.current.slice(-49), id];
      ownSaveIdsRef.current = next;
    };
    const sendChunk = async (manifest: SaveManifest) => {
      recordOwnSaveId(manifest.saveId);
      return api.saveRecords(saveScope.workspaceId, {
        schema_version: 1,
        save_id: manifest.saveId,
        action_id: manifest.actionId,
        chunk_index: manifest.chunkIndex,
        chunk_count: manifest.chunkCount,
        list_id: manifest.listId,
        operations: manifest.operations,
      });
    };
    const applyConflict = (
      opId: string | null,
      message: string,
      operationsSource: RecordEdit[],
      details?: {
        columnId?: string;
        rowRef?: RecordRef;
        currentValue?: RecordValue;
        currentDisplay?: string;
        currentToken?: string;
        updatedAt?: string;
      },
    ) => {
      if (!live()) return;
      const op = opId ? operationsSource.find((o) => o.op_id === opId) : undefined;
      const yourValue = op?.op === 'cell.set' ? op.value : op?.op === 'cell.clear' ? null : undefined;
      draft.setConflict({
        opId,
        message,
        columnId: details?.columnId ?? (op && 'column_id' in op ? op.column_id : undefined),
        rowRef: details?.rowRef ?? (op && 'row_ref' in op ? op.row_ref : undefined),
        yourValue,
        currentValue: details?.currentValue,
        currentDisplay: details?.currentDisplay,
        currentToken: details?.currentToken,
        updatedAt: details?.updatedAt,
      });
      // Refresh non-conflicted cells in the background without losing dirty edits.
      refreshQuietly();
    };
    const needsBackgroundReload = (operations: RecordEdit[], status: string): boolean => {
      if (status === 'already_applied') return true;
      const hasCalcCol = draft.columns.some((c) => c.type === 'calculation');
      if (hasCalcCol) return true;
      return operations.some((op) =>
        op.op === 'row.restore' || op.op === 'field.restore' || op.op === 'item.edit' || op.op === 'calculation.define',
      );
    };

    if (manifestOverride) {
      setSavedMessage(null);
      try {
        const res = await sendChunk(manifestOverride);
        if (!live()) return;
        if (res.status === 'applied' || res.status === 'already_applied') {
          draft.ackSave(manifestOverride, res);
          applyCachePatch({
            listId: manifestOverride.listId,
            committedRevision: res.committed_revision,
            operations: manifestOverride.operations,
            affectedValues: res.affected_values,
            idMappings: res.id_mappings,
          });
          lastSyncAtRef.current = Date.now();
          if (needsBackgroundReload(manifestOverride.operations, res.status)) {
            refreshQuietly();
          }
          const count = res.affected_count ?? manifestOverride.operations.length;
          setSavedMessage(count === 0 ? 'Already saved. No changes to apply.' : `Saved ${count} change${count === 1 ? '' : 's'} to workspace memory.`);
          scheduleSavedBannerClear();
        } else if (res.status === 'conflict') {
          const first = res.conflicts?.[0] as {
            op_id?: string;
            message?: string;
            column_id?: string;
            target_ref?: RecordRef;
            current_value?: RecordValue;
            current_display?: string;
            current_token?: string;
            updated_at?: string;
          } | undefined;
          applyConflict(
            first?.op_id ?? null,
            first?.message ?? 'Another edit landed first. Review both values, then keep yours or take the saved one.',
            manifestOverride.operations,
            {
              columnId: first?.column_id,
              rowRef: first?.target_ref,
              currentValue: first?.current_value,
              currentDisplay: first?.current_display,
              currentToken: first?.current_token,
              updatedAt: first?.updated_at,
            },
          );
        } else {
          draft.failSave(manifestOverride, 'The save was rejected and nothing changed. Your draft is intact.', false);
        }
      } catch (err) {
        if (!live()) return;
        if (err instanceof ApiError) {
          if (err.status === 409) {
            const raw = err.details as {
              conflict?: {
                op_id?: string;
                target_ref?: RecordRef;
                column_id?: string;
                reason?: string;
                current_token?: string;
                current_value?: RecordValue;
                current_display?: string;
                updated_at?: string;
              };
              op_id?: string;
              target_ref?: RecordRef;
              column_id?: string;
              reason?: string;
              current_token?: string;
              current_value?: RecordValue;
              current_display?: string;
              updated_at?: string;
            } | undefined;
            const conflict = raw && typeof raw === 'object' && 'conflict' in raw && raw.conflict && typeof raw.conflict === 'object'
              ? raw.conflict
              : raw;
            applyConflict(
              conflict && typeof conflict.op_id === 'string' ? conflict.op_id : null,
              (conflict && typeof conflict.reason === 'string' && conflict.reason) || err.message,
              manifestOverride.operations,
              {
                columnId: conflict?.column_id,
                rowRef: conflict?.target_ref,
                currentValue: conflict?.current_value,
                currentDisplay: conflict?.current_display,
                currentToken: conflict?.current_token,
                updatedAt: conflict?.updated_at,
              },
            );
          } else if (err.status >= 500 || err.code === 'service_unavailable') {
            draft.failSave(
              manifestOverride,
              'The save response was lost, so it may or may not have committed. Retry with the same save, or refresh to check first.',
              true,
            );
          } else {
            draft.failSave(manifestOverride, err.message || 'The save failed and nothing changed. Your draft is intact.', false);
          }
        } else {
          draft.failSave(
            manifestOverride,
            'The save response was lost, so it may or may not have committed. Retry with the same save, or refresh to check first.',
            true,
          );
        }
      }
      return;
    }
    const chunks = buildSaveChunks(draft.ops);
    if (chunks.length === 0) return;
    setSavedMessage(null);
    const saveId = `save_${crypto.randomUUID()}`;
    let savedCount = 0;
    let shouldReload = false;
    for (let index = 0; index < chunks.length; index++) {
      const manifest = draft.beginSave({
        operations: chunks[index]!,
        chunkIndex: index,
        chunkCount: chunks.length,
        saveId,
      });
      if (!manifest) return;
      try {
        const res = await sendChunk(manifest);
        if (!live()) return;
        if (res.status === 'applied' || res.status === 'already_applied') {
          draft.ackSave(manifest, res);
          applyCachePatch({
            listId: manifest.listId,
            committedRevision: res.committed_revision,
            operations: manifest.operations,
            affectedValues: res.affected_values,
            idMappings: res.id_mappings,
          });
          lastSyncAtRef.current = Date.now();
          if (needsBackgroundReload(manifest.operations, res.status)) {
            shouldReload = true;
          }
          // Carry authoritative IDs and versions into not-yet-submitted
          // chunks before freezing their requests: later chunks may address
          // rows this chunk just created.
          remapPendingChunks(chunks, index + 1, res.id_mappings, res.affected_values);
          savedCount += res.affected_count ?? manifest.operations.length;
          continue;
        }
        if (res.status === 'conflict') {
          const first = res.conflicts?.[0] as {
            op_id?: string;
            message?: string;
            column_id?: string;
            target_ref?: RecordRef;
            current_value?: RecordValue;
            current_display?: string;
            current_token?: string;
            updated_at?: string;
          } | undefined;
          applyConflict(
            first?.op_id ?? null,
            first?.message ?? 'Another edit landed first. Review both values, then keep yours or take the saved one.',
            manifest.operations,
            {
              columnId: first?.column_id,
              rowRef: first?.target_ref,
              currentValue: first?.current_value,
              currentDisplay: first?.current_display,
              currentToken: first?.current_token,
              updatedAt: first?.updated_at,
            },
          );
          if (savedCount > 0) setSavedMessage(`${savedCount} saved · ${draft.ops.length} pending. Review the conflict, then Save again.`);
          return;
        }
        draft.failSave(
          manifest,
          savedCount > 0
            ? `${savedCount} saved · remaining changes kept. The save was rejected and nothing further changed.`
            : 'The save was rejected and nothing changed. Your draft is intact.',
          false,
        );
        return;
      } catch (err) {
        if (!live()) return;
        if (err instanceof ApiError) {
          if (err.status === 409) {
            const raw = err.details as {
              conflict?: {
                op_id?: string;
                target_ref?: RecordRef;
                column_id?: string;
                reason?: string;
                current_token?: string;
                current_value?: RecordValue;
                current_display?: string;
                updated_at?: string;
              };
              op_id?: string;
              target_ref?: RecordRef;
              column_id?: string;
              reason?: string;
              current_token?: string;
              current_value?: RecordValue;
              current_display?: string;
              updated_at?: string;
            } | undefined;
            const conflict = raw && typeof raw === 'object' && 'conflict' in raw && raw.conflict && typeof raw.conflict === 'object'
              ? raw.conflict
              : raw;
            applyConflict(
              conflict && typeof conflict.op_id === 'string' ? conflict.op_id : null,
              (conflict && typeof conflict.reason === 'string' && conflict.reason) || err.message,
              manifest.operations,
              {
                columnId: conflict?.column_id,
                rowRef: conflict?.target_ref,
                currentValue: conflict?.current_value,
                currentDisplay: conflict?.current_display,
                currentToken: conflict?.current_token,
                updatedAt: conflict?.updated_at,
              },
            );
            if (savedCount > 0) setSavedMessage(`${savedCount} saved · ${draft.ops.length} pending. Review the conflict, then Save again.`);
            return;
          }
          if (err.status >= 500 || err.code === 'service_unavailable') {
            draft.failSave(
              manifest,
              savedCount > 0
                ? `${savedCount} saved · the next response was lost, so it may or may not have committed. Retry with the same save.`
                : 'The save response was lost, so it may or may not have committed. Retry with the same save, or refresh to check first.',
              true,
            );
            return;
          }
          draft.failSave(
            manifest,
            savedCount > 0
              ? `${savedCount} saved · remaining changes kept. ${err.message || 'The save failed.'}`
              : err.message || 'The save failed and nothing changed. Your draft is intact.',
            false,
          );
          return;
        }
        draft.failSave(
          manifest,
          savedCount > 0
            ? `${savedCount} saved · the next response was lost, so it may or may not have committed. Retry with the same save.`
            : 'The save response was lost, so it may or may not have committed. Retry with the same save, or refresh to check first.',
          true,
        );
        return;
      }
    }
    if (shouldReload) refreshQuietly();
    setSavedMessage(savedCount === 0 ? 'Already saved. No changes to apply.' : `Saved ${savedCount} change${savedCount === 1 ? '' : 's'} to workspace memory.`);
    scheduleSavedBannerClear();
  }, [draft, props.workspaceId, activeListId, applyCachePatch, refreshQuietly, scheduleSavedBannerClear]);

  // Optional Auto-save: disabled by default so manual Save/Undo/Discard contract stays intact.
  useEffect(() => {
    if (!autoSave) return;
    if (draft.dirtyCount === 0 || draft.saveStatus.status !== 'clean') return;
    const timer = window.setTimeout(() => {
      void handleSave();
    }, AUTO_SAVE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [autoSave, draft.dirtyCount, draft.generation, draft.saveStatus.status, handleSave]);

  const handleRetryUnknown = useCallback(() => {
    const status = draft.saveStatus;
    if (status.status === 'unknown') {
      void handleSave(status.manifest);
    }
  }, [draft.saveStatus, handleSave]);

  const handleLoadMore = useCallback(async () => {
    const cursor = extraCursor === undefined ? activeServerList?.next_cursor ?? null : extraCursor;
    if (!cursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await api.getRecords(props.workspaceId, {
        list_id: activeListId,
        search: serverSearch || undefined,
        status: serverStatusFilter ?? undefined,
        sort: { column_id: serverSort.column, direction: serverSort.dir },
        cursor,
        limit: PAGE_LIMIT,
      }, undefined);
      const list = page.lists.find((l) => l.id === activeListId);
      if (list) {
        setExtraRows((prev) => {
          const known = new Set(prev.map((r) => r.id));
          return [...prev, ...list.rows.filter((r) => !known.has(r.id))];
        });
        setExtraCursor(list.next_cursor ?? null);
      } else {
        setExtraCursor(null);
      }
    } catch {
      toast.error('Could not load more rows');
    } finally {
      setLoadingMore(false);
    }
  }, [extraCursor, activeServerList?.next_cursor, loadingMore, props.workspaceId, activeListId, serverSearch, serverStatusFilter, serverSort]);

  const loadMoreRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return;
    const sentinel = loadMoreRef.current;
    if (!sentinel) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries[0]?.isIntersecting) void handleLoadMore();
    }, { rootMargin: '400px' });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [handleLoadMore, filteredRows.length]);

  const handleCopySelection = useCallback(async () => {
    const ids = selectedIdsRef.current;
    const selected = filteredRowsRef.current.filter((r) => ids.includes(r.id));
    if (selected.length === 0) return;
    const cols = visibleColumnsRef.current;
    const header = cols.map((c) => c.name).join('\t');
    const lines = selected.map((row) => cols.map((c) => String(row.cells[c.id] ?? '')).join('\t'));
    const tsv = [header, ...lines].join('\n');
    setCopying(true);
    try {
      await navigator.clipboard.writeText(tsv);
      setCopyFeedback('Copied');
    } catch {
      setCopyFeedback('Copy failed');
    } finally {
      setCopying(false);
      window.setTimeout(() => setCopyFeedback(null), 2500);
    }
  }, []);

  const handleRemoveSelection = useCallback(() => {
    const ids = selectedIdsRef.current;
    const fallbackKind = listKindOf(activeServerListRef.current?.source_kind, 'custom');
    for (const id of ids) {
      const row = filteredRowsRef.current.find((r) => r.id === id);
      if (row) draft.removeRow(row.ref ?? { kind: fallbackKind, id });
    }
    setSelectedIds([]);
  }, [draft.removeRow]);

  const handleAskOtisSelection = useCallback(() => {
    const ids = selectedIdsRef.current;
    if (ids.length === 0) return;
    const primaryCol = visibleColumnsRef.current[0]?.id ?? 'name';
    const picked = filteredRowsRef.current
      .filter((r) => ids.includes(r.id))
      .slice(0, 10)
      .map((r) => r.cells[primaryCol] || r.id);
    const listLabel = activeServerListRef.current?.name ?? activeListIdRef.current;
    setSuggestedQuestion(
      `Review these ${ids.length} selected items from ${listLabel} (${picked.join(', ')}${ids.length > 10 ? '…' : ''}): summarize status, flag overdue or missing details, and suggest next steps.`,
    );
    setIsAskOtisOpen(true);
  }, []);

  const handleAskOtisRow = useCallback((rowId: string, prompt?: string) => {
    const row = rowsRef.current.find((r) => r.id === rowId);
    const primaryCol = visibleColumnsRef.current[0]?.id ?? 'name';
    const label = row?.cells[primaryCol] || rowId;
    setSuggestedQuestion(
      prompt ?? `Show me everything on ${label}. Read the saved client file and include sources. Client reference: ${rowId}`,
    );
    setIsAskOtisOpen(true);
  }, []);

  const handleDuplicateRow = useCallback((rowId: string) => {
    const row = rowsRef.current.find((r) => r.id === rowId);
    if (!row) return;
    const kind = listKindOf(activeServerListRef.current?.source_kind, 'custom');
    const newRowId = `row_${crypto.randomUUID()}`;
    const rowRef: RecordRef = { kind, id: newRowId };
    const cols = visibleColumnsRef.current.filter((c) => c.type !== 'calculation' && c.capabilities?.editable !== false);
    const primaryCol = cols[0]?.id ?? 'name';
    const initialValues: Record<string, RecordValue> = {};
    const ops: RecordEdit[] = [];
    for (const col of cols) {
      const rawVal = row.record_cells?.[col.id]?.value ?? row.cells[col.id];
      if (rawVal === undefined || rawVal === null || rawVal === '') continue;
      if (col.id === primaryCol || col.id === 'name' || col.id === 'title') {
        initialValues[col.id] = `${String(row.cells[col.id] ?? rawVal)} (copy)`;
      } else {
        ops.push({
          op: 'cell.set',
          op_id: `op_dup_${crypto.randomUUID().slice(0, 8)}`,
          row_ref: rowRef,
          column_id: col.id,
          value: rawVal,
        });
      }
    }
    draft.stageOps('Duplicate row', [
      {
        op: 'row.create',
        op_id: `op_row_${crypto.randomUUID().slice(0, 8)}`,
        list_id: activeListIdRef.current,
        row_ref: rowRef,
        ...(Object.keys(initialValues).length > 0 ? { initial_values: initialValues } : {}),
      },
      ...ops,
    ]);
    toast('Duplicated row in draft — Save to commit');
  }, [draft.stageOps]);

  const handleExportCsv = useCallback(() => {
    const listName = activeServerListRef.current?.name ?? activeListIdRef.current;
    const csv = buildSafeCsv(visibleColumnsRef.current, filteredRowsRef.current);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${listName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'records'}.csv`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
    toast.success(`Exported ${filteredRowsRef.current.length} rows to CSV`);
  }, []);

  const handleSelectView = useCallback((viewId: string) => {
    setActiveViewId(viewId);
    const custom = customViews.find((v) => v.id === viewId);
    if (custom) {
      setSearchInput(custom.search);
      setStatusFilter(custom.statusFilter);
      setSorts((prev) => ({ ...prev, [activeListId]: custom.sort }));
      setHiddenColumns(new Set(custom.hiddenColumns));
    } else if (viewId === 'all') {
      setSearchInput('');
      setStatusFilter(null);
    }
    props.onNavigateToList?.(props.workspaceId, activeListId, true, viewId === 'all' ? null : viewId);
  }, [customViews, activeListId, props.onNavigateToList, props.workspaceId]);

  const handleSaveCurrentView = useCallback(() => {
    const name = window.prompt('Name this saved view:');
    const trimmed = name?.trim();
    if (!trimmed) return;
    const nextView: CustomSavedView = {
      id: `view_${crypto.randomUUID().slice(0, 8)}`,
      name: trimmed.slice(0, 32),
      search: searchInput,
      statusFilter,
      sort,
      hiddenColumns: [...hiddenColumns],
    };
    const updated = [...customViews, nextView].slice(-8);
    setCustomViews(updated);
    setActiveViewId(nextView.id);
    try {
      localStorage.setItem(
        `otis:records-views:${props.userId}:${props.workspaceId}:${activeListId}`,
        JSON.stringify(updated),
      );
    } catch {
      // Best effort.
    }
    props.onNavigateToList?.(props.workspaceId, activeListId, true, nextView.id);
    toast.success(`Saved view "${nextView.name}"`);
  }, [searchInput, statusFilter, sort, hiddenColumns, customViews, props.userId, props.workspaceId, activeListId, props.onNavigateToList]);

  const handleDeleteCustomView = useCallback((viewId: string) => {
    const updated = customViews.filter((v) => v.id !== viewId);
    setCustomViews(updated);
    if (activeViewId === viewId) {
      setActiveViewId('all');
      props.onNavigateToList?.(props.workspaceId, activeListId, true, null);
    }
    try {
      localStorage.setItem(
        `otis:records-views:${props.userId}:${props.workspaceId}:${activeListId}`,
        JSON.stringify(updated),
      );
    } catch {
      // Best effort.
    }
  }, [customViews, activeViewId, props.userId, props.workspaceId, activeListId, props.onNavigateToList]);

  const handleGridFocusCellChange = useCallback(
    (cell: { rowId: string; columnId: string; editing: boolean } | null) => {
      if (typeof globalThis.EventSource === 'undefined') return;
      const listIdNow = activeListIdRef.current;
      const nextKey = cell ? `${listIdNow}:${cell.rowId}:${cell.columnId}:${cell.editing ? 1 : 0}` : `${listIdNow}:clear`;
      const now = Date.now();
      const prev = lastPresenceRef.current;
      if (prev.key === nextKey && now - prev.at < 15_000) return;
      if (!cell?.editing && now - prev.at < 2500 && prev.key.startsWith(`${listIdNow}:`)) return;
      lastPresenceRef.current = { key: nextKey, at: now };
      void api.updateRecordsPresence(props.workspaceId, {
        list_id: listIdNow,
        row_id: cell?.rowId ?? null,
        column_id: cell?.columnId ?? null,
        editing: Boolean(cell?.editing),
      }).catch(() => {
        // Ephemeral presence is best effort; zero user disruption.
      });
    },
    [props.workspaceId],
  );

  const handleRestoreVersion = useCallback(async (historyId: string) => {
    if (undoingId) return;
    setUndoingId(historyId);
    try {
      const preview = await api.undoPreview(props.workspaceId, historyId, 'single');
      const changes = [
        ...preview.preview.affected_entities.flatMap((e) => e.changes),
        ...preview.preview.affected_tasks.flatMap((t) => t.changes),
        ...(preview.preview.affected_context ?? []).flatMap((c) => c.changes),
      ].slice(0, 4);
      const proceed = window.confirm(
        `Undo this saved change?${changes.length > 0 ? `\n\n${changes.join('\n')}` : ''}`,
      );
      if (!proceed) return;
      const committed = await api.undo(props.workspaceId, historyId, {
        mode: 'single',
        clientOperationId: `cop_rec_${crypto.randomUUID()}`,
        expectedRevision: preview.preview.expected_revision,
      });
      if (committed.status === 'applied' || committed.status === 'already_applied') {
        setIsHistoryOpen(false);
        invalidateRecords();
        toast.success('Saved change undone');
      } else {
        toast.error(committed.error?.message ?? 'Could not undo this change');
      }
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'Could not undo this change');
    } finally {
      setUndoingId(null);
    }
  }, [props.workspaceId, invalidateRecords, undoingId]);

  // Scoped shortcuts: Ctrl/Cmd+S saves, Ctrl/Cmd+Z/Y undo/redo the draft.
  // Native text undo keeps working inside inputs and textareas. The window
  // listener only acts when focus sits inside this screen's grid region, so
  // composer and dialog inputs elsewhere keep their own keys.
  const draftRef = useRef(draft);
  const saveRef = useRef(handleSave);
  const activeListIdRef = useRef(activeListId);
  const membersRef = useRef(props.members);
  membersRef.current = props.members;
  // The fence scope commits during render, not in a passive effect: an old
  // request continuation settling between commit and effect would otherwise
  // still observe the previous screen as live. The assignment is idempotent.
  const scopeRef = useRef({ userId: props.userId, workspaceId: props.workspaceId, listId: activeListId, draftId: draft.draftId });
  scopeRef.current = { userId: props.userId, workspaceId: props.workspaceId, listId: activeListId, draftId: draft.draftId };
  useEffect(() => {
    draftRef.current = draft;
    saveRef.current = handleSave;
    activeListIdRef.current = activeListId;
  });

  // Zero-polling live multi-user sync via workspace SSE + visibilitychange catch-up.
  useEffect(() => {
    if (typeof globalThis.EventSource === 'undefined') {
      setLiveStatus('closed');
      return;
    }
    let closed = false;
    let source: EventSource | null = null;
    let reconnectTimer: number | null = null;

    const connect = () => {
      if (closed) return;
      setLiveStatus('connecting');
      const es = new globalThis.EventSource(api.recordsStreamUrl(props.workspaceId), { withCredentials: true });
      source = es;

      es.addEventListener('open', () => {
        if (!closed) setLiveStatus('live');
      });
      es.addEventListener('ready', () => {
        if (!closed) {
          setLiveStatus('live');
          lastSyncAtRef.current = Date.now();
        }
      });
      es.addEventListener('heartbeat', () => {
        if (!closed) setLiveStatus('live');
      });
      es.addEventListener('records_changed', (ev) => {
        if (closed) return;
        setLiveStatus('live');
        lastSyncAtRef.current = Date.now();
        try {
          const payload = JSON.parse((ev as MessageEvent<string>).data) as RecordsStreamChangeEvent;
          if (payload.save_id && ownSaveIdsRef.current.includes(payload.save_id)) {
            if (typeof payload.revision === 'number') {
              applyCachePatch({ committedRevision: payload.revision });
            }
            return;
          }
          if (payload.affected_values && payload.affected_values.length > 0) {
            applyCachePatch({
              listId: payload.target_list_ids?.[0],
              targetListIds: payload.target_list_ids,
              committedRevision: payload.revision,
              affectedValues: payload.affected_values,
            });
            const dirtyKeys = new Set<string>();
            for (const op of draftRef.current.ops) {
              if (op.op === 'cell.set' || op.op === 'cell.clear') {
                dirtyKeys.add(`${op.row_ref.id}:${op.column_id}`);
              }
            }
            const actorName = (payload.source === 'agent' || payload.source === 'workspace_mutation') && !payload.actor_user_id
              ? 'Otis'
              : (payload.actor_user_id ? membersRef.current[payload.actor_user_id] ?? 'Teammate' : 'Teammate');
            const nowMs = Date.now();
            const additions: Record<string, { rowId: string; columnId: string; actorName?: string; timestamp: number }> = {};
            for (const av of payload.affected_values) {
              const rowId = av.row_ref.id;
              const key = `${rowId}:${av.column_id}`;
              if (!dirtyKeys.has(key)) {
                additions[key] = { rowId, columnId: av.column_id, actorName, timestamp: nowMs };
              }
            }
            if (Object.keys(additions).length > 0) {
              setRecentPeerCells((prev) => ({ ...prev, ...additions }));
              if (peerClearTimerRef.current !== null) window.clearTimeout(peerClearTimerRef.current);
              peerClearTimerRef.current = window.setTimeout(() => {
                const cutoff = Date.now() - PEER_HIGHLIGHT_MS;
                setRecentPeerCells((prev) => {
                  const next: typeof prev = {};
                  for (const [k, v] of Object.entries(prev)) {
                    if (v.timestamp > cutoff) next[k] = v;
                  }
                  return next;
                });
              }, PEER_HIGHLIGHT_MS + 50);
            }
          }
          if (payload.requires_refresh || !payload.affected_values || payload.affected_values.length === 0) {
            refreshQuietly();
          }
        } catch {
          // Malformed SSE frame: ignore and let next event or catch-up handle it.
        }
      });
      es.addEventListener('records_presence', (ev) => {
        if (closed) return;
        try {
          const payload = JSON.parse((ev as MessageEvent<string>).data) as RecordsStreamPresenceEvent;
          if (Array.isArray(payload.peers)) {
            setPeerPresenceAll(payload.peers);
          }
        } catch {
          // Malformed presence frame: ignore.
        }
      });
      es.addEventListener('membership_revoked', () => {
        if (closed) return;
        setLiveStatus('closed');
        es.close();
      });
      es.addEventListener('resync_required', () => {
        if (closed) return;
        setLiveStatus('resyncing');
        refreshQuietly();
      });
      es.addEventListener('error', () => {
        if (closed) return;
        setLiveStatus('resyncing');
        if (es.readyState === globalThis.EventSource.CLOSED) {
          es.close();
          if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
          reconnectTimer = window.setTimeout(() => {
            if (!closed) {
              refreshQuietly();
              connect();
            }
          }, 3000);
        }
      });
    };

    connect();

    const onVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - lastSyncAtRef.current > 5000) {
        lastSyncAtRef.current = Date.now();
        refreshQuietly();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      closed = true;
      document.removeEventListener('visibilitychange', onVisibility);
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      source?.close();
      void api.updateRecordsPresence(props.workspaceId, { leaving: true }).catch(() => {});
    };
  }, [props.workspaceId, applyCachePatch, refreshQuietly]);

  const activeListPeers = useMemo(
    () => peerPresenceAll.filter((p) => p.user_id !== props.userId && p.list_id === activeListId),
    [peerPresenceAll, props.userId, activeListId],
  );
  const peerViewingNames = useMemo(
    () => [...new Set(activeListPeers.map((p) => p.display_name || props.members[p.user_id] || 'Teammate'))],
    [activeListPeers, props.members],
  );

  // Global keyboard shortcuts matching Chat shell: Ctrl+K, Alt+N, Alt+I, ?.
  useEffect(() => {
    const onGlobalKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setIsUnifiedSearchOpen(true);
        return;
      }
      const target = e.target as HTMLElement | null;
      const isEditable = Boolean(
        target && (
          target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable
        ),
      );
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        props.onNavigate(props.workspaceId, null);
        return;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'i') {
        e.preventDefault();
        props.onNavigate(props.workspaceId, null);
        return;
      }
      if (!isEditable && !e.ctrlKey && !e.metaKey && !e.altKey && e.key === '?') {
        e.preventDefault();
        setShortcutsOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onGlobalKey);
    return () => window.removeEventListener('keydown', onGlobalKey);
  }, [props.onNavigate, props.workspaceId]);

  useEffect(() => {
    const region = gridRegionRef.current;
    if (!region) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = event.ctrlKey || event.metaKey;
      if (!mod || !region.contains(document.activeElement)) return;
      const target = event.target as HTMLElement | null;
      const inTextInput = !!target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
      const key = event.key.toLowerCase();
      if (key === 's') {
        event.preventDefault();
        if (draftRef.current.dirtyCount > 0) {
          (document.activeElement as HTMLElement | null)?.blur?.();
          window.setTimeout(() => void saveRef.current(), 0);
        }
      } else if ((key === 'z' || key === 'y') && !inTextInput) {
        event.preventDefault();
        if (key === 'z' && !event.shiftKey) draftRef.current.undo();
        else draftRef.current.redo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Navigation & supporting panes (unchanged production behavior)
  const mineQuery = useNavChats(props.userId, props.workspaceId, 'mine', false);
  const teamQuery = useNavChats(props.userId, props.workspaceId, 'team', false);
  const ownChats = useMemo(() => mineQuery.data?.chats ?? [], [mineQuery.data]);
  const teamChats = useMemo(
    () => (teamQuery.data?.chats ?? []).filter((chat) => chat.author_user_id !== props.userId),
    [teamQuery.data, props.userId],
  );
  const [renameTarget, setRenameTarget] = useState<{ id: string; title: string } | null>(null);
  const [renameTitle, setRenameTitle] = useState('');
  const [renamingChat, setRenamingChat] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; title: string } | null>(null);
  const [deletingChat, setDeletingChat] = useState(false);
  const [createWorkspaceOpen, setCreateWorkspaceOpen] = useState(false);
  const [newWorkspaceName, setNewWorkspaceName] = useState('');
  const [creatingWs, setCreatingWs] = useState(false);

  const handleSidebarNavigate = useCallback((ws: string, nextChat: string | null) => {
    if (ws !== props.workspaceId) props.onNavigate(ws, nextChat);
    else setSidebarChatId(nextChat);
  }, [props]);

  const handleConfirmRename = useCallback(async () => {
    if (!renameTarget || renamingChat) return;
    const trimmed = renameTitle.trim();
    if (!trimmed) return;
    setRenamingChat(true);
    try {
      await api.renameChat(props.workspaceId, renameTarget.id, trimmed);
      void queryClient.invalidateQueries({ queryKey: qk.chats(props.userId, props.workspaceId, 'mine') });
      void queryClient.invalidateQueries({ queryKey: qk.chat(props.userId, props.workspaceId, renameTarget.id) });
      toast.success('Conversation renamed');
      setRenameTarget(null);
    } catch {
      toast.error('Could not rename conversation');
    } finally {
      setRenamingChat(false);
    }
  }, [renameTarget, renamingChat, renameTitle, props.workspaceId, props.userId, queryClient]);

  const handleConfirmDelete = useCallback(async () => {
    if (!deleteTarget || deletingChat) return;
    setDeletingChat(true);
    try {
      await api.deleteChat(props.workspaceId, deleteTarget.id);
      void queryClient.invalidateQueries({ queryKey: qk.chats(props.userId, props.workspaceId, 'mine') });
      void queryClient.invalidateQueries({ queryKey: qk.chats(props.userId, props.workspaceId, 'team') });
      toast.success('Conversation deleted');
      setDeleteTarget(null);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || deleteTarget.id.startsWith('new-'))) {
        void queryClient.invalidateQueries({ queryKey: qk.chats(props.userId, props.workspaceId, 'mine') });
        void queryClient.invalidateQueries({ queryKey: qk.chats(props.userId, props.workspaceId, 'team') });
        toast.success('Conversation deleted');
        setDeleteTarget(null);
      } else {
        toast.error('Could not delete conversation');
      }
    } finally {
      setDeletingChat(false);
    }
  }, [deleteTarget, deletingChat, props.workspaceId, props.userId, queryClient]);

  const handleConfirmCreateWorkspace = useCallback(async () => {
    const trimmed = newWorkspaceName.trim();
    if (!trimmed || creatingWs) return;
    setCreatingWs(true);
    try {
      const result = await api.createWorkspace(trimmed);
      await props.onRefreshSession?.();
      props.onNavigate(result.workspace.id, null);
      toast.success('Workspace created');
      setCreateWorkspaceOpen(false);
    } catch {
      toast.error('Could not create workspace');
    } finally {
      setCreatingWs(false);
    }
  }, [newWorkspaceName, creatingWs, props]);

  const navProps = {
    userId: props.userId,
    workspaceName: props.workspaces.find((w) => w.id === props.workspaceId)?.name ?? 'Workspace',
    workspaces: props.workspaces,
    workspaceId: props.workspaceId,
    ownChats,
    teamChats,
    activeChatId: null,
    members: props.members,
    isRecordsActive: true,
    loading: mineQuery.isPending || teamQuery.isPending,
    hasMore: Boolean(mineQuery.data?.nextCursor || teamQuery.data?.nextCursor),
    onLoadMore: async () => {
      if (mineQuery.data?.nextCursor) await fetchMoreChats(queryClient, props.userId, props.workspaceId, 'mine');
      if (teamQuery.data?.nextCursor) await fetchMoreChats(queryClient, props.userId, props.workspaceId, 'team');
    },
    onSelectChat: (chatId: string) => {
      setIsNavDrawerOpen(false);
      props.onNavigate(props.workspaceId, chatId);
    },
    onNewChat: () => {
      setIsNavDrawerOpen(false);
      props.onNavigate(props.workspaceId, null);
    },
    onOpenRecords: () => {
      setIsNavDrawerOpen(false);
    },
    onSwitchWorkspace: (id: string) => {
      setIsNavDrawerOpen(false);
      props.onNavigate(id, null);
    },
    onOpenSettings: () => {
      setIsNavDrawerOpen(false);
      setSettingsOpen(true);
    },
    onOpenSearch: () => {
      setIsNavDrawerOpen(false);
      setIsUnifiedSearchOpen(true);
    },
    onRenameChat: (chatId: string, currentTitle: string) => {
      setRenameTarget({ id: chatId, title: currentTitle });
      setRenameTitle(currentTitle);
    },
    onDeleteChat: (chatId: string, currentTitle: string) => {
      setDeleteTarget({ id: chatId, title: currentTitle });
    },
    onCreateWorkspace: () => {
      setNewWorkspaceName('');
      setCreateWorkspaceOpen(true);
    },
  };

  const saveStatus = draft.saveStatus;
  const activeList = activeServerList;
  const listTotal = activeList?.total_rows ?? null;

  const conflictComparison = useMemo<RecordConflictComparison | null>(() => {
    if (saveStatus.status !== 'conflict') return null;
    const info = saveStatus.info;
    const matchingOp = info.opId ? draft.ops.find((op) => op.op_id === info.opId) : undefined;
    const columnId = info.columnId ?? (matchingOp && 'column_id' in matchingOp ? matchingOp.column_id : undefined);
    const rowId = info.rowRef?.id ?? (matchingOp && 'row_ref' in matchingOp ? matchingOp.row_ref.id : undefined);
    const row = rowId ? base.rows.find((r) => r.id === rowId) ?? draft.rows.find((r) => r.id === rowId) : undefined;
    const primaryColId = draft.columns[0]?.id ?? 'name';
    const rowLabel = row ? (row.cells[primaryColId] || row.id) : rowId;
    const col = columnId ? columnById.get(columnId) : undefined;
    const columnName = col?.name ?? columnId;
    const yourRaw = info.yourValue !== undefined
      ? info.yourValue
      : matchingOp?.op === 'cell.set'
        ? matchingOp.value
        : matchingOp?.op === 'cell.clear'
          ? null
          : undefined;
    const yoursRawText = yourRaw !== undefined ? displayValue(yourRaw) : '';
    const yours = (columnId === 'assignee' || columnId === 'assignee_user_id') && yoursRawText && props.members[yoursRawText]
      ? props.members[yoursRawText]!
      : yoursRawText;
    const savedRawText = info.currentDisplay
      ?? (info.currentValue !== undefined
        ? displayValue(info.currentValue)
        : (row && columnId ? row.cells[columnId] ?? '' : ''));
    const saved = (columnId === 'assignee' || columnId === 'assignee_user_id') && savedRawText && props.members[savedRawText]
      ? props.members[savedRawText]!
      : savedRawText;
    if (!yours && !saved && !columnName && !rowLabel) return null;
    return {
      opId: info.opId,
      columnId,
      columnName,
      rowLabel,
      yours: yours || '(empty)',
      saved: saved || '(empty)',
      updatedAt: info.updatedAt,
    };
  }, [saveStatus, draft.ops, draft.columns, draft.rows, base.rows, columnById, props.members]);

  const resolvedEditorRow = useMemo(() => {
    if (!selectedRowForEditor) return null;
    return draft.rows.find((r) => r.id === selectedRowForEditor.id) ?? selectedRowForEditor;
  }, [selectedRowForEditor, draft.rows]);

  const handleToggleAutoSave = useCallback((next: boolean) => {
    setAutoSave(next);
  }, []);

  const handleOpenHistory = useCallback(() => {
    setIsHistoryOpen(true);
    refreshQuietly();
  }, [refreshQuietly]);

  const handleSelectList = useCallback((id: string) => {
    setActiveListId(id);
    props.onNavigateToList?.(props.workspaceId, id);
  }, [props.onNavigateToList, props.workspaceId]);

  const handleToggleViewMode = useCallback(() => {
    setViewMode((prev) => (prev === 'grid' ? 'cards' : 'grid'));
  }, []);

  useEffect(() => () => {
    if (savedMessageTimerRef.current !== null) window.clearTimeout(savedMessageTimerRef.current);
    if (peerClearTimerRef.current !== null) window.clearTimeout(peerClearTimerRef.current);
    if (skippedTimer.current !== null) window.clearTimeout(skippedTimer.current);
  }, []);

  // Frozen records target for assistant turns composed beside the grid.
  // Called once per send: the target, selection, and delta travel with the
  // accepted input and never shift under navigation, retry, or later saves.
  const recordsContextProvider = useCallback((): import('@otis/contracts').RecordsContext | null => {
    const selectedRefs = selectedIds
      .map((id) => draft.rows.find((r) => r.id === id)?.ref)
      .filter((ref): ref is RecordRef => !!ref);
    return buildRecordsContext({
      listId: activeListId,
      draftId: draft.draftId,
      generation: draft.generation,
      dirty: draft.dirtyCount > 0,
      selectedRows: selectedRefs,
      visibleRows: filteredRows.map((row) => row.ref ?? { kind: listKindOf(activeServerList?.source_kind, 'custom'), id: row.id }),
      columnIds: visibleColumns.map((c) => c.id),
      search: effectiveSearch,
      sort: { column_id: sort.column, direction: sort.dir },
      operations: draft.ops,
    });
  }, [selectedIds, draft, filteredRows, visibleColumns, activeListId, activeServerList?.source_kind, effectiveSearch, sort]);

  return (
    <div className="otis-shell h-dvh bg-background text-foreground flex">
      <Toaster theme="dark" position="top-center" visibleToasts={2} closeButton toastOptions={{ className: 'otis-toast', duration: 3000 }} offset={64} />
      <HistoryNav variant="sidebar" {...navProps} />
      <HistoryNav variant="drawer" open={isNavDrawerOpen} {...navProps} onClose={() => setIsNavDrawerOpen(false)} />

      <main id="main-content" className="otis-main flex flex-1 flex-col min-w-0 h-full overflow-hidden">
        <header className="otis-topbar flex h-12 items-center justify-between border-b border-border px-4 bg-background shrink-0">
          <div className="otis-topbar__identity flex items-center gap-2 min-w-0">
            <Button
              variant="ghost"
              size="icon"
              type="button"
              className="otis-iconbutton otis-topbar__menu md:hidden"
              aria-label="Open navigation menu"
              aria-expanded={isNavDrawerOpen}
              onClick={() => setIsNavDrawerOpen(true)}
            >
              <MenuIcon />
            </Button>
            <span className="otis-wordmark text-base text-foreground tracking-tight">Your information</span>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="sm" type="button" className="h-8 gap-2 font-medium text-sm">
                  <span className="truncate">{activeList?.name ?? 'Lists'}</span>
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" side="bottom">
                {allLists.map((list) => (
                  <DropdownMenuItem
                    key={list.id}
                    onSelect={() => handleSelectList(list.id)}
                    className={list.id === activeListId ? 'bg-accent' : ''}
                  >
                    <span className="flex-1 font-medium">{list.name}</span>
                    {typeof list.total === 'number' && (
                      <span className="text-xs text-subtle">{list.total} rows</span>
                    )}
                  </DropdownMenuItem>
                ))}
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => setIsAddListOpen(true)} className="gap-2">
                  <span>Create new list</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <span className="otis-topbar__subtitle text-xs text-subtle hidden sm:inline">
              {typeof listTotal === 'number' ? `${filteredRows.length} of ${listTotal}` : `${filteredRows.length} rows`}
            </span>
          </div>

          <div className="otis-topbar__actions flex items-center gap-2">
            <Button
              variant={isAskOtisOpen ? 'secondary' : 'ghost'}
              size="sm"
              type="button"
              className="gap-2 text-xs font-medium"
              onClick={() => setIsAskOtisOpen((prev) => !prev)}
              aria-expanded={isAskOtisOpen}
            >
              <SparklesIcon />
              <span>Ask Otis</span>
            </Button>
          </div>
        </header>

        <RecordsControlBar
          lists={allLists}
          activeListId={activeListId}
          onSelectList={handleSelectList}
          onOpenNewList={() => setIsAddListOpen(true)}
          searchQuery={searchInput}
          onSearchChange={setSearchInput}
          searching={!isCompleteLocal && searchInput.trim() !== serverSearch}
          statusFilter={statusFilter}
          onStatusFilterChange={setStatusFilter}
          sort={sort}
          sortOptions={sortOptions}
          onSortChange={handleSortColumn}
          viewMode={viewMode}
          onToggleViewMode={handleToggleViewMode}
          columns={draft.columns}
          hiddenColumns={hiddenColumns}
          onToggleColumn={handleToggleColumn}
          onOpenAddColumn={() => setIsAddColumnOpen(true)}
          onAddRow={handleAddRow}
          selectionCount={selectedIds.length}
          onAskOtisSelection={handleAskOtisSelection}
          onCopySelection={() => void handleCopySelection()}
          onRemoveSelection={handleRemoveSelection}
          onClearSelection={() => setSelectedIds([])}
          copying={copying}
          copyFeedback={copyFeedback}
          onOpenHistory={handleOpenHistory}
          onOpenDuplicates={() => setIsDuplicatesOpen(true)}
          onOpenImport={() => setIsImportOpen(true)}
          onExportCsv={handleExportCsv}
          onRefresh={invalidateRecords}
          isRefreshing={recordsQuery.isFetching}
          autoSave={autoSave}
          onToggleAutoSave={handleToggleAutoSave}
          liveStatus={typeof globalThis.EventSource !== 'undefined' ? liveStatus : undefined}
          peerViewingCount={peerViewingNames.length}
          peerViewingNames={peerViewingNames}
          views={builtInViews}
          activeViewId={activeViewId}
          onSelectView={handleSelectView}
          onSaveCurrentView={handleSaveCurrentView}
          onDeleteCustomView={handleDeleteCustomView}
        />

        <RecordsEditBar
          dirtyCount={draft.dirtyCount}
          canUndo={draft.canUndo}
          canRedo={draft.canRedo}
          onUndo={draft.undo}
          onRedo={draft.redo}
          onDiscard={draft.discard}
          onSave={() => void handleSave()}
          saving={saveStatus.status === 'saving'}
          conflictMessage={saveStatus.status === 'conflict' ? saveStatus.info.message : null}
          conflictComparison={conflictComparison}
          onKeepMine={() => draft.clearConflict('keep-mine')}
          onUseSaved={() => draft.clearConflict('use-saved')}
          unknownOutcome={saveStatus.status === 'unknown' ? saveStatus.message : null}
          onRetrySave={handleRetryUnknown}
          errorMessage={saveStatus.status === 'error' ? saveStatus.message : null}
          savedMessage={savedMessage}
          onDismissSaved={() => setSavedMessage(null)}
        />
        {!draft.storageDurable && draft.dirtyCount > 0 && (
          <p role="note" className="px-4 py-1 text-xs text-subtle border-b border-border shrink-0">
            Draft recovery is limited to this tab on this device.
          </p>
        )}
        {skippedNotice && (
          <p role="status" className="px-4 py-1 text-xs text-subtle border-b border-border shrink-0">
            {skippedNotice}
          </p>
        )}
        {pasteReview && (
          <div role="alert" className="flex flex-wrap items-center gap-2 px-4 py-2 bg-warning/10 border-b border-border text-xs shrink-0">
            <span className="flex-1 min-w-40 font-medium">
              Pasted values extended beyond the last column and were kept for review, not clipped.
            </span>
            <Button variant="default" size="sm" onClick={() => setIsAddColumnOpen(true)} className="h-6 px-2 text-xs">
              Create column for them
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setPasteReview(null)} className="h-6 px-2 text-xs">
              Discard
            </Button>
          </div>
        )}
        {patchReviews.map((patch) => (
          <div key={patch.patch_id} role="status" className="flex flex-wrap items-center gap-2 px-4 py-2 bg-card border-b border-border text-xs shrink-0">
            <span className="flex-1 min-w-40">
              <span className="font-medium">Otis proposed {patch.op_count} edit{patch.op_count === 1 ? '' : 's'}</span>
              <span className="text-subtle"> for another draft state — nothing was painted here. </span>
              <span className="text-subtle">{describePatchOps(patch.operations)}</span>
            </span>
            <Button variant="ghost" size="sm" onClick={() => setPatchReviews((prev) => prev.filter((p) => p.patch_id !== patch.patch_id))} className="h-6 px-2 text-xs">
              Dismiss
            </Button>
          </div>
        ))}

        <div className="flex flex-1 min-h-0 overflow-hidden relative" ref={gridRegionRef}>
          <div className="flex-1 min-w-0 h-full overflow-hidden flex flex-col">
            {recordsQuery.isPending ? (
              <div role="status" className="p-4 text-xs text-subtle">Loading saved information…</div>
            ) : recordsQuery.isError ? (
              <div role="alert" className="flex flex-col items-start gap-2 p-4">
                <p className="text-xs font-medium">Could not load these records. Your saved data is unchanged.</p>
                <Button variant="outline" size="sm" type="button" onClick={() => void recordsQuery.refetch()}>
                  Retry
                </Button>
              </div>
            ) : !activeList ? (
              <div role="status" className="flex flex-col items-start gap-2 p-4">
                <p className="text-xs font-medium">No information lists yet.</p>
                <Button variant="outline" size="sm" type="button" onClick={() => setIsAddListOpen(true)}>
                  Create a list
                </Button>
              </div>
            ) : (
              <>
                {pinnedRows.length > 0 && (
                  <div className="px-4 pt-2 shrink-0">
                    <p className="text-xs text-subtle">
                      {pinnedRows.length} changed {pinnedRows.length === 1 ? 'row stays' : 'rows stay'} visible while searching.
                    </p>
                  </div>
                )}
                {viewMode === 'grid' ? (
                  <GridErrorBoundary onSwitchCards={() => setViewMode('cards')}>
                    <Suspense fallback={<div role="status" className="p-4 text-xs text-subtle">Loading spreadsheet…</div>}>
                      <RecordsGridLazy
                        columns={visibleColumns}
                        rows={displayRows}
                        dirtyCells={dirtyCells}
                        recentPeerCells={recentPeerCells}
                        peerPresence={activeListPeers}
                        onFocusCellChange={handleGridFocusCellChange}
                        onAskOtisRow={handleAskOtisRow}
                        onDuplicateRow={handleDuplicateRow}
                        onDeleteRow={handleDeleteRow}
                        sort={sort}
                        members={props.members}
                        totalRows={listTotal}
                        hasMore={hasNextPage}
                        onLoadMore={handleLoadMore}
                        loadingMore={loadingMore}
                        onCellsEdited={handleGridCellsEdited}
                        onCellValue={handleCellValue}
                        onCellsCleared={handleGridClear}
                        onSkippedReadonly={handleSkippedReadonly}
                        onPasteAt={handleGridPaste}
                        onFillRange={handleGridFillRange}
                        onAppendRow={handleAddRow}
                        onOpenRow={handleOpenRow}
                        onSortColumn={handleSortColumn}
                        onHideColumn={handleHideColumn}
                        onRenameColumn={handleRenameColumn}
                        onRemoveColumn={handleRemoveColumn}
                        onSelectionChange={handleSelectionChange}
                        onColumnWidth={handleColumnWidth}
                        onColumnOrder={handleColumnOrder}
                        columnWidths={columnWidths}
                      />
                    </Suspense>
                  </GridErrorBoundary>
                ) : (
                  <RecordRowList
                    rows={displayRows}
                    columns={visibleColumns}
                    dirtyCells={dirtyCells}
                    onSelectRow={handleOpenRow}
                    onAddRow={handleAddRow}
                  />
                )}
                <div ref={loadMoreRef} aria-hidden="true" className="h-1 shrink-0" />
                {loadingMore && (
                  <p role="status" className="px-4 py-1 text-xs text-subtle shrink-0">Loading more rows…</p>
                )}
              </>
            )}
          </div>

          {isAskOtisOpen && activeList && (
            <div className="hidden lg:block w-96 h-full border-l border-border bg-card shrink-0">
              <AskOtisPane
                list={activeList}
                dirtyCount={draft.dirtyCount}
                focusedRow={resolvedEditorRow}
                onClose={() => setIsAskOtisOpen(false)}
                recordsContextProvider={recordsContextProvider}
                workspaceId={props.workspaceId}
                userId={props.userId}
                members={props.members}
                workspaces={props.workspaces}
                onSignOut={props.onSignOut}
                onNavigate={handleSidebarNavigate}
                onRefreshSession={props.onRefreshSession}
                chatId={sidebarChatId}
                onSelectChat={setSidebarChatId}
                suggestedDraft={suggestedQuestion}
                onRecordsPatch={handleRecordsPatch}
              />
            </div>
          )}
        </div>
      </main>

      <RecordRowEditor
        workspaceId={props.workspaceId}
        userId={props.userId}
        onOpenChat={(id) => props.onNavigate(props.workspaceId, id)}
        open={Boolean(resolvedEditorRow)}
        row={resolvedEditorRow}
        columns={visibleColumns}
        dirtyCells={dirtyCells}
        members={props.members}
        onClose={() => setSelectedRowForEditor(null)}
        onCellChange={handleCellChange}
        onCellValue={handleCellValue}
        onDeleteRow={handleDeleteRow}
        dirtyCount={draft.dirtyCount}
        onSave={() => void handleSave()}
        isSaving={saveStatus.status === 'saving'}
        onAskOtisAboutRow={(row, question) => {
          setSuggestedQuestion(question ?? `Show me everything on ${row.cells.name ?? row.id}. Read the saved client file and include sources. Client reference: ${row.id}`);
          setSelectedRowForEditor(null);
          setIsAskOtisOpen(true);
        }}
      />

      <AddColumnDialog
        open={isAddColumnOpen}
        onClose={() => setIsAddColumnOpen(false)}
        onAddColumn={handleAddColumn}
      />

      <AddListDialog
        open={isAddListOpen}
        onClose={() => setIsAddListOpen(false)}
        onCreateList={handleCreateList}
      />

      <RecordsHistorySheet
        open={isHistoryOpen}
        history={history[activeListId] ?? []}
        onClose={() => setIsHistoryOpen(false)}
        onRestore={(historyId) => void handleRestoreVersion(historyId)}
      />

      {isAskOtisOpen && activeList && (
        <div className="lg:hidden fixed inset-0 z-50 flex flex-col justify-end bg-background/80">
          <div className="bg-card border-t border-border h-3/4 flex flex-col rounded-t-xl overflow-hidden shadow-popover">
            <AskOtisPane
              list={activeList}
              dirtyCount={draft.dirtyCount}
              focusedRow={selectedRowForEditor}
              onClose={() => setIsAskOtisOpen(false)}
              recordsContextProvider={recordsContextProvider}
              workspaceId={props.workspaceId}
              userId={props.userId}
              members={props.members}
              workspaces={props.workspaces}
              onSignOut={props.onSignOut}
              onNavigate={handleSidebarNavigate}
              onRefreshSession={props.onRefreshSession}
              chatId={sidebarChatId}
              onSelectChat={setSidebarChatId}
              suggestedDraft={suggestedQuestion}
              onRecordsPatch={handleRecordsPatch}
            />
          </div>
        </div>
      )}

      {settingsOpen && (
        <SettingsPane
          workspaceId={props.workspaceId}
          workspaceName={props.workspaces.find((w) => w.id === props.workspaceId)?.name ?? 'Workspace'}
          members={props.members}
          currentUserId={props.userId}
          currentUserRole={(props.workspaces.find((w) => w.id === props.workspaceId)?.role as 'owner' | 'member') ?? 'owner'}
          onClose={() => setSettingsOpen(false)}
          onSignOut={props.onSignOut}
          onWorkspaceCreated={(id) => props.onNavigate(id, null)}
        />
      )}

      <WorkspaceShellDialogs
        renameTarget={renameTarget}
        renameTitle={renameTitle}
        renamingChat={renamingChat}
        onRenameTitleChange={setRenameTitle}
        onCloseRename={() => setRenameTarget(null)}
        onConfirmRename={() => void handleConfirmRename()}
        deleteTarget={deleteTarget}
        deletingChat={deletingChat}
        onCloseDelete={() => setDeleteTarget(null)}
        onConfirmDelete={() => void handleConfirmDelete()}
        createWorkspaceOpen={createWorkspaceOpen}
        newWorkspaceName={newWorkspaceName}
        creatingWs={creatingWs}
        onNewWorkspaceNameChange={setNewWorkspaceName}
        onCloseCreateWorkspace={() => setCreateWorkspaceOpen(false)}
        onConfirmCreateWorkspace={() => void handleConfirmCreateWorkspace()}
        shortcutsOpen={shortcutsOpen}
        onCloseShortcuts={() => setShortcutsOpen(false)}
      />

      {activeList && (
        <RecordsImportDialog
          open={isImportOpen}
          workspaceId={props.workspaceId}
          listId={activeListId}
          listName={activeList.name}
          listKind={listKind}
          columns={draft.columns}
          existingRows={base.rows}
          onClose={() => setIsImportOpen(false)}
          onImported={() => invalidateRecords()}
        />
      )}

      {followUpsOpen && (
        <FollowUps
          workspaceId={props.workspaceId}
          userId={props.userId}
          open={followUpsOpen}
          onClose={() => setFollowUpsOpen(false)}
        />
      )}

      {savedMemoryOpen && (
        <SavedMemorySheet
          workspaceId={props.workspaceId}
          open={savedMemoryOpen}
          onClose={() => setSavedMemoryOpen(false)}
          onOpenChat={(chatId) => {
            setSavedMemoryOpen(false);
            props.onNavigate(props.workspaceId, chatId);
          }}
          onOpenClient={(entityId) => {
            setSavedMemoryOpen(false);
            const existingRow = draft.rows.find((r) => r.id === entityId);
            setSelectedRowForEditor(existingRow ?? { id: entityId, source: 'entity', cells: {} });
          }}
        />
      )}

      {historySearchOpen && (
        <WorkspaceHistorySearch
          workspaceId={props.workspaceId}
          open={historySearchOpen}
          onClose={() => setHistorySearchOpen(false)}
          onOpenChat={(id) => {
            setHistorySearchOpen(false);
            props.onNavigate(props.workspaceId, id);
          }}
          members={props.members}
        />
      )}

      <UnifiedSearchDialog
        open={isUnifiedSearchOpen}
        onClose={() => setIsUnifiedSearchOpen(false)}
        workspaceId={props.workspaceId}
        onNewChat={() => props.onNavigate(props.workspaceId, null)}
        onOpenFollowUps={() => setFollowUpsOpen(true)}
        onOpenSavedMemory={() => setSavedMemoryOpen(true)}
        onOpenHistorySearch={() => setHistorySearchOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
        onOpenShortcuts={() => setShortcutsOpen(true)}
        onSelectResult={(item) => {
          setIsUnifiedSearchOpen(false);
          if (item.category === 'chat') {
            props.onNavigate(props.workspaceId, item.chatId || item.id);
          } else if (item.category === 'entity') {
            const existingRow = draft.rows.find((r) => r.id === item.id);
            if (existingRow) {
              setSelectedRowForEditor(existingRow);
            } else {
              setSelectedRowForEditor({
                id: item.id,
                source: 'entity',
                cells: { name: item.title },
              });
            }
          } else if (item.category === 'task') {
            const existingRow = draft.rows.find((r) => r.id === item.id);
            if (existingRow) {
              setSelectedRowForEditor(existingRow);
            }
          }
        }}
      />

      <DuplicateMergeDialog
        open={isDuplicatesOpen}
        onClose={() => setIsDuplicatesOpen(false)}
        workspaceId={props.workspaceId}
        onMergeComplete={() => {
          invalidateRecords();
        }}
      />
    </div>
  );
}
