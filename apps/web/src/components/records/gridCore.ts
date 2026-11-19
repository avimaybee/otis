import {
  currencyFractionDigits,
  parseQuoteAmount,
  quoteMajorUnits,
  type RecordColumn,
  type RecordEdit,
  type RecordRef,
  type RecordValue,
} from '@otis/contracts';

/**
 * Glide-free grid coordination logic (R16 Slice D). Pure spreadsheet helpers
 * shared across the React DOM sheet, row editor, fallback table, and screen.
 */

export interface GridCellEdit {
  rowId: string;
  columnId: string;
  text: string;
}

export type InlineEditorKind =
  | 'text'
  | 'number'
  | 'boolean'
  | 'status'
  | 'currency'
  | 'date'
  | 'longtext'
  | 'assignee'
  | 'readonly';

export interface CellCoord {
  row: number;
  col: number;
}

export interface CellRange {
  startRow: number;
  endRow: number;
  startCol: number;
  endCol: number;
}

export interface SelectionStats {
  selectedCells: number;
  numericCount: number;
  sum: number;
  avg: number;
  currency: string | null;
  mixedCurrency: boolean;
}

/** Columns whose values need the typed row form; paste/fill must not coerce plain text into them. */
export function needsRowForm(column: Pick<RecordColumn, 'id' | 'type'>): boolean {
  if (column.type === 'calculation') return true;
  if (column.type === 'currency') return true;
  if (column.id === 'value' || column.id === 'quote') return true;
  if (column.id === 'due') return true;
  if (column.id === 'next_action' || column.id === 'kind' || column.id === 'entity') return true;
  return false;
}

export function isReadOnlyColumn(
  column: Pick<RecordColumn, 'id' | 'type' | 'capabilities'>,
): boolean {
  if (column.type === 'calculation') return true;
  if (column.capabilities?.editable === false) return true;
  if (column.id === 'next_action' || column.id === 'kind' || column.id === 'entity') return true;
  return false;
}

export function getInlineEditorKind(
  column: Pick<RecordColumn, 'id' | 'type' | 'capabilities'>,
): InlineEditorKind {
  if (isReadOnlyColumn(column)) return 'readonly';
  if (column.type === 'status' || column.type === 'choice') return 'status';
  if (column.type === 'currency' || column.id === 'value' || column.id === 'quote') return 'currency';
  if (column.type === 'date' || column.id === 'due') return 'date';
  if (column.id === 'assignee' || column.id === 'assignee_user_id') return 'assignee';
  if (
    column.id === 'notes' ||
    column.id === 'access' ||
    column.id === 'content' ||
    column.id === 'summary'
  ) {
    return 'longtext';
  }
  if (column.type === 'number') return 'number';
  if (column.type === 'boolean') return 'boolean';
  return 'text';
}

export function hasInlineEditor(
  column: Pick<RecordColumn, 'id' | 'type' | 'capabilities'>,
): boolean {
  return getInlineEditorKind(column) !== 'readonly';
}

const CURRENCY_SYMBOL_MAP: Record<string, string> = {
  '€': 'EUR',
  '$': 'USD',
  '£': 'GBP',
  '¥': 'JPY',
};

const KNOWN_CURRENCIES = new Set([
  'USD', 'EUR', 'GBP', 'RON', 'CHF', 'JPY', 'CAD', 'AUD', 'HUF', 'PLN', 'CZK', 'SEK', 'NOK', 'DKK',
  'BGN', 'RSD', 'TRY', 'INR', 'BRL', 'MXN', 'CNY', 'HKD', 'SGD', 'NZD', 'ZAR', 'AED', 'SAR',
  'BIF', 'CLP', 'DJF', 'GNF', 'KMF', 'KRW', 'MGA', 'PYG', 'RWF', 'UGX', 'UYI', 'VND', 'VUV',
  'XAF', 'XOF', 'XPF', 'BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND', 'CLF', 'UYW',
]);

