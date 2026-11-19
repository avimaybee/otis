import { useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import type { RecordEdit } from '@otis/contracts';
import { api } from '../../api/client.js';
import { buildSaveChunks, parseMoneyInput, remapPendingChunks } from './gridCore.js';
import type { RecordColumn, RecordRef, RecordRow, RecordValue } from './types.js';
import { Overlay } from '../Overlay.js';
import { Button } from '../ui/button.js';
import { ChoiceSelect } from '../ui/select.js';
import { AlertCircleIcon, CheckIcon, CloseIcon, UploadIcon } from '../icons.js';

export const MAX_IMPORT_ROWS = 500;

export interface ParsedTable {
  headers: string[];
  rows: string[][];
  truncated: boolean;
}

const HEADER_SYNONYMS: Record<string, string[]> = {
  name: ['name', 'lead', 'lead name', 'client', 'client name', 'full name', 'contact', 'title'],
  phone: ['phone', 'tel', 'telephone', 'mobile', 'cell', 'whatsapp', 'phone number'],
  email: ['email', 'e-mail', 'mail', 'email address'],
  company: ['company', 'business', 'organization', 'org', 'account', 'firm'],
  status: ['status', 'stage', 'state', 'pipeline'],
  value: ['value', 'deal value', 'quote', 'budget', 'amount', 'price', 'revenue'],
  notes: ['notes', 'note', 'comments', 'comment', 'summary', 'description', 'details'],
  due: ['due', 'due date', 'deadline', 'follow up', 'follow-up'],
  assignee: ['assignee', 'owner', 'assigned', 'assigned to', 'rep'],
};

function detectDelimiter(sample: string): string {
  const firstLine = sample.split(/\r?\n/, 1)[0] ?? '';
  let inQuotes = false;
  const counts: Record<string, number> = { ',': 0, '\t': 0, ';': 0 };
  for (let i = 0; i < firstLine.length; i++) {
    const ch = firstLine[i]!;
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes && ch in counts) {
      counts[ch] = (counts[ch] ?? 0) + 1;
    }
  }
  if ((counts['\t'] ?? 0) > (counts[','] ?? 0) && (counts['\t'] ?? 0) >= (counts[';'] ?? 0)) return '\t';
  if ((counts[';'] ?? 0) > (counts[','] ?? 0)) return ';';
  return ',';
}

/** RFC-4180 compliant delimited parser supporting CSV, TSV, and semicolon exports. */
export function parseDelimitedText(rawInput: string, maxRows = MAX_IMPORT_ROWS): ParsedTable {
  const input = rawInput.replace(/^\uFEFF/, '');
  if (!input.trim()) return { headers: [], rows: [], truncated: false };

  const delimiter = detectDelimiter(input);
  const parsed: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    const next = input[i + 1];
    if (inQuotes) {
      if (ch === '"') {
        if (next === '"') {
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

    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && next === '\n') i += 1;
      row.push(cell.trim());
      cell = '';
      if (row.some((v) => v !== '')) parsed.push(row);
      row = [];
    } else {
      cell += ch;
    }
  }

  row.push(cell.trim());
  if (row.some((v) => v !== '')) parsed.push(row);

  if (parsed.length === 0) return { headers: [], rows: [], truncated: false };
  const headers = parsed[0]!.map((h, idx) => h || `Column ${idx + 1}`);
  const dataRows = parsed.slice(1).map((r) => headers.map((_, idx) => r[idx] ?? ''));
  const truncated = dataRows.length > maxRows;
  return {
    headers,
    rows: truncated ? dataRows.slice(0, maxRows) : dataRows,
    truncated,
  };
}

/** Auto-maps CSV headers to existing list columns where confident; otherwise suggests creating or skipping. */
export function autoMapImportColumns(headers: string[], columns: RecordColumn[]): Record<number, string> {
  const mapping: Record<number, string> = {};
  const used = new Set<string>();
  const editableCols = columns.filter((c) => c.type !== 'calculation' && c.capabilities?.editable !== false);

  headers.forEach((rawHeader, idx) => {
    const norm = rawHeader.trim().toLowerCase();
    if (!norm) {
      mapping[idx] = '__skip__';
      return;
    }
    const direct = editableCols.find(
      (c) => !used.has(c.id) && (c.id.toLowerCase() === norm || c.name.trim().toLowerCase() === norm),
    );
    if (direct) {
      mapping[idx] = direct.id;
      used.add(direct.id);
      return;
    }
    for (const col of editableCols) {
      if (used.has(col.id)) continue;
      const synonyms = HEADER_SYNONYMS[col.id.toLowerCase()];
      if (synonyms && synonyms.includes(norm)) {
        mapping[idx] = col.id;
        used.add(col.id);
        return;
      }
    }
    mapping[idx] = '__new__';
  });

  return mapping;
}

