import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ClipboardEvent,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import { currencyFractionDigits, quoteMajorUnits, type RecordsPresenceEntry } from '@otis/contracts';
import { isLocalDateOverdue } from '../../i18n/format.js';
import type { DirtyCellState, RecordColumn, RecordValue } from './types.js';
import type { OverlayRow } from './useRecordsDraft.js';
import {
  computeAutoFitWidth,
  computeSelectionStats,
  formatCellDisplay,
  formatRangeAsTsv,
  getInlineEditorKind,
  hasInlineEditor,
  isCellInRange,
  isReadOnlyColumn,
  needsRowForm,
  normalizeRange,
  parseMoneyInput,
  parseTsvClipboard,
  type CellCoord,
  type CellRange,
  type GridCellEdit,
  type SelectionStats,
} from './gridCore.js';
import { StatusPill } from '../StatusPill.js';
import { Button } from '../ui/button.js';
import { Input } from '../ui/input.js';
import { Textarea } from '../ui/textarea.js';
import { ChoiceSelect } from '../ui/select.js';
import { Popover, PopoverAnchor, PopoverContent } from '../ui/popover.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu.js';
import {
  CalculatorIcon,
  CalendarIcon,
  CheckIcon,
  DollarIcon,
  HashIcon,
  MoreVerticalIcon,
  PhoneIcon,
  PlusIcon,
  TypeIcon,
  UserIcon,
} from '../icons.js';

export type PeerCellMarker =
  | number
  | boolean
  | { rowId: string; columnId: string; actorName?: string; timestamp: number };

export interface RecordsGridProps {
  columns: RecordColumn[];
  rows: OverlayRow[];
  onCellsEdited: (edits: GridCellEdit[]) => void;
  onCellsCleared: (cells: GridCellEdit[]) => void;
  onSkippedReadonly: (count: number) => void;
  onPasteAt: (startRowIndex: number, startColumnId: string, values: string[][]) => void;
  onFillRange: (edits: GridCellEdit[]) => void;
  onAppendRow: () => void;
  onOpenRow: (rowId: string) => void;
  onSortColumn: (columnId: string, direction: 'asc' | 'desc') => void;
  onHideColumn: (columnId: string) => void;
  onRenameColumn: (columnId: string, label: string) => void;
  onRemoveColumn: (columnId: string) => void;
  onSelectionChange: (rowIds: string[]) => void;
  onColumnWidth: (columnId: string, width: number) => void;
  onColumnOrder: (columnIds: string[]) => void;
  columnWidths: Record<string, number>;
  /** Optional structured cell value commit for currency, date, assignee, and boolean columns. */
  onCellValue?: (rowId: string, columnId: string, value: RecordValue) => void;
  /** Dirty cell map keyed by `${rowId}:${columnId}`. */
  dirtyCells?: Record<string, DirtyCellState>;
  /** Recently updated peer/Otis cell markers keyed by `${rowId}:${columnId}`. */
  recentPeerCells?: Record<string, PeerCellMarker>;
  /** Active sort spec for displaying header direction indicators. */
  sort?: { column: string; dir: 'asc' | 'desc' };
  /** Workspace members map (`userId -> displayName`) for inline assignee selection. */
  members?: Record<string, string>;
  /** Authoritative total row count when known. */
  totalRows?: number | null;
  /** Whether additional pages exist on the server. */
  hasMore?: boolean;
  onLoadMore?: () => void;
  loadingMore?: boolean;
  /** Optional ephemeral teammate presence markers on cells. */
  peerPresence?: RecordsPresenceEntry[];
  /** Emits focus/edit cell changes for soft presence broadcast. */
  onFocusCellChange?: (cell: { rowId: string; columnId: string; editing: boolean } | null) => void;
  /** Row context menu actions. */
  onAskOtisRow?: (rowId: string, prompt?: string) => void;
  onDuplicateRow?: (rowId: string) => void;
  onDeleteRow?: (rowId: string) => void;
}

const ROW_HEIGHT_PX = 32;
const VIRTUAL_THRESHOLD = 120;
const VIRTUAL_OVERSCAN = 12;
const DEFAULT_COL_WIDTH = 160;
const MIN_COL_WIDTH = 72;
const MAX_COL_WIDTH = 600;
const DEFAULT_LEAD_STATUSES = ['new', 'warm', 'hot', 'won', 'cold', 'lost', 'deprioritized'];
const DEFAULT_TASK_STATUSES = ['open', 'done', 'cancelled'];
const CURRENCY_CHOICES = ['EUR', 'USD', 'GBP', 'RON', 'CHF'];

function colWidthStyle(px: number): CSSProperties {
  return { width: `${px}px`, minWidth: `${px}px`, maxWidth: `${px}px` };
}

function spacerHeightStyle(px: number): CSSProperties {
  return { height: `${px}px` };
}

function ColumnTypeIcon({ column }: { column: RecordColumn }) {
  if (column.id === 'assignee' || column.id === 'assignee_user_id') {
    return <UserIcon size={14} />;
  }
  switch (column.type) {
    case 'phone':
      return <PhoneIcon />;
    case 'currency':
      return <DollarIcon />;
    case 'number':
      return <HashIcon />;
    case 'date':
      return <CalendarIcon />;
    case 'calculation':
      return <CalculatorIcon />;
    case 'status':
    case 'choice':
      return (
        <span
          aria-hidden="true"
          className="inline-block size-2 shrink-0 rounded-full border border-current"
        />
      );
    case 'boolean':
      return <CheckIcon size={14} />;
    default:
      return <TypeIcon />;
  }
}

function isQuoteColumn(col: Pick<RecordColumn, 'id'>): boolean {
  return col.id === 'value' || col.id === 'quote' || col.id === 'deal_value';
}

function isDateOverdue(col: RecordColumn, val: string, row: OverlayRow): boolean {
  if (col.id !== 'due' && col.type !== 'date') return false;
  const rowStatus = String(row.cells['status'] ?? '').toLowerCase();
  if (['done', 'completed', 'cancelled', 'won'].includes(rowStatus)) return false;
  return isLocalDateOverdue(val);
}

function parseBooleanDisplay(display: string, semantic?: RecordValue): boolean | null {
  if (typeof semantic === 'boolean') return semantic;
  const lowered = display.trim().toLowerCase();
  if (lowered === 'true' || lowered === 'yes') return true;
  if (lowered === 'false' || lowered === 'no') return false;
  return null;
}

function extractMoneyDraftParts(
  rawDisplay: string,
  semantic: RecordValue | undefined,
): { amountText: string; currency: string; role: 'offered' | 'expected' } {
  if (semantic && typeof semantic === 'object' && 'amount' in semantic && 'currency' in semantic) {
    const code = String((semantic as { currency: string }).currency).toUpperCase();
    const role = (semantic as { role?: string }).role === 'expected' ? 'expected' : 'offered';
    const major = quoteMajorUnits(Number((semantic as { amount: number }).amount), code);
    return { amountText: String(major), currency: code, role };
  }
  const parsed = parseMoneyInput(rawDisplay);
  if (parsed) {
    return {
      amountText: String(quoteMajorUnits(parsed.amount, parsed.currency)),
      currency: parsed.currency,
      role: parsed.role,
    };
  }
  return { amountText: '', currency: 'EUR', role: 'offered' };
}

function extractDateDraft(rawDisplay: string, semantic: RecordValue | undefined): string {
  if (semantic && typeof semantic === 'object') {
    if ('local_date' in semantic && typeof (semantic as { local_date: unknown }).local_date === 'string') {
      return (semantic as { local_date: string }).local_date.slice(0, 10);
    }
    if ('at' in semantic && typeof (semantic as { at: unknown }).at === 'string') {
      return (semantic as { at: string }).at.slice(0, 10);
    }
    if ('instant' in semantic && typeof (semantic as { instant: unknown }).instant === 'string') {
      return (semantic as { instant: string }).instant.slice(0, 10);
    }
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(rawDisplay)) return rawDisplay.slice(0, 10);
  return '';
}

function formatStatsLabel(stats: SelectionStats): string {
  if (stats.mixedCurrency) {
    return `Count ${stats.numericCount} (mixed currencies)`;
  }
  const digits = stats.currency ? currencyFractionDigits(stats.currency) : 0;
  const fmtNum = (val: number) =>
    val.toLocaleString('en-US', {
      minimumFractionDigits: digits,
      maximumFractionDigits: stats.currency ? digits : 2,
    });
  const prefix = stats.currency ? `${stats.currency} ` : '';
  return `Sum ${prefix}${fmtNum(stats.sum)} · Avg ${prefix}${fmtNum(stats.avg)} · Count ${stats.numericCount}`;
}