function normalizeDecimalToken(rawNum: string): string | null {
  const token = rawNum.trim();
  if (!token || !/\d/.test(token)) return null;
  if (token.startsWith('-') || /[^0-9.,]/.test(token)) return null;

  const hasDot = token.includes('.');
  const hasComma = token.includes(',');
  if (hasDot && hasComma) {
    const lastDot = token.lastIndexOf('.');
    const lastComma = token.lastIndexOf(',');
    if (lastDot > lastComma) {
      const cleaned = token.replace(/,/g, '');
      return /^\d+(\.\d+)?$/.test(cleaned) ? cleaned : null;
    }
    const cleaned = token.replace(/\./g, '').replace(',', '.');
    return /^\d+(\.\d+)?$/.test(cleaned) ? cleaned : null;
  }
  if (hasComma) {
    if (/^\d{1,3}(,\d{3})+$/.test(token)) {
      return token.replace(/,/g, '');
    }
    if (/^\d+,\d{1,4}$/.test(token)) {
      return token.replace(',', '.');
    }
    return null;
  }
  if (hasDot) {
    if (/^\d{1,3}(\.\d{3}){2,}$/.test(token)) {
      return token.replace(/\./g, '');
    }
    return /^\d+(\.\d+)?$/.test(token) ? token : null;
  }
  return /^\d+$/.test(token) ? token : null;
}

/**
 * Parse inline money input like "1500 EUR", "€3,500", "EUR 1,500.00", "3500"
 * into minor-unit currency payload, rejecting non-numeric text like "abc".
 */
export function parseMoneyInput(
  raw: string,
  fallbackCurrency = 'USD',
  fallbackRole: 'offered' | 'expected' = 'offered',
): { amount: number; currency: string; role: 'offered' | 'expected' } | null {
  let text = raw.trim();
  if (!text) return null;

  let role: 'offered' | 'expected' = fallbackRole;
  const roleMatch = /\(\s*(offered|expected)\s*\)\s*$/i.exec(text);
  if (roleMatch) {
    role = roleMatch[1]!.toLowerCase() === 'expected' ? 'expected' : 'offered';
    text = text.slice(0, roleMatch.index).trim();
  }

  let currency: string | null = null;
  for (const [symbol, code] of Object.entries(CURRENCY_SYMBOL_MAP)) {
    if (text.includes(symbol)) {
      if (currency && currency !== code) return null;
      currency = code;
      text = text.split(symbol).join(' ').trim();
    }
  }

  const leadingCode = /^([A-Za-z]{3})(?=[\s0-9])/.exec(text);
  if (leadingCode) {
    const code = leadingCode[1]!.toUpperCase();
    if (!KNOWN_CURRENCIES.has(code)) return null;
    if (currency && currency !== code) return null;
    currency = code;
    text = text.slice(leadingCode[0].length).trim();
  }

  const trailingCode = /(?<=[\s0-9])([A-Za-z]{3})$/.exec(text);
  if (trailingCode) {
    const code = trailingCode[1]!.toUpperCase();
    if (!KNOWN_CURRENCIES.has(code)) return null;
    if (currency && currency !== code) return null;
    currency = code;
    text = text.slice(0, trailingCode.index).trim();
  }

  // Any remaining letters mean invalid text like "abc" or "1500 widgets".
  if (/[A-Za-z]/.test(text)) return null;

  const numClean = text.replace(/\s+/g, '');
  const normalized = normalizeDecimalToken(numClean);
  if (!normalized) return null;

  const resolvedCurrency = (currency ?? fallbackCurrency).trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(resolvedCurrency)) return null;

  const exact = parseQuoteAmount(normalized, resolvedCurrency);
  if (exact !== null) {
    return { amount: exact, currency: resolvedCurrency, role };
  }

  const major = Number(normalized);
  if (!Number.isFinite(major) || major < 0) return null;
  const minor = Math.round(major * 10 ** currencyFractionDigits(resolvedCurrency));
  if (!Number.isSafeInteger(minor) || minor < 0) return null;
  return { amount: minor, currency: resolvedCurrency, role };
}