/** Formula-safe CSV cell encoder (neutralizes leading =, +, -, @, tab, CR). */
export function formatCsvCell(raw: string): string {
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

/** Exports visible columns and rows into a formula-safe UTF-8 CSV string. */
export function buildSafeCsv(
  columns: Array<{ id: string; name: string }>,
  rows: Array<{ cells: Record<string, string> }>,
): string {
  const headerLine = columns.map((c) => formatCsvCell(c.name)).join(',');
  const dataLines = rows.map((row) =>
    columns.map((c) => formatCsvCell(String(row.cells[c.id] ?? ''))).join(','),
  );
  return `\uFEFF${[headerLine, ...dataLines].join('\r\n')}`;
}

function normalizePhoneDigits(value: string): string | null {
  const digits = value.replace(/\D/g, '');
  return digits.length >= 7 ? digits : null;
}

function normalizeEmailValue(value: string): string | null {
  const clean = value.trim().toLowerCase();
  return clean.includes('@') ? clean : null;
}

function coerceImportValue(column: RecordColumn | undefined, raw: string): RecordValue {
  const trimmed = raw.trim();
  if (!column) return trimmed;
  if (column.type === 'number') {
    const n = Number(trimmed.replace(/,/g, ''));
    return Number.isFinite(n) ? n : trimmed;
  }
  if (column.type === 'currency' || column.id === 'value' || column.id === 'quote') {
    const parsed = parseMoneyInput(trimmed);
    if (parsed) return parsed;
  }
  if (column.type === 'date' || column.id === 'due') {
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      if (column.id === 'due' || column.binding?.kind === 'task_property') {
        const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
        return { kind: 'date', local_date: trimmed, timezone };
      }
      return { local_date: trimmed };
    }
  }
  return trimmed;
}

export interface RecordsImportDialogProps {
  open: boolean;
  workspaceId: string;
  listId: string;
  listName: string;
  listKind: RecordRef['kind'];
  columns: RecordColumn[];
  existingRows: RecordRow[];
  onClose: () => void;
  onImported: (importedCount: number) => void;
}