export function RecordsGrid(props: RecordsGridProps) {
  const { columns, rows, dirtyCells = {}, recentPeerCells = {} } = props;

  const scrollerRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const inlineInputRef = useRef<HTMLInputElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const cancellingEditRef = useRef(false);
  const selectAllOnEditRef = useRef(false);
  const mouseDownCoordRef = useRef<CellCoord | null>(null);
  const dragMovedRef = useRef(false);
  const renameOutsideRef = useRef(false);

  const [focusCell, setFocusCell] = useState<CellCoord | null>(() =>
    rows.length > 0 && columns.length > 0 ? { row: 0, col: 0 } : null,
  );
  const [anchorCell, setAnchorCell] = useState<CellCoord | null>(() =>
    rows.length > 0 && columns.length > 0 ? { row: 0, col: 0 } : null,
  );
  const [isDraggingSelection, setIsDraggingSelection] = useState(false);

  const [editingCell, setEditingCell] = useState<CellCoord | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [editError, setEditError] = useState<string | null>(null);
  const [popoverCell, setPopoverCell] = useState<CellCoord | null>(null);

  const [fxEditing, setFxEditing] = useState(false);
  const [fxDraft, setFxDraft] = useState('');
  const [fxError, setFxError] = useState<string | null>(null);

  const [fillTarget, setFillTarget] = useState<CellCoord | null>(null);
  const [isDraggingFill, setIsDraggingFill] = useState(false);
  const [rowMenuId, setRowMenuId] = useState<string | null>(null);

  const presenceByCell = useMemo(() => {
    const map = new Map<string, RecordsPresenceEntry[]>();
    for (const p of props.peerPresence ?? []) {
      if (!p.row_id || !p.column_id) continue;
      const key = `${p.row_id}:${p.column_id}`;
      const list = map.get(key);
      if (list) list.push(p);
      else map.set(key, [p]);
    }
    return map;
  }, [props.peerPresence]);

  const onFocusCellChangeRef = useRef(props.onFocusCellChange);
  onFocusCellChangeRef.current = props.onFocusCellChange;
  useEffect(() => {
    const cb = onFocusCellChangeRef.current;
    if (!cb) return;
    if (!focusCell) {
      cb(null);
      return;
    }
    const row = rows[focusCell.row];
    const col = columns[focusCell.col];
    if (!row || !col) {
      cb(null);
      return;
    }
    const isEditingNow = Boolean(
      (editingCell && editingCell.row === focusCell.row && editingCell.col === focusCell.col) ||
      (popoverCell && popoverCell.row === focusCell.row && popoverCell.col === focusCell.col),
    );
    cb({ rowId: row.id, columnId: col.id, editing: isEditingNow });
  }, [focusCell, editingCell, popoverCell, rows, columns]);

  const [selectedRowIds, setSelectedRowIds] = useState<Set<string>>(new Set());
  const [renamingColId, setRenamingColId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [resizingCol, setResizingCol] = useState<{ id: string; width: number } | null>(null);
  const [copyToast, setCopyToast] = useState<string | null>(null);

  const [viewportHeight, setViewportHeight] = useState(480);
  const [scrollTop, setScrollTop] = useState(0);

  const rowIdsKey = useMemo(() => rows.map((r) => r.id).join('|'), [rows]);
  const colIdsKey = useMemo(() => columns.map((c) => c.id).join('|'), [columns]);

  // Keep cell coordinates and row selection valid as rows/columns filter or update.
  useEffect(() => {
    const visible = new Set(rows.map((r) => r.id));
    const current = [...selectedRowIds];
    if (current.every((id) => visible.has(id))) return;
    const kept = current.filter((id) => visible.has(id));
    setSelectedRowIds(new Set(kept));
    props.onSelectionChange(kept);
  }, [rowIdsKey, rows, selectedRowIds, props.onSelectionChange]);

  useEffect(() => {
    if (rows.length === 0 || columns.length === 0) {
      setFocusCell(null);
      setAnchorCell(null);
      setEditingCell(null);
      setPopoverCell(null);
      return;
    }
    setFocusCell((prev) => {
      if (!prev) return { row: 0, col: 0 };
      return {
        row: Math.min(prev.row, rows.length - 1),
        col: Math.min(prev.col, columns.length - 1),
      };
    });
    setAnchorCell((prev) => {
      if (!prev) return { row: 0, col: 0 };
      return {
        row: Math.min(prev.row, rows.length - 1),
        col: Math.min(prev.col, columns.length - 1),
      };
    });
  }, [rows.length, columns.length, colIdsKey]);

  // Measure scroller height for virtualized windowing (>120 rows).
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const h = entries[0]?.contentRect.height;
      if (h && h > 0) setViewportHeight(h);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Resolve effective display string for any cell (never raw JSON, resolves member names).
  const getDisplayText = useCallback(
    (row: OverlayRow, col: RecordColumn): string => {
      const dirtyKey = `${row.id}:${col.id}`;
      const dirty = dirtyCells[dirtyKey];
      const rawBase = row.cells[col.id] ?? '';
      const isDirtyOverride = Boolean(dirty && dirty.currentValue !== rawBase);
      const raw = dirty ? dirty.currentValue : rawBase;
      const semantic = isDirtyOverride ? undefined : row.record_cells?.[col.id]?.value;
      if ((col.id === 'assignee' || col.id === 'assignee_user_id') && props.members) {
        const candidateId = !isDirtyOverride && typeof semantic === 'string' && semantic ? semantic : raw;
        if (candidateId && props.members[candidateId]) {
          return props.members[candidateId]!;
        }
        if (raw && props.members[raw]) {
          return props.members[raw]!;
        }
      }
      return formatCellDisplay(col, raw, semantic);
    },
    [dirtyCells, props.members],
  );

  // Raw editable string for fx bar and inline text input.
  const getEditableText = useCallback(
    (row: OverlayRow, col: RecordColumn): string => {
      const display = getDisplayText(row, col);
      return display;
    },
    [getDisplayText],
  );

  const getColumnWidth = useCallback(
    (col: RecordColumn): number => {
      if (resizingCol && resizingCol.id === col.id) return resizingCol.width;
      return props.columnWidths[col.id] ?? col.width ?? DEFAULT_COL_WIDTH;
    },
    [resizingCol, props.columnWidths],
  );

  const autoFitColumn = useCallback(
    (col: RecordColumn) => {
      const values = rows.map((r) => getDisplayText(r, col));
      const fitted = computeAutoFitWidth(col.name, values);
      props.onColumnWidth(col.id, fitted);
    },
    [rows, getDisplayText, props],
  );

  const startResizeDrag = useCallback(
    (col: RecordColumn, event: MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.stopPropagation();
      const startX = event.clientX;
      const startWidth = getColumnWidth(col);
      let latest = startWidth;
      setResizingCol({ id: col.id, width: startWidth });

      const onMove = (moveEvent: globalThis.MouseEvent) => {
        const delta = moveEvent.clientX - startX;
        latest = Math.max(MIN_COL_WIDTH, Math.min(MAX_COL_WIDTH, Math.round(startWidth + delta)));
        setResizingCol({ id: col.id, width: latest });
      };
      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        setResizingCol(null);
        props.onColumnWidth(col.id, latest);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    },
    [getColumnWidth, props],
  );

  // Selection rectangle & fill preview rectangle.
  const selectionRange = useMemo<CellRange | null>(
    () => (anchorCell && focusCell ? normalizeRange(anchorCell, focusCell) : null),
    [anchorCell, focusCell],
  );

  const fillPreviewRange = useMemo<CellRange | null>(() => {
    if (!isDraggingFill || !selectionRange || !fillTarget) return null;
    const rowDist =
      fillTarget.row > selectionRange.endRow
        ? fillTarget.row - selectionRange.endRow
        : fillTarget.row < selectionRange.startRow
          ? selectionRange.startRow - fillTarget.row
          : 0;
    const colDist =
      fillTarget.col > selectionRange.endCol
        ? fillTarget.col - selectionRange.endCol
        : fillTarget.col < selectionRange.startCol
          ? selectionRange.startCol - fillTarget.col
          : 0;
    if (rowDist === 0 && colDist === 0) return null;
    if (rowDist >= colDist) {
      return {
        startRow: Math.min(selectionRange.startRow, fillTarget.row),
        endRow: Math.max(selectionRange.endRow, fillTarget.row),
        startCol: selectionRange.startCol,
        endCol: selectionRange.endCol,
      };
    }
    return {
      startRow: selectionRange.startRow,
      endRow: selectionRange.endRow,
      startCol: Math.min(selectionRange.startCol, fillTarget.col),
      endCol: Math.max(selectionRange.endCol, fillTarget.col),
    };
  }, [isDraggingFill, selectionRange, fillTarget]);

  const commitFillPreview = useCallback(() => {
    if (!selectionRange || !fillPreviewRange) return;
    const srcRows = selectionRange.endRow - selectionRange.startRow + 1;
    const srcCols = selectionRange.endCol - selectionRange.startCol + 1;
    const sourceValues: string[][] = [];
    for (let r = selectionRange.startRow; r <= selectionRange.endRow; r++) {
      const line: string[] = [];
      for (let c = selectionRange.startCol; c <= selectionRange.endCol; c++) {
        const row = rows[r];
        const col = columns[c];
        line.push(row && col ? getDisplayText(row, col) : '');
      }
      sourceValues.push(line);
    }

    const edits: GridCellEdit[] = [];
    let skipped = 0;
    for (let r = fillPreviewRange.startRow; r <= fillPreviewRange.endRow; r++) {
      for (let c = fillPreviewRange.startCol; c <= fillPreviewRange.endCol; c++) {
        if (isCellInRange(r, c, selectionRange)) continue;
        const row = rows[r];
        const col = columns[c];
        if (!row || !col) continue;
        if (isReadOnlyColumn(col) || needsRowForm(col)) {
          skipped += 1;
          continue;
        }
        const srcRowIdx = (((r - selectionRange.startRow) % srcRows) + srcRows) % srcRows;
        const srcColIdx = (((c - selectionRange.startCol) % srcCols) + srcCols) % srcCols;
        const text = sourceValues[srcRowIdx]?.[srcColIdx] ?? '';
        edits.push({ rowId: row.id, columnId: col.id, text });
      }
    }
    if (edits.length > 0) props.onFillRange(edits);
    else if (skipped > 0) props.onSkippedReadonly(skipped);
  }, [selectionRange, fillPreviewRange, rows, columns, getDisplayText, props]);

  // Global mouseup terminates drag selection or fill handle drag cleanly.
  useEffect(() => {
    if (!isDraggingSelection && !isDraggingFill) return;
    const onMouseUp = () => {
      if (isDraggingFill) {
        commitFillPreview();
      }
      setIsDraggingSelection(false);
      setIsDraggingFill(false);
      setFillTarget(null);
    };
    window.addEventListener('mouseup', onMouseUp);
    return () => window.removeEventListener('mouseup', onMouseUp);
  }, [isDraggingSelection, isDraggingFill, commitFillPreview]);

  // Commit helper supporting structured values + text edits + validation.
  const commitCellDraft = useCallback(
    (
      row: OverlayRow,
      col: RecordColumn,
      draft: string,
      source: 'inline' | 'fx' = 'inline',
    ): boolean => {
      const reportError = (msg: string | null) => {
        if (source === 'fx') setFxError(msg);
        else setEditError(msg);
      };
      if (isReadOnlyColumn(col)) {
        props.onSkippedReadonly(1);
        return true;
      }
      const kind = getInlineEditorKind(col);
      if (kind === 'currency') {
        if (draft.trim() === '') {
          if (props.onCellValue && col.binding?.kind === 'custom_row_value') {
            props.onCellValue(row.id, col.id, null);
          } else {
            props.onCellsCleared([{ rowId: row.id, columnId: col.id, text: '' }]);
          }
          reportError(null);
          return true;
        }
        const currentParts = extractMoneyDraftParts(
          getDisplayText(row, col),
          row.record_cells?.[col.id]?.value,
        );
        const parsed = parseMoneyInput(draft, currentParts.currency, currentParts.role);
        if (!parsed) {
          reportError('Enter a valid amount like 1500 EUR or €3,500');
          return false;
        }
        if (props.onCellValue) {
          const val: RecordValue = isQuoteColumn(col)
            ? parsed
            : { amount: parsed.amount, currency: parsed.currency };
          props.onCellValue(row.id, col.id, val);
        } else {
          props.onCellsEdited([{ rowId: row.id, columnId: col.id, text: draft }]);
        }
        reportError(null);
        return true;
      }

      if (kind === 'assignee' && props.onCellValue) {
        const trimmed = draft.trim();
        if (!trimmed || trimmed.toLowerCase() === 'unassigned') {
          props.onCellValue(row.id, col.id, null);
          reportError(null);
          return true;
        }
        const memberEntries = Object.entries(props.members ?? {});
        if (memberEntries.length > 0) {
          const match = memberEntries.find(
            ([id, name]) => id === trimmed || name.toLowerCase() === trimmed.toLowerCase(),
          );
          if (!match) {
            reportError('Enter a workspace member name or "Unassigned"');
            return false;
          }
          props.onCellValue(row.id, col.id, match[0]);
          reportError(null);
          return true;
        }
      }

      if (kind === 'boolean' && props.onCellValue) {
        const trimmed = draft.trim().toLowerCase();
        if (trimmed === '') {
          props.onCellValue(row.id, col.id, null);
          reportError(null);
          return true;
        }
        const parsedBool = parseBooleanDisplay(trimmed);
        if (parsedBool === null) {
          reportError('Enter Yes/No or true/false');
          return false;
        }
        props.onCellValue(row.id, col.id, parsedBool);
        reportError(null);
        return true;
      }

      if (draft === '') {
        props.onCellsCleared([{ rowId: row.id, columnId: col.id, text: '' }]);
      } else {
        props.onCellsEdited([{ rowId: row.id, columnId: col.id, text: draft }]);
      }
      reportError(null);
      return true;
    },
    [props, getDisplayText],
  );

  // Sync fx bar display whenever focusCell changes.
  const activeRow = focusCell ? rows[focusCell.row] : undefined;
  const activeColumn = focusCell ? columns[focusCell.col] : undefined;
  const activeEditableText =
    activeRow && activeColumn ? getEditableText(activeRow, activeColumn) : '';
  const activeProvenance =
    activeRow && activeColumn
      ? (activeRow.provenance?.[activeColumn.id] ??
        activeColumn.calculation?.description ??
        activeColumn.calculation?.expression ??
        null)
      : null;

  useEffect(() => {
    setFxEditing(false);
    setFxError(null);
    setFxDraft(activeEditableText);
  }, [focusCell?.row, focusCell?.col, activeEditableText]);

  const commitFxBar = useCallback(() => {
    if (!activeRow || !activeColumn) {
      setFxEditing(false);
      setFxError(null);
      return;
    }
    if (!hasInlineEditor(activeColumn)) {
      setFxEditing(false);
      setFxError(null);
      return;
    }
    const ok = commitCellDraft(activeRow, activeColumn, fxDraft, 'fx');
    if (ok) {
      setFxEditing(false);
      setFxError(null);
    }
  }, [activeRow, activeColumn, fxDraft, commitCellDraft]);

  // Focus inline input when entering inline text edit mode.
  useEffect(() => {
    if (!editingCell) return;
    cancellingEditRef.current = false;
    const input = inlineInputRef.current;
    if (input) {
      input.focus();
      if (selectAllOnEditRef.current) input.select();
    }
  }, [editingCell]);

  // Focus column rename input when inline rename popover opens.
  useEffect(() => {
    if (!renamingColId) return;
    const id = window.setTimeout(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }, 0);
    return () => window.clearTimeout(id);
  }, [renamingColId]);

  const scrollCellIntoView = useCallback((coord: CellCoord) => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    if (rows.length > VIRTUAL_THRESHOLD) {
      const headerHeight = ROW_HEIGHT_PX;
      const cellTop = coord.row * ROW_HEIGHT_PX;
      const cellBottom = cellTop + ROW_HEIGHT_PX;
      const visibleTop = scroller.scrollTop;
      const visibleBottom = visibleTop + scroller.clientHeight - headerHeight;
      if (cellTop < visibleTop) scroller.scrollTop = cellTop;
      else if (cellBottom > visibleBottom) {
        scroller.scrollTop = cellBottom - (scroller.clientHeight - headerHeight);
      }
    }
    const targetEl = scroller.querySelector(
      `[data-cell="${coord.row}:${coord.col}"]`,
    ) as HTMLElement | null;
    targetEl?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [rows.length]);

  const moveFocus = useCallback(
    (next: CellCoord, extendSelection = false) => {
      if (rows.length === 0 || columns.length === 0) return;
      const clamped: CellCoord = {
        row: Math.max(0, Math.min(rows.length - 1, next.row)),
        col: Math.max(0, Math.min(columns.length - 1, next.col)),
      };
      setFocusCell(clamped);
      if (!extendSelection) setAnchorCell(clamped);
      scrollCellIntoView(clamped);
    },
    [rows.length, columns.length, scrollCellIntoView],
  );

  const openCellEditor = useCallback(
    (coord: CellCoord, seededText?: string) => {
      const row = rows[coord.row];
      const col = columns[coord.col];
      if (!row || !col) return;
      if (!hasInlineEditor(col)) {
        props.onSkippedReadonly(1);
        return;
      }
      const kind = getInlineEditorKind(col);
      setEditError(null);
      if (kind === 'boolean') {
        const parsed = parseBooleanDisplay(
          getDisplayText(row, col),
          dirtyCells[`${row.id}:${col.id}`] ? undefined : row.record_cells?.[col.id]?.value,
        );
        const nextVal = parsed !== true;
        if (props.onCellValue) props.onCellValue(row.id, col.id, nextVal);
        else props.onCellsEdited([{ rowId: row.id, columnId: col.id, text: String(nextVal) }]);
        return;
      }
      if (
        kind === 'status' ||
        kind === 'date' ||
        kind === 'assignee' ||
        kind === 'longtext' ||
        (kind === 'currency' && seededText === undefined)
      ) {
        setEditingCell(null);
        setEditDraft(seededText ?? getDisplayText(row, col));
        setPopoverCell(coord);
        return;
      }
      // In-cell text / number / direct-typed currency input
      selectAllOnEditRef.current = seededText === undefined;
      setPopoverCell(null);
      setEditingCell(coord);
      setEditDraft(seededText ?? getDisplayText(row, col));
    },
    [rows, columns, props, getDisplayText],
  );

  const commitInlineEdit = useCallback(
    (advance?: 'down' | 'right' | 'left', refocus = true) => {
      if (cancellingEditRef.current) {
        cancellingEditRef.current = false;
        return;
      }
      if (!editingCell) return;
      const row = rows[editingCell.row];
      const col = columns[editingCell.col];
      if (!row || !col) {
        setEditingCell(null);
        return;
      }
      const ok = commitCellDraft(row, col, editDraft, 'inline');
      if (!ok) return;
      const prev = editingCell;
      setEditingCell(null);
      if (advance === 'down') {
        moveFocus({ row: prev.row + 1, col: prev.col });
      } else if (advance === 'right') {
        moveFocus({ row: prev.row, col: prev.col + 1 });
      } else if (advance === 'left') {
        moveFocus({ row: prev.row, col: prev.col - 1 });
      }
      if (refocus) {
        tableRef.current?.focus();
      }
    },
    [editingCell, rows, columns, commitCellDraft, editDraft, moveFocus],
  );

  const copySelectionToClipboard = useCallback(
    async (clipboardData?: DataTransfer | null) => {
      const range = selectionRange ?? (focusCell ? normalizeRange(focusCell, focusCell) : null);
      if (!range) return;
      const matrix: string[][] = [];
      for (let r = range.startRow; r <= range.endRow; r++) {
        const line: string[] = [];
        for (let c = range.startCol; c <= range.endCol; c++) {
          const row = rows[r];
          const col = columns[c];
          line.push(row && col ? getDisplayText(row, col) : '');
        }
        matrix.push(line);
      }
      const tsv = formatRangeAsTsv(matrix);
      clipboardData?.setData('text/plain', tsv);
      try {
        await navigator.clipboard?.writeText?.(tsv);
        setCopyToast('Copied');
        window.setTimeout(() => setCopyToast(null), 1800);
      } catch {
        if (clipboardData) {
          setCopyToast('Copied');
          window.setTimeout(() => setCopyToast(null), 1800);
        }
      }
    },
    [selectionRange, focusCell, rows, columns, getDisplayText],
  );

  const handlePasteText = useCallback(
    (rawText: string) => {
      if (!focusCell) return;
      const col = columns[focusCell.col];
      if (!col) return;
      const matrix = parseTsvClipboard(rawText);
      if (matrix.length === 0) return;
      props.onPasteAt(focusCell.row, col.id, matrix);
    },
    [focusCell, columns, props],
  );

  const handleGridCopy = useCallback(
    (e: ClipboardEvent<HTMLTableElement>) => {
      if (editingCell || popoverCell) return;
      e.preventDefault();
      void copySelectionToClipboard(e.clipboardData);
    },
    [editingCell, popoverCell, copySelectionToClipboard],
  );

  const handleGridPaste = useCallback(
    (e: ClipboardEvent<HTMLTableElement>) => {
      if (editingCell || popoverCell) return;
      const text = e.clipboardData?.getData('text/plain') ?? '';
      if (!text) return;
      e.preventDefault();
      handlePasteText(text);
    },
    [editingCell, popoverCell, handlePasteText],
  );

  const clearSelectedRange = useCallback(() => {
    const range = selectionRange ?? (focusCell ? normalizeRange(focusCell, focusCell) : null);
    if (!range) return;
    const clears: GridCellEdit[] = [];
    let skipped = 0;
    for (let r = range.startRow; r <= range.endRow; r++) {
      for (let c = range.startCol; c <= range.endCol; c++) {
        const row = rows[r];
        const col = columns[c];
        if (!row || !col) continue;
        if (isReadOnlyColumn(col) || needsRowForm(col)) {
          if (col.id === 'due' && props.onCellValue) {
            props.onCellValue(row.id, col.id, null);
          } else if (col.type === 'currency' && col.binding?.kind === 'custom_row_value' && props.onCellValue) {
            props.onCellValue(row.id, col.id, null);
          } else {
            skipped += 1;
          }
          continue;
        }
        clears.push({ rowId: row.id, columnId: col.id, text: '' });
      }
    }
    if (clears.length > 0) props.onCellsCleared(clears);
    else if (skipped > 0) props.onSkippedReadonly(skipped);
  }, [selectionRange, focusCell, rows, columns, props]);

  const handleGridKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTableElement>) => {
      if (editingCell || popoverCell) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'BUTTON')) {
        if (
          target.closest('.otis-records__sheet-gutter') ||
          target.closest('.otis-records__sheet-th') ||
          target.closest('.otis-records__add-row') ||
          target.closest('.otis-records__fill-handle')
        ) {
          return;
        }
      }
      if (!focusCell) return;
      const mod = e.ctrlKey || e.metaKey;

      if (mod && e.key.toLowerCase() === 'c') {
        e.preventDefault();
        void copySelectionToClipboard(null);
        return;
      }
      if (mod && e.key.toLowerCase() === 'v') {
        if (!e.nativeEvent.isTrusted && navigator.clipboard?.readText) {
          e.preventDefault();
          void navigator.clipboard.readText().then((txt) => {
            if (txt) handlePasteText(txt);
          }).catch(() => {});
        }
        return;
      }

      switch (e.key) {
        case 'ArrowUp':
          e.preventDefault();
          moveFocus({ row: focusCell.row - 1, col: focusCell.col }, e.shiftKey);
          break;
        case 'ArrowDown':
          e.preventDefault();
          moveFocus({ row: focusCell.row + 1, col: focusCell.col }, e.shiftKey);
          break;
        case 'ArrowLeft':
          e.preventDefault();
          moveFocus({ row: focusCell.row, col: focusCell.col - 1 }, e.shiftKey);
          break;
        case 'ArrowRight':
          e.preventDefault();
          moveFocus({ row: focusCell.row, col: focusCell.col + 1 }, e.shiftKey);
          break;
        case 'Tab':
          if (e.shiftKey) {
            if (focusCell.col > 0) {
              e.preventDefault();
              moveFocus({ row: focusCell.row, col: focusCell.col - 1 });
            } else if (focusCell.row > 0) {
              e.preventDefault();
              moveFocus({ row: focusCell.row - 1, col: columns.length - 1 });
            }
          } else {
            if (focusCell.col < columns.length - 1) {
              e.preventDefault();
              moveFocus({ row: focusCell.row, col: focusCell.col + 1 });
            } else if (focusCell.row < rows.length - 1) {
              e.preventDefault();
              moveFocus({ row: focusCell.row + 1, col: 0 });
            }
          }
          break;
        case 'Home':
          e.preventDefault();
          moveFocus({ row: mod ? 0 : focusCell.row, col: 0 }, e.shiftKey);
          break;
        case 'End':
          e.preventDefault();
          moveFocus({ row: mod ? rows.length - 1 : focusCell.row, col: columns.length - 1 }, e.shiftKey);
          break;
        case 'Enter':
        case 'F2':
          e.preventDefault();
          openCellEditor(focusCell);
          break;
        case ' ': {
          const col = columns[focusCell.col];
          if (col && (getInlineEditorKind(col) === 'status' || getInlineEditorKind(col) === 'boolean')) {
            e.preventDefault();
            openCellEditor(focusCell);
          }
          break;
        }
        case 'Backspace':
        case 'Delete':
          e.preventDefault();
          clearSelectedRange();
          break;
        default:
          if (e.key.length === 1 && !mod && !e.altKey) {
            const col = columns[focusCell.col];
            if (col && hasInlineEditor(col)) {
              e.preventDefault();
              openCellEditor(focusCell, e.key);
            }
          }
          break;
      }
    },
    [
      editingCell,
      popoverCell,
      focusCell,
      columns,
      rows.length,
      copySelectionToClipboard,
      handlePasteText,
      moveFocus,
      openCellEditor,
      clearSelectedRange,
    ],
  );

  // Selection statistics for bottom footer.
  const selectionStats = useMemo(() => {
    const range = selectionRange ?? (focusCell ? normalizeRange(focusCell, focusCell) : null);
    if (!range) {
      return { selectedCells: 0, numericCount: 0, sum: 0, avg: 0, currency: null, mixedCurrency: false };
    }
    const items: Array<{ column: RecordColumn; display: string; semantic?: RecordValue }> = [];
    for (let r = range.startRow; r <= range.endRow; r++) {
      const row = rows[r];
      if (!row) continue;
      for (let c = range.startCol; c <= range.endCol; c++) {
        const col = columns[c];
        if (!col) continue;
        items.push({
          column: col,
          display: getDisplayText(row, col),
          semantic: row.record_cells?.[col.id]?.value,
        });
      }
    }
    return computeSelectionStats(items);
  }, [selectionRange, focusCell, rows, columns, getDisplayText]);

  // Row selection checkbox handlers.
  const toggleSelectAllRows = useCallback(() => {
    if (selectedRowIds.size === rows.length && rows.length > 0) {
      setSelectedRowIds(new Set());
      props.onSelectionChange([]);
      return;
    }
    const all = rows.map((r) => r.id);
    setSelectedRowIds(new Set(all));
    props.onSelectionChange(all);
  }, [selectedRowIds.size, rows, props]);

  const toggleSelectRow = useCallback(
    (rowId: string) => {
      const next = new Set(selectedRowIds);
      if (next.has(rowId)) next.delete(rowId);
      else next.add(rowId);
      setSelectedRowIds(next);
      props.onSelectionChange([...next]);
    },
    [selectedRowIds, props],
  );

  // Virtual windowing (>120 rows).
  const isVirtualized = rows.length > VIRTUAL_THRESHOLD;
  const visibleWindow = useMemo(() => {
    if (!isVirtualized) {
      return { startIdx: 0, endIdx: rows.length, topPad: 0, bottomPad: 0 };
    }
    const visibleCount = Math.ceil(viewportHeight / ROW_HEIGHT_PX);
    const startIdx = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT_PX) - VIRTUAL_OVERSCAN);
    const endIdx = Math.min(rows.length, startIdx + visibleCount + VIRTUAL_OVERSCAN * 2);
    return {
      startIdx,
      endIdx,
      topPad: startIdx * ROW_HEIGHT_PX,
      bottomPad: Math.max(0, (rows.length - endIdx) * ROW_HEIGHT_PX),
    };
  }, [isVirtualized, rows.length, viewportHeight, scrollTop]);

  const renderedRows = useMemo(
    () => rows.slice(visibleWindow.startIdx, visibleWindow.endIdx),
    [rows, visibleWindow.startIdx, visibleWindow.endIdx],
  );

  const focusedDomId = focusCell ? `otis-grid-cell-${focusCell.row}-${focusCell.col}` : undefined;

  return (
    <div className="otis-records__sheet-shell flex flex-1 min-h-0 flex-col relative bg-background text-foreground" data-testid="records-grid">
      {/* Excel-style Active-Cell Formula / Preview Bar */}
      <div className="otis-records__fx-bar" data-testid="records-fx-bar">
        <div className="otis-records__fx-ref text-xs text-muted-foreground tabular-nums" aria-live="polite">
          {activeColumn && activeRow ? `${activeColumn.name} · Row ${focusCell!.row + 1}` : 'No cell'}
        </div>
        <span className="otis-records__fx-badge text-xs text-subtle" aria-hidden="true">fx</span>
        <input
          type="text"
          className="otis-records__fx-input text-sm text-foreground"
          aria-label={
            activeColumn && activeRow
              ? `Formula bar for ${activeColumn.name} row ${focusCell!.row + 1}`
              : 'Formula bar'
          }
          value={
            fxEditing
              ? fxDraft
              : activeColumn?.type === 'calculation' && activeColumn.calculation?.expression
                ? `= ${activeColumn.calculation.expression}${activeEditableText ? `  (${activeEditableText})` : ''}`
                : activeEditableText
          }
          readOnly={!activeColumn || !activeRow || !hasInlineEditor(activeColumn)}
          placeholder={
            activeColumn && activeRow
              ? hasInlineEditor(activeColumn)
                ? `Edit ${activeColumn.name.toLowerCase()}…`
                : 'Read-only cell'
              : 'Select a cell'
          }
          onFocus={() => {
            if (activeColumn && activeRow && hasInlineEditor(activeColumn)) {
              setFxEditing(true);
              setFxDraft(activeEditableText);
            }
          }}
          onChange={(e) => {
            setFxEditing(true);
            setFxError(null);
            setFxDraft(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commitFxBar();
              tableRef.current?.focus();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              setFxEditing(false);
              setFxError(null);
              setFxDraft(activeEditableText);
              tableRef.current?.focus();
            }
          }}
          onBlur={() => {
            if (fxEditing) commitFxBar();
          }}
        />
        {fxError && (
          <span role="alert" className="text-xs text-destructive shrink-0">
            {fxError}
          </span>
        )}
        {activeProvenance && !fxError && (
          <span className="otis-records__fx-meta text-xs text-subtle truncate max-w-60 hidden sm:inline">
            {activeProvenance}
          </span>
        )}
      </div>

      {/* Main Scrollable Grid Region */}
      <div
        ref={scrollerRef}
        className="otis-records__grid-scroller flex-1 min-h-0 overflow-auto relative"
        onScroll={(e) => {
          if (isVirtualized) {
            setScrollTop(e.currentTarget.scrollTop);
          }
        }}
      >
        <table
          ref={tableRef}
          role="grid"
          aria-label="Records spreadsheet"
          aria-rowcount={rows.length}
          aria-colcount={columns.length}
          aria-activedescendant={focusedDomId}
          tabIndex={0}
          className="otis-records__sheet-table"
          onKeyDown={handleGridKeyDown}
          onCopy={handleGridCopy}
          onPaste={handleGridPaste}
        >
          <thead>
            <tr className="otis-records__sheet-head-row">
              <th
                scope="col"
                className="otis-records__sheet-th otis-records__sheet-gutter"
                aria-label="Row selection and index"
              >
                <div className="flex items-center justify-center gap-1">
                  <input
                    type="checkbox"
                    aria-label="Select all rows"
                    checked={rows.length > 0 && selectedRowIds.size === rows.length}
                    onChange={toggleSelectAllRows}
                    className="rounded-sm border-border"
                  />
                  <span className="text-xs text-subtle tabular-nums">#</span>
                </div>
              </th>
              {columns.map((col, colIdx) => {
                const width = getColumnWidth(col);
                const widthProp = colWidthStyle(width);
                const sortDir = props.sort?.column === col.id ? props.sort.dir : undefined;
                const isRenaming = renamingColId === col.id;
                return (
                  <th
                    key={col.id}
                    scope="col"
                    style={widthProp}
                    data-sorted={sortDir}
                    className={`otis-records__sheet-th group ${colIdx === 0 ? 'otis-records__cell--sticky-col' : ''}`}
                    aria-sort={
                      sortDir === 'asc'
                        ? 'ascending'
                        : sortDir === 'desc'
                          ? 'descending'
                          : 'none'
                    }
                  >
                    <Popover
                      open={isRenaming}
                      onOpenChange={(open) => {
                        if (!open) setRenamingColId(null);
                      }}
                    >
                      <PopoverAnchor asChild>
                        <div className="flex items-center justify-between gap-1 min-w-0 h-full">
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <button
                                type="button"
                                className="otis-records__sheet-th-btn flex flex-1 min-w-0 items-center gap-1 text-left"
                                aria-label={`Options for ${col.name}`}
                              >
                                <span className="text-subtle shrink-0">
                                  <ColumnTypeIcon column={col} />
                                </span>
                                <span className="truncate text-xs font-medium text-foreground">
                                  {col.name}
                                </span>
                                {sortDir && (
                                  <span className="text-xs text-foreground shrink-0" aria-hidden="true">
                                    {sortDir === 'asc' ? '↑' : '↓'}
                                  </span>
                                )}
                                <span className="ml-auto text-subtle opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 shrink-0">
                                  <MoreVerticalIcon />
                                </span>
                              </button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="start" side="bottom">
                              <DropdownMenuItem onSelect={() => props.onSortColumn(col.id, 'asc')}>
                                <span>Sort A→Z</span>
                              </DropdownMenuItem>
                              <DropdownMenuItem onSelect={() => props.onSortColumn(col.id, 'desc')}>
                                <span>Sort Z→A</span>
                              </DropdownMenuItem>
                              <DropdownMenuItem onSelect={() => autoFitColumn(col)}>
                                <span>Auto-fit width</span>
                              </DropdownMenuItem>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem onSelect={() => props.onHideColumn(col.id)}>
                                <span>Hide column</span>
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                onSelect={() => {
                                  renameOutsideRef.current = false;
                                  setRenameDraft(col.name);
                                  setRenamingColId(col.id);
                                }}
                              >
                                <span>Rename column</span>
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                variant="destructive"
                                onSelect={() => props.onRemoveColumn(col.id)}
                              >
                                <span>Delete column</span>
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>

                          <button
                            type="button"
                            aria-label={`Resize ${col.name}`}
                            title="Drag to resize, double-click to auto-fit"
                            className="otis-records__col-resizer"
                            onMouseDown={(e) => startResizeDrag(col, e)}
                            onDoubleClick={(e) => {
                              e.stopPropagation();
                              autoFitColumn(col);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'ArrowLeft') {
                                e.preventDefault();
                                props.onColumnWidth(
                                  col.id,
                                  Math.max(MIN_COL_WIDTH, width - 16),
                                );
                              } else if (e.key === 'ArrowRight') {
                                e.preventDefault();
                                props.onColumnWidth(
                                  col.id,
                                  Math.min(MAX_COL_WIDTH, width + 16),
                                );
                              }
                            }}
                          />
                        </div>
                      </PopoverAnchor>
                      <PopoverContent
                        align="start"
                        side="bottom"
                        className="otis-records__cell-popover w-64 p-2"
                        onPointerDownOutside={() => {
                          renameOutsideRef.current = true;
                        }}
                        onFocusOutside={() => {
                          renameOutsideRef.current = true;
                        }}
                        onCloseAutoFocus={(e) => {
                          if (renameOutsideRef.current) e.preventDefault();
                        }}
                      >
                        <form
                          className="flex items-center gap-2"
                          onSubmit={(e) => {
                            e.preventDefault();
                            const trimmed = renameDraft.trim();
                            if (trimmed) props.onRenameColumn(col.id, trimmed);
                            setRenamingColId(null);
                          }}
                        >
                          <Input
                            ref={renameInputRef}
                            value={renameDraft}
                            onChange={(e) => setRenameDraft(e.target.value)}
                            aria-label={`Rename ${col.name}`}
                            className="h-8 text-sm"
                          />
                          <Button type="submit" size="sm" className="h-8 px-2 text-xs">
                            Save
                          </Button>
                        </form>
                      </PopoverContent>
                    </Popover>
                  </th>
                );
              })}
            </tr>
          </thead>

          <tbody>
            {isVirtualized && visibleWindow.topPad > 0 && (
              <tr aria-hidden="true">
                <td colSpan={columns.length + 1} style={spacerHeightStyle(visibleWindow.topPad)} />
              </tr>
            )}

            {rows.length === 0 ? (
              <tr>
                <td colSpan={columns.length + 1} className="p-8 text-center text-xs text-muted-foreground">
                  <div className="flex flex-col items-center justify-center gap-2">
                    <span className="text-sm font-medium text-foreground">No records in this view</span>
                    <span className="text-subtle">Add a row below or ask Otis to log new entries.</span>
                  </div>
                </td>
              </tr>
            ) : (
              renderedRows.map((entry, offset) => {
                const rowIdx = visibleWindow.startIdx + offset;
                const isRowSelected = selectedRowIds.has(entry.id);
                const primaryName = columns[0] ? getDisplayText(entry, columns[0]) : '';
                return (
                  <tr
                    key={entry.id}
                    className="otis-records__sheet-tr group"
                    data-selected={isRowSelected}
                    aria-rowindex={rowIdx + 1}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setRowMenuId(entry.id);
                    }}
                  >
                    {/* Sticky Row Gutter: index, selection checkbox, row context menu, and hover Open detail button */}
                    <td className="otis-records__sheet-gutter">
                      <div className="relative flex items-center justify-between gap-1 px-1 h-full">
                        <input
                          type="checkbox"
                          aria-label={`Select row ${rowIdx + 1}`}
                          checked={isRowSelected}
                          onChange={() => toggleSelectRow(entry.id)}
                          className="rounded-sm border-border shrink-0"
                        />
                        <DropdownMenu
                          open={rowMenuId === entry.id}
                          onOpenChange={(open) => setRowMenuId(open ? entry.id : null)}
                        >
                          <DropdownMenuTrigger asChild>
                            <button
                              type="button"
                              aria-label={`Row actions for ${primaryName || `row ${rowIdx + 1}`}`}
                              className="otis-records__row-num text-xs text-subtle tabular-nums group-hover:opacity-0 group-focus-within:opacity-0 cursor-pointer"
                            >
                              {rowIdx + 1}
                            </button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="start" side="right" className="w-48">
                            <DropdownMenuItem onSelect={() => props.onOpenRow(entry.id)}>
                              {entry.source === 'entity' ? 'Open client file' : 'Open row details'}
                            </DropdownMenuItem>
                            {entry.source === 'entity' && props.onAskOtisRow && (
                              <DropdownMenuItem
                                onSelect={() =>
                                  props.onAskOtisRow?.(
                                    entry.id,
                                    `Prepare me for a call with ${primaryName || entry.id}: last contact, quotes, open promises, waiting on, preferences, and disputes. Client reference: ${entry.id}`,
                                  )
                                }
                              >
                                Prep call brief
                              </DropdownMenuItem>
                            )}
                            {props.onAskOtisRow && (
                              <DropdownMenuItem onSelect={() => props.onAskOtisRow?.(entry.id)}>
                                Ask Otis about this row
                              </DropdownMenuItem>
                            )}
                            <DropdownMenuItem
                              onSelect={() => {
                                const tsv = columns.map((c) => getDisplayText(entry, c)).join('\t');
                                void navigator.clipboard?.writeText(tsv).then(() => {
                                  setCopyToast('Row copied');
                                  window.setTimeout(() => setCopyToast(null), 1800);
                                });
                              }}
                            >
                              Copy row
                            </DropdownMenuItem>
                            {props.onDuplicateRow && (
                              <DropdownMenuItem onSelect={() => props.onDuplicateRow?.(entry.id)}>
                                Duplicate row
                              </DropdownMenuItem>
                            )}
                            {props.onDeleteRow && (
                              <>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem
                                  onSelect={() => props.onDeleteRow?.(entry.id)}
                                  className="text-destructive focus:text-destructive"
                                >
                                  Delete row
                                </DropdownMenuItem>
                              </>
                            )}
                          </DropdownMenuContent>
                        </DropdownMenu>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            props.onOpenRow(entry.id);
                          }}
                          aria-label={`Open detail for ${primaryName || `row ${rowIdx + 1}`}`}
                          title="Open detail"
                          className="otis-records__sheet-open-btn absolute right-1 inline-flex items-center justify-center rounded-sm bg-card px-1 text-xs text-muted-foreground opacity-0 group-hover:opacity-100 focus:opacity-100 hover:bg-accent hover:text-foreground"
                        >
                          Open
                        </button>
                      </div>
                    </td>

                    {columns.map((col, colIdx) => {
                      const widthProp = colWidthStyle(getColumnWidth(col));
                      const isFocused = focusCell?.row === rowIdx && focusCell?.col === colIdx;
                      const inRange = isCellInRange(rowIdx, colIdx, selectionRange);
                      const inFillPreview =
                        isCellInRange(rowIdx, colIdx, fillPreviewRange) && !inRange;
                      const isEditing = editingCell?.row === rowIdx && editingCell?.col === colIdx;
                      const isPopoverOpen =
                        popoverCell?.row === rowIdx && popoverCell?.col === colIdx;
                      const isBottomRightOfSelection =
                        !editingCell &&
                        !popoverCell &&
                        selectionRange !== null &&
                        selectionRange.endRow === rowIdx &&
                        selectionRange.endCol === colIdx;

                      const cellKey = `${entry.id}:${col.id}`;
                      const dirty = Boolean(dirtyCells[cellKey]);
                      const peerMarker = recentPeerCells[cellKey];
                      const hasPeerUpdate = Boolean(peerMarker);
                      const cellPeers = presenceByCell.get(cellKey);
                      const activePeer = cellPeers?.[0];
                      const readonly = isReadOnlyColumn(col);
                      const editorKind = getInlineEditorKind(col);
                      const display = getDisplayText(entry, col);
                      const overdue = isDateOverdue(col, display, entry);
                      const isNumeric =
                        col.type === 'number' ||
                        col.type === 'currency' ||
                        col.id === 'value' ||
                        col.id === 'quote' ||
                        col.calculation?.targetType === 'currency';

                      const cellContent = (
                        <div className="flex items-center gap-1 min-w-0 w-full h-full">
                          {isEditing ? (
                            <div className="relative flex-1 min-w-0 h-full flex items-center">
                              <input
                                ref={inlineInputRef}
                                type={
                                  col.type === 'number'
                                    ? 'number'
                                    : col.id === 'phone'
                                      ? 'tel'
                                      : 'text'
                                }
                                value={editDraft}
                                onChange={(e) => {
                                  setEditDraft(e.target.value);
                                  if (editError) setEditError(null);
                                }}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    commitInlineEdit('down');
                                  } else if (e.key === 'Tab') {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    commitInlineEdit(e.shiftKey ? 'left' : 'right');
                                  } else if (e.key === 'Escape') {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    cancellingEditRef.current = true;
                                    setEditError(null);
                                    setEditingCell(null);
                                    tableRef.current?.focus();
                                  }
                                }}
                                onBlur={() => commitInlineEdit(undefined, false)}
                                aria-label={`Edit ${col.name} for row ${rowIdx + 1}`}
                                aria-invalid={Boolean(editError)}
                                className="otis-records__cell-inline-input text-sm text-foreground"
                              />
                              {editError && (
                                <span
                                  role="alert"
                                  className="absolute left-0 top-full z-40 mt-1 rounded-md border border-border bg-popover px-2 py-1 text-xs text-destructive shadow-popover whitespace-nowrap"
                                >
                                  {editError}
                                </span>
                              )}
                            </div>
                          ) : (
                            <div className="flex items-center gap-1 min-w-0 w-full truncate text-sm">
                              {col.type === 'status' && display ? (
                                <StatusPill status={display} />
                              ) : col.type === 'choice' && display ? (
                                <span className="inline-flex h-[22px] items-center rounded-full border border-border px-2 text-xs text-foreground">
                                  {display}
                                </span>
                              ) : col.type === 'boolean' ? (
                                <span className="text-xs text-foreground">
                                  {(() => {
                                    const boolVal = parseBooleanDisplay(
                                      display,
                                      dirty ? undefined : entry.record_cells?.[col.id]?.value,
                                    );
                                    return boolVal === true ? 'Yes' : boolVal === false ? 'No' : '—';
                                  })()}
                                </span>
                              ) : overdue ? (
                                <span className="text-destructive font-medium inline-flex items-center gap-1 truncate tabular-nums">
                                  <span className="truncate">{display}</span>
                                  <span className="text-xs text-destructive shrink-0">Overdue</span>
                                </span>
                              ) : display ? (
                                <span
                                  className={`truncate ${isNumeric ? 'tabular-nums ml-auto' : ''} ${col.type === 'date' ? 'tabular-nums' : ''} ${readonly ? 'text-muted-foreground' : 'text-foreground'}`}
                                >
                                  {display}
                                </span>
                              ) : (
                                <span className={`text-subtle ${isNumeric ? 'ml-auto' : ''}`}>—</span>
                              )}
                              {hasPeerUpdate && (
                                <span
                                  className="size-1.5 shrink-0 rounded-full bg-success"
                                  title={
                                    typeof peerMarker === 'object' && peerMarker.actorName
                                      ? `Updated by ${peerMarker.actorName}`
                                      : 'Updated by teammate'
                                  }
                                  aria-label="Updated by teammate"
                                />
                              )}
                              {activePeer && (
                                <span
                                  className="ml-auto inline-flex h-5 shrink-0 items-center rounded-full border border-highlight bg-muted px-1 text-xs text-foreground"
                                  title={`${activePeer.display_name} is ${activePeer.editing ? 'editing' : 'viewing'} this cell`}
                                  aria-label={`${activePeer.display_name} is ${activePeer.editing ? 'editing' : 'viewing'}`}
                                >
                                  {activePeer.display_name.slice(0, 2)}
                                </span>
                              )}
                            </div>
                          )}

                          {isBottomRightOfSelection && !readonly && !needsRowForm(col) && (
                            <button
                              type="button"
                              aria-label="Drag to fill cells"
                              data-testid="grid-fill-handle"
                              className="otis-records__fill-handle"
                              onMouseDown={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                setIsDraggingFill(true);
                                setFillTarget({ row: rowIdx, col: colIdx });
                              }}
                            />
                          )}
                        </div>
                      );

                      return (
                        <td
                          key={col.id}
                          id={isFocused ? focusedDomId : undefined}
                          role="gridcell"
                          aria-colindex={colIdx + 1}
                          aria-selected={inRange}
                          aria-readonly={readonly}
                          style={widthProp}
                          data-cell={`${rowIdx}:${colIdx}`}
                          data-focused={isFocused}
                          data-in-range={inRange && !isFocused}
                          data-fill-preview={inFillPreview || undefined}
                          data-peer={hasPeerUpdate || undefined}
                          className={`otis-records__cell ${colIdx === 0 ? 'otis-records__cell--sticky-col' : ''} ${isNumeric ? 'otis-records__cell--numeric' : ''} ${readonly ? 'otis-records__cell--readonly' : ''} ${dirty ? 'otis-records__cell--dirty' : ''} ${hasPeerUpdate ? 'otis-records__cell--peer' : ''}`}
                          onMouseDown={(e) => {
                            if (isEditing || isPopoverOpen) return;
                            if (e.button !== 0) return;
                            if (e.shiftKey && anchorCell) {
                              mouseDownCoordRef.current = null;
                              setFocusCell({ row: rowIdx, col: colIdx });
                              return;
                            }
                            if (editingCell) {
                              commitInlineEdit(undefined, false);
                            }
                            mouseDownCoordRef.current = { row: rowIdx, col: colIdx };
                            dragMovedRef.current = false;
                            setAnchorCell({ row: rowIdx, col: colIdx });
                            setFocusCell({ row: rowIdx, col: colIdx });
                            setIsDraggingSelection(true);
                            tableRef.current?.focus();
                          }}
                          onClick={(e) => {
                            if (isEditing || isPopoverOpen) return;
                            if (e.shiftKey && anchorCell) {
                              setFocusCell({ row: rowIdx, col: colIdx });
                              return;
                            }
                            const down = mouseDownCoordRef.current;
                            const moved = dragMovedRef.current;
                            mouseDownCoordRef.current = null;
                            dragMovedRef.current = false;
                            if (!down) {
                              // Synthetic click (e.g. keyboard/test activation without mousedown)
                              setAnchorCell({ row: rowIdx, col: colIdx });
                              setFocusCell({ row: rowIdx, col: colIdx });
                              if (editorKind === 'status') {
                                openCellEditor({ row: rowIdx, col: colIdx });
                              } else {
                                tableRef.current?.focus();
                              }
                              return;
                            }
                            if (
                              !moved &&
                              down.row === rowIdx &&
                              down.col === colIdx &&
                              editorKind === 'status'
                            ) {
                              openCellEditor({ row: rowIdx, col: colIdx });
                            }
                          }}
                          onMouseEnter={() => {
                            if (isDraggingFill) {
                              setFillTarget({ row: rowIdx, col: colIdx });
                            } else if (isDraggingSelection) {
                              if (
                                mouseDownCoordRef.current &&
                                (mouseDownCoordRef.current.row !== rowIdx ||
                                  mouseDownCoordRef.current.col !== colIdx)
                              ) {
                                dragMovedRef.current = true;
                              }
                              setFocusCell({ row: rowIdx, col: colIdx });
                            }
                          }}
                          onDoubleClick={(e) => {
                            e.stopPropagation();
                            openCellEditor({ row: rowIdx, col: colIdx });
                          }}
                        >
                          {isPopoverOpen ? (
                            <InlineCellEditorPopover
                              row={entry}
                              column={col}
                              displayValue={display}
                              seededText={editDraft}
                              members={props.members}
                              onCommitText={(nextText) => {
                                const ok = commitCellDraft(entry, col, nextText, 'inline');
                                if (ok) {
                                  setPopoverCell(null);
                                  tableRef.current?.focus();
                                }
                                return ok;
                              }}
                              onCommitValue={(val) => {
                                if (props.onCellValue) {
                                  props.onCellValue(entry.id, col.id, val);
                                } else {
                                  props.onCellsEdited([
                                    {
                                      rowId: entry.id,
                                      columnId: col.id,
                                      text: val === null ? '' : String(val),
                                    },
                                  ]);
                                }
                                setPopoverCell(null);
                                tableRef.current?.focus();
                              }}
                              onClose={(reason) => {
                                setPopoverCell(null);
                                setEditError(null);
                                if (reason !== 'outside') {
                                  tableRef.current?.focus();
                                }
                              }}
                            >
                              {cellContent}
                            </InlineCellEditorPopover>
                          ) : (
                            cellContent
                          )}
                        </td>
                      );
                    })}
                  </tr>
                );
              })
            )}

            {isVirtualized && visibleWindow.bottomPad > 0 && (
              <tr aria-hidden="true">
                <td colSpan={columns.length + 1} style={spacerHeightStyle(visibleWindow.bottomPad)} />
              </tr>
            )}

            {/* Single trailing Add row right after actual rows */}
            <tr className="otis-records__add-row">
              <td className="otis-records__sheet-gutter" />
              <td colSpan={Math.max(1, columns.length)} className="px-2 py-1">
                <button
                  type="button"
                  onClick={props.onAppendRow}
                  className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <PlusIcon />
                  <span>Add row</span>
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      {/* Bottom Status Footer */}
      <div className="otis-records__sheet-footer" data-testid="records-sheet-footer">
        <div className="flex items-center gap-3 text-xs text-muted-foreground tabular-nums">
          <span>
            {typeof props.totalRows === 'number'
              ? `${rows.length} of ${props.totalRows} rows`
              : `${rows.length} ${rows.length === 1 ? 'row' : 'rows'}`}
          </span>
          {selectedRowIds.size > 0 ? (
            <span>
              {selectedRowIds.size} {selectedRowIds.size === 1 ? 'row' : 'rows'} selected
            </span>
          ) : selectionStats.selectedCells > 0 ? (
            <span>
              {selectionStats.selectedCells}{' '}
              {selectionStats.selectedCells === 1 ? 'cell' : 'cells'} selected
            </span>
          ) : null}
          {props.hasMore && props.onLoadMore && (
            <Button
              variant="ghost"
              size="xs"
              type="button"
              onClick={props.onLoadMore}
              disabled={props.loadingMore}
              className="h-6 px-2 text-xs"
            >
              {props.loadingMore ? 'Loading…' : 'Load more'}
            </Button>
          )}
        </div>

        <div className="flex items-center gap-3 text-xs tabular-nums">
          {copyToast && <span className="text-success">{copyToast}</span>}
          {selectionStats.numericCount > 0 && (
            <span className="text-foreground" data-testid="records-selection-stats">
              {formatStatsLabel(selectionStats)}
            </span>
          )}
          <span className="text-subtle hidden lg:inline">
            Enter edit · Tab move · Ctrl+C/V copy/paste · Del clear
          </span>
        </div>
      </div>
    </div>
  );
}