export function formatMoneyDisplay(
  amountMinor: number,
  currency: string,
  role?: string,
): string {
  const code = currency.trim().toUpperCase();
  const digits = currencyFractionDigits(code);
  const major = quoteMajorUnits(amountMinor, code);
  const formatted = major.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  return role === 'expected' ? `${code} ${formatted} (expected)` : `${code} ${formatted}`;
}

function tryParseStructuredJson(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function formatStructuredRecordValue(val: Record<string, unknown>): string | null {
  if (typeof val['amount'] === 'number' && typeof val['currency'] === 'string') {
    const role = typeof val['role'] === 'string' ? val['role'] : undefined;
    return formatMoneyDisplay(val['amount'], val['currency'], role);
  }
  if (typeof val['local_date'] === 'string') {
    return val['local_date'];
  }
  if (typeof val['instant'] === 'string') {
    return val['instant'].slice(0, 16).replace('T', ' ');
  }
  if (val['kind'] === 'date' && typeof val['local_date'] === 'string') {
    return val['local_date'];
  }
  if (val['kind'] === 'instant' && typeof val['at'] === 'string') {
    return val['at'].slice(0, 16).replace('T', ' ');
  }
  return null;
}

/**
 * Format any cell for DOM display so raw JSON never leaks into grid cells.
 */
export function formatCellDisplay(
  column: Pick<RecordColumn, 'id' | 'type'>,
  rawDisplay: string,
  semanticValue?: RecordValue,
): string {
  if (semanticValue && typeof semanticValue === 'object' && !Array.isArray(semanticValue)) {
    const formatted = formatStructuredRecordValue(semanticValue as Record<string, unknown>);
    if (formatted !== null) {
      return formatted;
    }
  }
  const parsedJson = tryParseStructuredJson(rawDisplay);
  if (parsedJson) {
    const formatted = formatStructuredRecordValue(parsedJson);
    if (formatted !== null) return formatted;
  }
  if ((column.type === 'currency' || column.id === 'value' || column.id === 'quote') && rawDisplay) {
    const parsed = parseMoneyInput(rawDisplay);
    if (parsed) {
      return formatMoneyDisplay(parsed.amount, parsed.currency, parsed.role);
    }
  }
  return rawDisplay;
}

export function normalizeRange(a: CellCoord, b: CellCoord): CellRange {
  return {
    startRow: Math.min(a.row, b.row),
    endRow: Math.max(a.row, b.row),
    startCol: Math.min(a.col, b.col),
    endCol: Math.max(a.col, b.col),
  };
}

export function isCellInRange(row: number, col: number, range: CellRange | null): boolean {
  if (!range) return false;
  return (
    row >= range.startRow &&
    row <= range.endRow &&
    col >= range.startCol &&
    col <= range.endCol
  );
}

export function formatRangeAsTsv(matrix: string[][]): string {
  const escape = (text: string) => {
    const clean = text.replace(/\r/g, '');
    return /[\t\n"]/.test(clean) ? `"${clean.replace(/"/g, '""')}"` : clean;
  };
  return matrix.map((line) => line.map(escape).join('\t')).join('\n');
}

export function parseTsvClipboard(raw: string): string[][] {
  const text = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!text) return [];
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell === '') {
      inQuotes = true;
      continue;
    }
    if (ch === '\t') {
      row.push(cell);
      cell = '';
      continue;
    }
    if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      continue;
    }
    cell += ch;
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  // Strip single trailing empty line added by Excel/Sheets copy
  if (rows.length > 1 && rows[rows.length - 1]!.length === 1 && rows[rows.length - 1]![0] === '') {
    rows.pop();
  }
  return rows;
}

export function computeSelectionStats(
  cells: Array<{
    column: Pick<RecordColumn, 'id' | 'type' | 'calculation'>;
    display: string;
    semantic?: RecordValue;
  }>,
): SelectionStats {
  let numericCount = 0;
  let sum = 0;
  let currency: string | null = null;
  let mixedCurrency = false;

  for (const cell of cells) {
    const { column, display, semantic } = cell;
    const isMoneyCol =
      column.type === 'currency' ||
      column.id === 'value' ||
      column.id === 'quote' ||
      column.calculation?.targetType === 'currency';
    const isNumericCol =
      column.type === 'number' ||
      column.type === 'calculation' ||
      isMoneyCol;

    if (semantic && typeof semantic === 'object' && 'amount' in semantic && 'currency' in semantic) {
      const code = String((semantic as { currency: string }).currency).toUpperCase();
      const major = quoteMajorUnits((semantic as { amount: number }).amount, code);
      if (Number.isFinite(major)) {
        numericCount += 1;
        sum += major;
        if (currency === null) currency = code;
        else if (currency !== code) mixedCurrency = true;
        continue;
      }
    }

    if (isMoneyCol && display.trim()) {
      const parsed = parseMoneyInput(display);
      if (parsed) {
        const major = quoteMajorUnits(parsed.amount, parsed.currency);
        numericCount += 1;
        sum += major;
        if (currency === null) currency = parsed.currency;
        else if (currency !== parsed.currency) mixedCurrency = true;
        continue;
      }
    }

    if (isNumericCol && display.trim()) {
      if (typeof semantic === 'number' && Number.isFinite(semantic)) {
        numericCount += 1;
        sum += semantic;
        continue;
      }
      const cleaned = display.trim().replace(/,/g, '');
      if (/^-?\d+(\.\d+)?$/.test(cleaned)) {
        const num = Number(cleaned);
        if (Number.isFinite(num)) {
          numericCount += 1;
          sum += num;
        }
      }
    }
  }

  return {
    selectedCells: cells.length,
    numericCount,
    sum,
    avg: numericCount > 0 ? sum / numericCount : 0,
    currency: mixedCurrency ? null : currency,
    mixedCurrency,
  };
}

export function computeAutoFitWidth(
  columnName: string,
  values: string[],
  minWidth = 96,
  maxWidth = 420,
): number {
  let maxChars = columnName.length + 5;
  const sampleLimit = Math.min(values.length, 200);
  for (let i = 0; i < sampleLimit; i++) {
    const len = values[i]?.length ?? 0;
    if (len > maxChars) maxChars = len;
  }
  const estimated = Math.round(maxChars * 7.5 + 36);
  return Math.max(minWidth, Math.min(maxWidth, estimated));
}

export interface PastePlan {
  ops: RecordEdit[];
  reviewRows: Array<{ rowId: string; values: string[] }>;
  skippedStructured: number;
}

/**
 * Split a Save manifest into bounded chunks while preserving operation
 * order. A row.create absorbs only the same-row cell edits that follow it
 * before any intervening definition operation, so a cell can never leap
 * over the field.create/list.create that types it (the backend executes in
 * order and would otherwise accept the value through the untyped fallback
 * first). The name/title cell of a new entity row always travels with its
 * creation, since creation rejects nameless rows and names need no
 * definition. Cells after a definition stay in place and reach the server
 * in later chunks, where earlier chunks' ID mappings resolve their rows.
 */
export const SAVE_CHUNK_OPS = 30;
export function buildSaveChunks(ops: RecordEdit[]): RecordEdit[][] {
  const isDefinition = (op: RecordEdit): boolean =>
    op.op === 'field.create' || op.op === 'field.update' || op.op === 'field.archive' ||
    op.op === 'list.create' || op.op === 'calculation.define';
  const isNameCell = (op: RecordEdit): boolean =>
    (op.op === 'cell.set' || op.op === 'cell.clear') &&
    (op.column_id === 'name' || op.column_id === 'title' || op.column_id === 'leads:name');
  type Unit = { ops: RecordEdit[] };
  const units: Unit[] = [];
  const openRowUnits = new Map<string, { unit: Unit; listId: string | null; blockedColumns: Set<string>; closed: boolean }>();
  for (const op of ops) {
    if (op.op === 'row.create') {
      const unit: Unit = { ops: [op] };
      units.push(unit);
      openRowUnits.set(`${op.row_ref.kind}:${op.row_ref.id}`, { unit, listId: op.list_id ?? null, blockedColumns: new Set<string>(), closed: false });
      continue;
    }
    if (op.op === 'cell.set' || op.op === 'cell.clear') {
      const key = `${op.row_ref.kind}:${op.row_ref.id}`;
      const open = openRowUnits.get(key);
      if (open && !open.closed && !open.blockedColumns.has(op.column_id)) {
        open.unit.ops.push(op);
        continue;
      }
    }
    if (isDefinition(op)) {
      // Later cells for open rows stay behind this definition, except the
      // creation-required name cell which depends on no definition. Move
      // already-grouped non-name cells for the blocked column back out; a
      // list creation closes its rows entirely.
      for (const open of openRowUnits.values()) {
        if (open.closed) continue;
        if (op.op === 'list.create') {
          if (op.list_id === open.listId) open.closed = true;
          continue;
        }
        const fieldId = (op as { field_id?: string }).field_id;
        if (typeof fieldId !== 'string') continue;
        const blocked: RecordEdit[] = [];
        const kept: RecordEdit[] = [];
        for (const grouped of open.unit.ops) {
          if (grouped.op !== 'row.create' && !isNameCell(grouped) &&
            (grouped.op === 'cell.set' || grouped.op === 'cell.clear') &&
            grouped.column_id === fieldId) {
            blocked.push(grouped);
          } else {
            kept.push(grouped);
          }
        }
        if (blocked.length > 0) {
          open.unit.ops = kept;
          open.blockedColumns.add(fieldId);
          for (const b of blocked) units.push({ ops: [b] });
        } else {
          // No grouped cell uses this field yet, but later ones must not
          // leap over its definition either.
          open.blockedColumns.add(fieldId);
        }
      }
    }
    units.push({ ops: [op] });
  }
  const chunks: RecordEdit[][] = [];
  let current: RecordEdit[] = [];
  const flush = () => {
    if (current.length > 0) {
      chunks.push(current);
      current = [];
    }
  };
  for (const unit of units) {
    if (unit.ops.length >= SAVE_CHUNK_OPS) {
      flush();
      for (let i = 0; i < unit.ops.length; i += SAVE_CHUNK_OPS) {
        chunks.push(unit.ops.slice(i, i + SAVE_CHUNK_OPS));
      }
      continue;
    }
    if (current.length + unit.ops.length > SAVE_CHUNK_OPS) flush();
    current.push(...unit.ops);
  }
  flush();
  return chunks;
}

/**
 * Carry an applied chunk's authoritative outputs into not-yet-submitted
 * chunks: rewrite temporary row IDs to their saved IDs and rebase cell
 * preconditions onto returned versions. Only preconditions that match the
 * chunk's own base are rebased; newer during-flight edits (different op
 * identities, absent here) are never touched because chunks are frozen.
 */
export function remapPendingChunks(
  chunks: RecordEdit[][],
  fromIndex: number,
  idMappings?: Record<string, string>,
  affectedValues?: Array<{ row_ref: { kind: string; id: string }; column_id: string; version: string }>,
): void {
  if (!idMappings && !affectedValues) return;
  const versions = new Map(
    (affectedValues ?? []).map((v) => [`${v.row_ref.kind}:${v.row_ref.id}:${v.column_id}`, v.version]),
  );
  const remapId = (id: string): string => idMappings?.[id] ?? id;
  for (let i = fromIndex; i < chunks.length; i++) {
    for (const op of chunks[i]!) {
      if (op.op === 'cell.set' || op.op === 'cell.clear') {
        op.row_ref = { ...op.row_ref, id: remapId(op.row_ref.id) };
        if ('base_token' in op) {
          const version = versions.get(`${op.row_ref.kind}:${op.row_ref.id}:${op.column_id}`);
          if (version !== undefined) {
            (op as { base_token?: string }).base_token = version;
          }
        }
      } else if (op.op === 'row.remove' || op.op === 'row.restore') {
        op.row_ref = { ...op.row_ref, id: remapId(op.row_ref.id) };
      } else if (op.op === 'item.edit' || op.op === 'item.remove') {
        op.source_ref = { ...op.source_ref, id: remapId(op.source_ref.id) };
      }
      // row.create keeps its temporary identity: the server maps it on
      // commit and reports the mapping for the references above.
    }
  }
}

/**
 * Pure paste planner: maps a pasted rectangle onto stable row/column ids.
 * Cells beyond the last visible column are retained for review, never
 * clipped; structured cells stay out with a count; rows beyond the loaded
 * page become draft creates sharing one temp id per line. Base
 * preconditions ride along so pasted edits still conflict honestly.
 */
export function planPaste(
  visibleColumns: Array<Pick<RecordColumn, 'id' | 'type'>>,
  existingRowIds: string[],
  startRowIndex: number,
  startColumnId: string,
  values: string[][],
  scope: {
    makeRowId: () => string;
    listKind: RecordRef['kind'];
    listId: string;
    refOf: (rowId: string, isNew: boolean) => RecordRef;
    baseOf: (rowId: string, columnId: string) => string | undefined;
  },
): PastePlan {
  const startColIndex = visibleColumns.findIndex((c) => c.id === startColumnId);
  const ops: RecordEdit[] = [];
  const reviewRows: Array<{ rowId: string; values: string[] }> = [];
  let skippedStructured = 0;
  if (startColIndex < 0) return { ops, reviewRows, skippedStructured };
  values.forEach((line, rowOffset) => {
    // A fully blank line pastes nothing: no junk draft rows, no counts.
    if (line.every((text) => text.trim() === '')) return;
    const rowIndex = startRowIndex + rowOffset;
    const existingId = rowIndex < existingRowIds.length ? existingRowIds[rowIndex] : undefined;
    const isNewRow = existingId === undefined;
    const rowId = existingId ?? scope.makeRowId();
    const overflow: string[] = [];
    const lineCells: Array<{ columnId: string; text: string }> = [];
    line.forEach((text, colOffset) => {
      const targetCol = visibleColumns[startColIndex + colOffset];
      if (!targetCol) {
        overflow.push(text);
        return;
      }
      if (needsRowForm(targetCol)) {
        skippedStructured += 1;
        return;
      }
      lineCells.push({ columnId: targetCol.id, text });
    });
    if (isNewRow && (lineCells.length > 0 || overflow.some((text) => text.trim() !== ''))) {
      const nameCell = lineCells.find((c) => c.columnId === 'name' || c.columnId === 'title');
      ops.push({
        op: 'row.create',
        op_id: `op_row_${rowId}_${crypto.randomUUID().slice(0, 6)}`,
        row_ref: { kind: scope.listKind, id: rowId },
        list_id: scope.listId,
        initial_values: nameCell && nameCell.text.trim() ? { [nameCell.columnId]: nameCell.text } : {},
      });
    }
    const createdHere = ops.some((op) => op.op === 'row.create' && op.row_ref.id === rowId);
    if (!isNewRow || createdHere) {
      for (const cell of lineCells) {
        ops.push({
          op: 'cell.set',
          op_id: `op_cell_${crypto.randomUUID().slice(0, 8)}`,
          row_ref: scope.refOf(rowId, isNewRow),
          column_id: cell.columnId,
          value: cell.text,
          base_token: isNewRow ? undefined : scope.baseOf(rowId, cell.columnId),
        });
      }
      if (overflow.some((text) => text.trim() !== '')) {
        reviewRows.push({ rowId, values: overflow });
      }
    }
  });
  return { ops, reviewRows, skippedStructured };
}