export function RecordsImportDialog({
  open,
  workspaceId,
  listId,
  listName,
  listKind,
  columns,
  existingRows,
  onClose,
  onImported,
}: RecordsImportDialogProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [fileName, setFileName] = useState('');
  const [parsed, setParsed] = useState<ParsedTable | null>(null);
  const [mapping, setMapping] = useState<Record<number, string>>({});
  const [duplicatePolicy, setDuplicatePolicy] = useState<'skip' | 'create'>('skip');
  const [importing, setImporting] = useState(false);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');

  const editableColumns = useMemo(
    () => columns.filter((c) => c.type !== 'calculation' && c.capabilities?.editable !== false),
    [columns],
  );
  const columnById = useMemo(() => new Map(columns.map((c) => [c.id, c])), [columns]);

  const existingIndex = useMemo(() => {
    const phones = new Set<string>();
    const emails = new Set<string>();
    const names = new Set<string>();
    for (const row of existingRows) {
      const phone = normalizePhoneDigits(String(row.cells['phone'] ?? ''));
      if (phone) phones.add(phone);
      const email = normalizeEmailValue(String(row.cells['email'] ?? ''));
      if (email) emails.add(email);
      const name = String(row.cells['name'] ?? row.cells['title'] ?? '').trim().toLowerCase();
      if (name) names.add(name);
    }
    return { phones, emails, names };
  }, [existingRows]);

  const duplicateAnalysis = useMemo(() => {
    if (!parsed) return { duplicateRowIndexes: new Set<number>(), duplicateReasons: new Map<number, string>() };
    const duplicateRowIndexes = new Set<number>();
    const duplicateReasons = new Map<number, string>();
    const seenPhones = new Set(existingIndex.phones);
    const seenEmails = new Set(existingIndex.emails);
    const seenNames = new Set(existingIndex.names);

    parsed.rows.forEach((row, rowIdx) => {
      let reason: string | null = null;
      row.forEach((cellVal, colIdx) => {
        if (reason) return;
        const target = mapping[colIdx];
        if (!target || target === '__skip__') return;
        if (target === 'phone') {
          const p = normalizePhoneDigits(cellVal);
          if (p && seenPhones.has(p)) reason = 'Matching phone';
        } else if (target === 'email') {
          const e = normalizeEmailValue(cellVal);
          if (e && seenEmails.has(e)) reason = 'Matching email';
        } else if (target === 'name' || target === 'title') {
          const n = cellVal.trim().toLowerCase();
          if (n && seenNames.has(n)) reason = 'Matching name';
        }
      });

      if (reason) {
        duplicateRowIndexes.add(rowIdx);
        duplicateReasons.set(rowIdx, reason);
      } else {
        row.forEach((cellVal, colIdx) => {
          const target = mapping[colIdx];
          if (target === 'phone') {
            const p = normalizePhoneDigits(cellVal);
            if (p) seenPhones.add(p);
          } else if (target === 'email') {
            const e = normalizeEmailValue(cellVal);
            if (e) seenEmails.add(e);
          } else if (target === 'name' || target === 'title') {
            const n = cellVal.trim().toLowerCase();
            if (n) seenNames.add(n);
          }
        });
      }
    });
    return { duplicateRowIndexes, duplicateReasons };
  }, [parsed, mapping, existingIndex]);

  if (!open) return null;

  const handleFile = async (file: File) => {
    setError('');
    if (file.size > 2 * 1024 * 1024) {
      setError('Choose a CSV or TSV file up to 2 MB.');
      return;
    }
    try {
      const text = await file.text();
      const result = parseDelimitedText(text, MAX_IMPORT_ROWS);
      if (result.headers.length === 0 || result.rows.length === 0) {
        setError('No data rows were found in that file.');
        return;
      }
      setFileName(file.name);
      setParsed(result);
      setMapping(autoMapImportColumns(result.headers, columns));
    } catch {
      setError('Could not read that file.');
    }
  };

  const rowsToImport = parsed
    ? parsed.rows.filter((_, idx) => duplicatePolicy === 'create' || !duplicateAnalysis.duplicateRowIndexes.has(idx))
    : [];
  const newColumnCount = parsed
    ? parsed.headers.filter((_, idx) => mapping[idx] === '__new__').length
    : 0;

  const handleImport = async () => {
    if (!parsed || importing || rowsToImport.length === 0) return;
    setImporting(true);
    setError('');
    try {
      const ops: RecordEdit[] = [];
      const createdColumnIds = new Map<number, string>();

      parsed.headers.forEach((header, colIdx) => {
        if (mapping[colIdx] === '__new__') {
          const fieldId = `fld_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
          createdColumnIds.set(colIdx, fieldId);
          ops.push({
            op: 'field.create',
            op_id: `op_fld_${crypto.randomUUID().slice(0, 8)}`,
            field_id: fieldId,
            list_id: listId,
            label: header.trim() || `Column ${colIdx + 1}`,
            type: 'text',
          });
        }
      });

      const primaryTargetCol = editableColumns[0]?.id ?? 'name';

      rowsToImport.forEach((row) => {
        const tempRowId = `row_${crypto.randomUUID()}`;
        const rowRef: RecordRef = { kind: listKind, id: tempRowId };
        const initialValues: Record<string, RecordValue> = {};
        const cellEdits: Array<{ columnId: string; value: RecordValue }> = [];

        row.forEach((rawValue, colIdx) => {
          const trimmed = rawValue.trim();
          if (!trimmed) return;
          const mapped = mapping[colIdx];
          if (!mapped || mapped === '__skip__') return;
          const colId = mapped === '__new__' ? createdColumnIds.get(colIdx) : mapped;
          if (!colId) return;
          const colDef = columnById.get(colId);
          const coerced = coerceImportValue(colDef, trimmed);
          if (colId === primaryTargetCol || colId === 'name' || colId === 'title') {
            initialValues[colId] = coerced;
          } else {
            cellEdits.push({ columnId: colId, value: coerced });
          }
        });

        if (Object.keys(initialValues).length === 0 && cellEdits.length === 0) return;

        ops.push({
          op: 'row.create',
          op_id: `op_row_${crypto.randomUUID().slice(0, 8)}`,
          list_id: listId,
          row_ref: rowRef,
          ...(Object.keys(initialValues).length > 0 ? { initial_values: initialValues } : {}),
        });

        for (const edit of cellEdits) {
          ops.push({
            op: 'cell.set',
            op_id: `op_cell_${crypto.randomUUID().slice(0, 8)}`,
            row_ref: rowRef,
            column_id: edit.columnId,
            value: edit.value,
          });
        }
      });

      if (ops.length === 0) {
        setError('Map at least one non-empty column before importing.');
        setImporting(false);
        return;
      }

      const chunks = buildSaveChunks(ops);
      const saveId = `save_imp_${crypto.randomUUID()}`;
      for (let i = 0; i < chunks.length; i++) {
        setProgress(`Importing batch ${i + 1} of ${chunks.length}…`);
        const res = await api.saveRecords(workspaceId, {
          schema_version: 1,
          save_id: saveId,
          action_id: `act_imp_${crypto.randomUUID()}`,
          chunk_index: i,
          chunk_count: chunks.length,
          list_id: listId,
          operations: chunks[i]!,
        });
        if (res.status !== 'applied' && res.status !== 'already_applied') {
          throw new Error(res.conflicts?.[0]?.message ?? 'Import was rejected.');
        }
        remapPendingChunks(chunks, i + 1, res.id_mappings, res.affected_values);
      }

      toast.success(`Imported ${rowsToImport.length} row${rowsToImport.length === 1 ? '' : 's'} into ${listName}`);
      onImported(rowsToImport.length);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Import failed. No remaining batches were sent.');
    } finally {
      setImporting(false);
      setProgress('');
    }
  };

  return (
    <Overlay label="Import CSV" className="otis-overlay--dialog otis-overlay--wide" onClose={() => { if (!importing) onClose(); }}>
      <div className="otis-dialog-card otis-dialog-card--wide flex flex-col">
        <header className="otis-dialog-card__header">
          <div>
            <h2 className="text-base font-medium">Import CSV into {listName}</h2>
            <p className="text-xs text-muted-foreground">
              Map columns, check duplicates, and save straight into workspace memory.
            </p>
          </div>
          <Button
            variant="ghost"
            size="icon"
            type="button"
            className="otis-iconbutton"
            aria-label="Close"
            disabled={importing}
            onClick={onClose}
          >
            <CloseIcon />
          </Button>
        </header>

        <div className="otis-dialog-card__body space-y-4 overflow-y-auto">
          {error && (
            <div role="alert" className="flex items-center gap-2 rounded-md border border-destructive bg-card p-3 text-xs text-destructive">
              <AlertCircleIcon />
              <span>{error}</span>
            </div>
          )}

          {!parsed ? (
            <div
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const file = e.dataTransfer.files?.[0];
                if (file) void handleFile(file);
              }}
              className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border bg-card p-8 text-center"
            >
              <UploadIcon size={24} className="text-muted-foreground" />
              <div className="space-y-1">
                <p className="text-sm font-medium text-foreground">Drop a CSV or TSV file here</p>
                <p className="text-xs text-muted-foreground">
                  Up to {MAX_IMPORT_ROWS} rows per import (2 MB max). Columns auto-match existing fields.
                </p>
              </div>
              <input
                ref={fileInputRef}
                type="file"
                accept=".csv,.tsv,text/csv,text/tab-separated-values,text/plain"
                className="otis-visually-hidden"
                aria-label="Choose CSV file"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file) void handleFile(file);
                }}
              />
              <Button variant="outline" size="sm" type="button" onClick={() => fileInputRef.current?.click()}>
                Choose file
              </Button>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card p-3 text-xs">
                <div className="space-y-1">
                  <p className="font-medium text-foreground">{fileName || 'Uploaded CSV'}</p>
                  <p className="text-muted-foreground">
                    {rowsToImport.length} row{rowsToImport.length === 1 ? '' : 's'} ready
                    {duplicateAnalysis.duplicateRowIndexes.size > 0
                      ? ` · ${duplicateAnalysis.duplicateRowIndexes.size} duplicate${duplicateAnalysis.duplicateRowIndexes.size === 1 ? '' : 's'} detected`
                      : ''}
                    {newColumnCount > 0 ? ` · ${newColumnCount} new column${newColumnCount === 1 ? '' : 's'}` : ''}
                    {parsed.truncated ? ` (first ${MAX_IMPORT_ROWS} rows)` : ''}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <ChoiceSelect
                    label="Duplicates"
                    value={duplicatePolicy}
                    options={[
                      { value: 'skip', label: 'Skip duplicates' },
                      { value: 'create', label: 'Import all rows' },
                    ]}
                    onChange={(val) => setDuplicatePolicy(val === 'create' ? 'create' : 'skip')}
                  />
                  <Button
                    variant="ghost"
                    size="sm"
                    type="button"
                    disabled={importing}
                    onClick={() => {
                      setParsed(null);
                      setFileName('');
                      setError('');
                    }}
                  >
                    Choose another file
                  </Button>
                </div>
              </div>

              <div className="space-y-2">
                <h3 className="text-xs font-medium text-muted-foreground">Column mapping</h3>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {parsed.headers.map((header, idx) => (
                    <div key={`${header}-${idx}`} className="flex items-center justify-between gap-2 rounded-md border border-border bg-card p-2">
                      <span className="truncate text-xs font-medium text-foreground" title={header}>
                        {header}
                      </span>
                      <div className="w-44 shrink-0">
                        <ChoiceSelect
                          label={`Map ${header}`}
                          value={mapping[idx] ?? '__skip__'}
                          options={[
                            ...editableColumns.map((col) => ({ value: col.id, label: col.name })),
                            { value: '__new__', label: `+ Create "${header}"` },
                            { value: '__skip__', label: 'Skip column' },
                          ]}
                          onChange={(next) => setMapping((prev) => ({ ...prev, [idx]: next }))}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="space-y-2">
                <h3 className="text-xs font-medium text-muted-foreground">
                  Preview (first {Math.min(5, parsed.rows.length)} rows)
                </h3>
                <div className="overflow-x-auto rounded-md border border-border">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-border bg-muted text-muted-foreground">
                      <tr>
                        <th className="px-2 py-1 font-medium">Status</th>
                        {parsed.headers.map((h, i) => (
                          <th key={`${h}-${i}`} className="px-2 py-1 font-medium truncate">
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {parsed.rows.slice(0, 5).map((r, rIdx) => {
                        const dupReason = duplicateAnalysis.duplicateReasons.get(rIdx);
                        const willSkip = Boolean(dupReason) && duplicatePolicy === 'skip';
                        return (
                          <tr key={rIdx} className="border-b border-border last:border-b-0">
                            <td className="px-2 py-1 whitespace-nowrap">
                              {willSkip ? (
                                <span className="text-warning">Skip ({dupReason})</span>
                              ) : dupReason ? (
                                <span className="text-muted-foreground">Import ({dupReason})</span>
                              ) : (
                                <span className="inline-flex items-center gap-1 text-success">
                                  <CheckIcon size={12} />
                                  <span>New</span>
                                </span>
                              )}
                            </td>
                            {r.map((val, cIdx) => (
                              <td key={cIdx} className="max-w-40 truncate px-2 py-1 text-foreground">
                                {val || '—'}
                              </td>
                            ))}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}
        </div>

        <footer className="otis-dialog-card__footer">
          {progress && <span className="mr-auto text-xs text-muted-foreground">{progress}</span>}
          <Button variant="ghost" size="sm" type="button" disabled={importing} onClick={onClose}>
            Cancel
          </Button>
          <Button
            size="sm"
            type="button"
            disabled={!parsed || importing || rowsToImport.length === 0}
            onClick={() => void handleImport()}
          >
            {importing
              ? 'Importing…'
              : `Import ${rowsToImport.length} row${rowsToImport.length === 1 ? '' : 's'}`}
          </Button>
        </footer>
      </div>
    </Overlay>
  );
}