interface InlineCellEditorPopoverProps {
  row: OverlayRow;
  column: RecordColumn;
  displayValue: string;
  seededText: string;
  members?: Record<string, string>;
  onCommitText: (text: string) => boolean;
  onCommitValue: (value: RecordValue) => void;
  onClose: (reason?: 'escape' | 'outside' | 'cancel') => void;
  children: React.ReactNode;
}

function InlineCellEditorPopover({
  row,
  column,
  displayValue,
  seededText,
  members,
  onCommitText,
  onCommitValue,
  onClose,
  children,
}: InlineCellEditorPopoverProps) {
  const kind = getInlineEditorKind(column);
  const semantic = row.record_cells?.[column.id]?.value;

  const statusOptions = useMemo(() => {
    if (column.options && column.options.length > 0) return column.options;
    if (row.source === 'task') return DEFAULT_TASK_STATUSES;
    return DEFAULT_LEAD_STATUSES;
  }, [column.options, row.source]);

  const initialMoney = useMemo(
    () => extractMoneyDraftParts(displayValue, semantic),
    [displayValue, semantic],
  );
  const [amountText, setAmountText] = useState(initialMoney.amountText);
  const [currency, setCurrency] = useState(initialMoney.currency);
  const [role, setRole] = useState<'offered' | 'expected'>(initialMoney.role);
  const [moneyError, setMoneyError] = useState<string | null>(null);

  const [longText, setLongText] = useState(seededText || displayValue);
  const [dateVal, setDateVal] = useState(() => extractDateDraft(displayValue, semantic));
  const [assigneeInput, setAssigneeInput] = useState(displayValue);
  const normalizedCurrency = currency.trim().toUpperCase();
  const effectiveCurrency = /^[A-Z]{3}$/.test(normalizedCurrency) ? normalizedCurrency : 'EUR';
  const currencyOptions = useMemo(() => {
    const list = CURRENCY_CHOICES.includes(effectiveCurrency)
      ? CURRENCY_CHOICES
      : [effectiveCurrency, ...CURRENCY_CHOICES];
    return list.map((code) => ({ value: code, label: code }));
  }, [effectiveCurrency]);

  const memberEntries = useMemo(() => Object.entries(members ?? {}), [members]);
  const contentRef = useRef<HTMLDivElement>(null);
  const closeReasonRef = useRef<'escape' | 'outside' | 'cancel'>('outside');

  useEffect(() => {
    const id = window.setTimeout(() => {
      const container = contentRef.current;
      if (!container) return;
      const target = (container.querySelector('textarea, input') ??
        container.querySelector('[role="option"][aria-selected="true"]') ??
        container.querySelector('[role="option"]')) as HTMLElement | null;
      target?.focus();
    }, 0);
    return () => window.clearTimeout(id);
  }, [kind]);

  const handleListboxKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeReasonRef.current = 'escape';
      onClose('escape');
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const options = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]'));
    if (options.length === 0) return;
    const currentIndex = options.indexOf(document.activeElement as HTMLButtonElement);
    const delta = e.key === 'ArrowDown' ? 1 : -1;
    const nextIndex = currentIndex < 0 ? 0 : (currentIndex + delta + options.length) % options.length;
    options[nextIndex]?.focus();
  };

  return (
    <Popover
      open
      onOpenChange={(isOpen) => {
        if (!isOpen) onClose(closeReasonRef.current);
      }}
    >
      <PopoverAnchor asChild>{children}</PopoverAnchor>
      <PopoverContent
        align="start"
        side="bottom"
        sideOffset={4}
        className="otis-records__cell-popover p-2 w-72"
        onPointerDownOutside={() => {
          closeReasonRef.current = 'outside';
        }}
        onFocusOutside={() => {
          closeReasonRef.current = 'outside';
        }}
        onEscapeKeyDown={() => {
          closeReasonRef.current = 'escape';
        }}
        onCloseAutoFocus={(event) => {
          if (closeReasonRef.current === 'outside') {
            event.preventDefault();
          }
        }}
      >
        <div ref={contentRef}>
        {kind === 'status' && (
          <div
            className="flex flex-col gap-1"
            role="listbox"
            tabIndex={-1}
            aria-label={`Choose ${column.name}`}
            onKeyDown={handleListboxKeyDown}
          >
            {statusOptions.map((opt) => {
              const active = opt.toLowerCase() === displayValue.trim().toLowerCase();
              return (
                <button
                  key={opt}
                  type="button"
                  role="option"
                  aria-selected={active}
                  onClick={() => onCommitText(opt)}
                  className={`flex h-8 items-center justify-between gap-2 rounded-md px-2 text-sm hover:bg-accent ${active ? 'bg-accent' : ''}`}
                >
                  {column.type === 'status' ? (
                    <StatusPill status={opt} />
                  ) : (
                    <span className="text-foreground">{opt}</span>
                  )}
                  {active && (
                    <span className="text-foreground">
                      <CheckIcon size={14} />
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        {kind === 'currency' && (
          <form
            className="flex flex-col gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (amountText.trim() === '') {
                onCommitText('');
                return;
              }
              const parsed = parseMoneyInput(amountText, currency, role);
              if (!parsed) {
                setMoneyError('Enter a valid non-negative amount');
                return;
              }
              const payload: RecordValue = isQuoteColumn(column)
                ? parsed
                : { amount: parsed.amount, currency: parsed.currency };
              onCommitValue(payload);
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">{column.name}</span>
              <span className="text-xs text-subtle">Amount + currency</span>
            </div>
            <div className="flex items-center gap-2">
              <Input
                type="text"
                inputMode="decimal"
                value={amountText}
                onChange={(e) => {
                  setAmountText(e.target.value);
                  if (moneyError) setMoneyError(null);
                }}
                placeholder="1500.00"
                aria-label="Amount"
                className="h-8 text-sm tabular-nums flex-1"
              />
              <div className="w-24 shrink-0">
                <ChoiceSelect
                  label="Currency"
                  value={effectiveCurrency}
                  options={currencyOptions}
                  onChange={(next) => setCurrency(next)}
                  className="h-8"
                />
              </div>
            </div>
            {isQuoteColumn(column) && (
              <ChoiceSelect
                label="Quote role"
                value={role}
                options={[
                  { value: 'offered', label: 'Offered by us' },
                  { value: 'expected', label: 'Expected budget' },
                ]}
                onChange={(next) => setRole(next === 'expected' ? 'expected' : 'offered')}
                className="h-8"
              />
            )}
            {moneyError && (
              <p role="alert" className="text-xs text-destructive">
                {moneyError}
              </p>
            )}
            <div className="flex items-center justify-end gap-2 pt-1">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => {
                  closeReasonRef.current = 'cancel';
                  onClose('cancel');
                }}
              >
                Cancel
              </Button>
              <Button type="submit" variant="default" size="xs">
                Apply
              </Button>
            </div>
          </form>
        )}

        {kind === 'longtext' && (
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-muted-foreground">{column.name}</span>
              <span className="text-xs text-subtle">Shift+Enter newline</span>
            </div>
            <Textarea
              value={longText}
              onChange={(e) => setLongText(e.target.value)}
              aria-label={`Edit ${column.name}`}
              className="min-h-24 text-sm"
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  onCommitText(longText);
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  closeReasonRef.current = 'escape';
                  onClose('escape');
                }
              }}
            />
            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => {
                  closeReasonRef.current = 'cancel';
                  onClose('cancel');
                }}
              >
                Cancel
              </Button>
              <Button
                type="button"
                variant="default"
                size="xs"
                onClick={() => onCommitText(longText)}
              >
                Save
              </Button>
            </div>
          </div>
        )}

        {kind === 'date' && (
          <form
            className="flex flex-col gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (!/^\d{4}-\d{2}-\d{2}$/.test(dateVal)) {
                onCommitValue(null);
                return;
              }
              const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
              const isTaskDue = column.id === 'due' || column.binding?.kind === 'task_property';
              onCommitValue(
                isTaskDue
                  ? { kind: 'date', local_date: dateVal, timezone }
                  : { local_date: dateVal },
              );
            }}
          >
            <span className="text-xs font-medium text-muted-foreground">{column.name}</span>
            <Input
              type="date"
              value={dateVal}
              onChange={(e) => setDateVal(e.target.value)}
              aria-label={`Select ${column.name}`}
              className="h-8 text-sm tabular-nums"
            />
            <div className="flex items-center justify-between gap-2 pt-1">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => onCommitValue(null)}
              >
                Clear
              </Button>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => {
                    closeReasonRef.current = 'cancel';
                    onClose('cancel');
                  }}
                >
                  Cancel
                </Button>
                <Button type="submit" variant="default" size="xs">
                  Apply
                </Button>
              </div>
            </div>
          </form>
        )}

        {kind === 'assignee' && (
          <div className="flex flex-col gap-1">
            <span className="px-2 py-1 text-xs font-medium text-muted-foreground">
              Assign {column.name.toLowerCase()}
            </span>
            {memberEntries.length > 0 ? (
              <div
                className="flex flex-col gap-1"
                role="listbox"
                tabIndex={-1}
                aria-label="Workspace members"
                onKeyDown={handleListboxKeyDown}
              >
                <button
                  type="button"
                  role="option"
                  aria-selected={!displayValue}
                  onClick={() => onCommitValue(null)}
                  className="flex h-8 items-center justify-between rounded-md px-2 text-sm text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <span>Unassigned</span>
                </button>
                {memberEntries.map(([memberId, memberName]) => {
                  const active =
                    semantic === memberId ||
                    displayValue.toLowerCase() === memberName.toLowerCase();
                  return (
                    <button
                      key={memberId}
                      type="button"
                      role="option"
                      aria-selected={active}
                      onClick={() => onCommitValue(memberId)}
                      className={`flex h-8 items-center justify-between gap-2 rounded-md px-2 text-sm hover:bg-accent ${active ? 'bg-accent' : ''}`}
                    >
                      <span className="truncate">{memberName}</span>
                      {active && <CheckIcon size={14} />}
                    </button>
                  );
                })}
              </div>
            ) : (
              <form
                className="flex items-center gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  onCommitText(assigneeInput);
                }}
              >
                <Input
                  value={assigneeInput}
                  onChange={(e) => setAssigneeInput(e.target.value)}
                  aria-label="Assignee"
                  className="h-8 text-sm"
                />
                <Button type="submit" size="xs">
                  Save
                </Button>
              </form>
            )}
          </div>
        )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
