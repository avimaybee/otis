import type { RecordColumn, RecordRow, DirtyCellState, RecordValue } from './types.js';
import { lazy, Suspense, useState } from 'react';
const EntityFilePane = lazy(() => import('../EntityFile.js').then(m => ({ default: m.EntityFilePane })));
import {
  Sheet, SheetContent, SheetHeader, SheetTitle, SheetFooter
} from '../ui/sheet.js';
import { Button } from '../ui/button.js';
import { Input } from '../ui/input.js';
import { Textarea } from '../ui/textarea.js';
import { ChoiceSelect } from '../ui/select.js';
import { StatusPill } from '../StatusPill.js';
import {
  SparklesIcon, TrashIcon, CalculatorIcon, SearchDocIcon
} from '../icons.js';
import { currencyFractionDigits, quoteMajorUnits } from '@otis/contracts';
import { formatCellDisplay, parseMoneyInput } from './gridCore.js';

export interface RecordRowEditorProps {
  workspaceId?: string;
  userId?: string;
  onOpenChat?: (id: string) => void;
  open: boolean;
  onClose: () => void;
  row: RecordRow | null;
  columns: RecordColumn[];
  dirtyCells: Record<string, DirtyCellState>;
  onCellChange: (rowId: string, columnId: string, nextValue: string) => void;
  onCellValue?: (rowId: string, columnId: string, nextValue: RecordValue) => void;
  onDeleteRow?: (rowId: string) => void;
  onAskOtisAboutRow?: (row: RecordRow, question?: string) => void;
  dirtyCount?: number;
  onSave?: () => void;
  isSaving?: boolean;
  /** Workspace members map (`userId -> displayName`) for assignee picker. */
  members?: Record<string, string>;
}

export function RecordRowEditor({
  workspaceId,
  userId,
  onOpenChat,
  open,
  onClose,
  row,
  columns,
  dirtyCells,
  onCellChange,
  onCellValue,
  onDeleteRow,
  onAskOtisAboutRow,
  dirtyCount,
  onSave,
  isSaving,
  members,
}: RecordRowEditorProps) {
  const [showFile, setShowFile] = useState(false);
  if (!row) return null;

  const primaryCol = columns[0] ?? { id: 'name', name: 'Name', type: 'text' as const };
  const title = (dirtyCells[`${row.id}:${primaryCol.id}`]?.currentValue ?? row.cells[primaryCol.id]) || 'Untitled record';

  const getEffectiveValue = (col: RecordColumn): string => {
    const dirtyKey = `${row.id}:${col.id}`;
    if (dirtyCells[dirtyKey]) {
      return dirtyCells[dirtyKey].currentValue;
    }
    return formatCellDisplay(col, row.cells[col.id] ?? '', row.record_cells?.[col.id]?.value);
  };

  const isDirty = (columnId: string): boolean => {
    return Boolean(dirtyCells[`${row.id}:${columnId}`]);
  };

  const memberEntries = Object.entries(members ?? {});

  return (
    <Sheet open={open} onOpenChange={(isOpen) => { if (!isOpen) onClose(); }}>
      <SheetContent side="right" className={`flex flex-col w-full bg-sidebar border-border p-0 ${showFile ? 'sm:max-w-2xl' : 'sm:max-w-md'}`}>
        <SheetHeader className="p-4 border-b border-border flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <SheetTitle className="text-base font-medium truncate">{title}</SheetTitle>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-subtle">
              {row.source === 'entity' ? 'Lead entity' : row.source === 'task' ? 'Task record' : 'Custom list row'}
            </span>
            {row.source === 'entity' && workspaceId && userId && (
              <div className="flex items-center gap-1" role="tablist" aria-label="Row inspector view">
                <Button
                  variant={!showFile ? 'default' : 'ghost'}
                  size="xs"
                  type="button"
                  role="tab"
                  aria-selected={!showFile}
                  onClick={() => setShowFile(false)}
                >
                  Fields
                </Button>
                <Button
                  variant={showFile ? 'default' : 'ghost'}
                  size="xs"
                  type="button"
                  role="tab"
                  aria-selected={showFile}
                  aria-expanded={showFile}
                  onClick={() => setShowFile(true)}
                >
                  View complete client file
                </Button>
              </div>
            )}
          </div>
        </SheetHeader>

        {/* Scrollable form fields or full dossier */}
        <div className="flex-1 overflow-y-auto p-4 flex flex-col gap-4">
          {showFile && row.source === 'entity' && workspaceId && userId ? (
            <Suspense fallback={<p role="status">Opening client file…</p>}>
              <EntityFilePane
                key={`${workspaceId}:${userId}:${row.id}`}
                workspaceId={workspaceId}
                userId={userId}
                entityId={row.id}
                onAsk={(question) => onAskOtisAboutRow?.(row, question)}
                onOpenChat={onOpenChat}
              />
            </Suspense>
          ) : (
            <>
          {columns.map(col => {
            const val = getEffectiveValue(col);
            const dirty = isDirty(col.id);
            const provenance = row.provenance?.[col.id];
            const isAssigneeCol = (col.id === 'assignee' || col.id === 'assignee_user_id') && memberEntries.length > 0 && onCellValue;
            const currentSemantic = row.record_cells?.[col.id]?.value;

            return (
              <div key={col.id} className="flex flex-col gap-1">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor={`field-${col.id}`} className="text-xs font-medium text-muted-foreground">
                    {col.name}
                  </label>
                  {dirty && (
                    <span className="text-xs text-warning font-medium">Unsaved edit</span>
                  )}
                </div>

                {/* Field Input Variant */}
                {col.type === 'status' ? (
                  <div className="flex flex-col gap-2">
                    <ChoiceSelect
                      id={`field-${col.id}`}
                      label={col.name}
                      value={val || 'new'}
                      options={(col.options ?? ['new', 'warm', 'hot', 'won', 'cold', 'lost', 'open', 'done']).map(opt => ({
                        value: opt,
                        label: opt.charAt(0).toUpperCase() + opt.slice(1),
                      }))}
                      onChange={nextVal => onCellChange(row.id, col.id, nextVal)}
                    />
                    {val && (
                      <div className="pt-1">
                        <StatusPill status={val} />
                      </div>
                    )}
                  </div>
                ) : col.type === 'calculation' ? (
                  <div className="flex items-center gap-2 rounded-md border border-border bg-card p-2 text-sm">
                    <span className="text-subtle"><CalculatorIcon /></span>
                    <span className="font-medium text-foreground tabular-nums">{val || '—'}</span>
                    <span className="text-xs text-subtle ml-auto">
                      {col.calculation?.description || col.calculation?.expression}
                    </span>
                  </div>
                ) : isAssigneeCol ? (
                  <ChoiceSelect
                    id={`field-${col.id}`}
                    label={col.name}
                    value={typeof currentSemantic === 'string' ? currentSemantic : ''}
                    options={[
                      { value: '', label: 'Unassigned' },
                      ...memberEntries.map(([id, name]) => ({ value: id, label: name })),
                    ]}
                    onChange={nextId => onCellValue(row.id, col.id, nextId || null)}
                  />
                ) : col.id === 'notes' || col.id === 'access' || col.id === 'content' ? (
                  <Textarea
                    id={`field-${col.id}`}
                    value={val}
                    onChange={e => onCellChange(row.id, col.id, e.target.value)}
                    placeholder={`Enter ${col.name.toLowerCase()}...`}
                    className="min-h-20 text-sm"
                  />
                ) : col.type === 'date' && onCellValue ? (
                  <DateValueInput
                    key={`${row.id}:${col.id}`}
                    id={`field-${col.id}`}
                    current={currentSemantic ?? null}
                    isTaskDue={col.id === 'due' || col.binding?.kind === 'task_property'}
                    onCommit={next => onCellValue(row.id, col.id, next)}
                  />
                ) : (col.type === 'currency' || col.id === 'value' || col.id === 'quote') && onCellValue ? (
                  <MoneyValueInput
                    key={`${row.id}:${col.id}`}
                    id={`field-${col.id}`}
                    current={currentSemantic ?? val ?? null}
                    offerRole={col.id === 'value' || col.id === 'quote'}
                    onCommit={next => onCellValue(row.id, col.id, next)}
                  />
                ) : (
                  <Input
                    id={`field-${col.id}`}
                    type={col.type === 'number' ? 'number' : col.id === 'phone' ? 'tel' : 'text'}
                    value={val}
                    onChange={e => onCellChange(row.id, col.id, e.target.value)}
                    placeholder={`Enter ${col.name.toLowerCase()}...`}
                    className="text-sm"
                  />
                )}

                {/* Provenance attribution if present */}
                {provenance && (
                  <div className="flex items-center gap-1 text-xs text-subtle pt-1">
                    <SearchDocIcon />
                    <span>{provenance}</span>
                  </div>
                )}
              </div>
            );
          })}

          {/* Quick Ask Otis action for this row */}
          <div className="mt-2 rounded-md border border-border bg-card p-3 flex flex-col gap-2">
            <div className="flex items-center gap-1 text-xs font-medium text-foreground">
              <SparklesIcon />
              <span>Ask Otis about this record</span>
            </div>
            <p className="text-xs text-muted-foreground">
              Query recent mentions, draft a follow-up email, or check remembered details.
            </p>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                onAskOtisAboutRow?.(row);
                onClose();
              }}
              className="mt-1 gap-1 text-xs"
            >
              <SparklesIcon />
              <span>Ask Otis</span>
            </Button>
          </div>
            </>
          )}
        </div>

        {/* Footer actions */}
        <SheetFooter className="p-4 border-t border-border flex items-center justify-between gap-2">
          {onDeleteRow && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                onDeleteRow(row.id);
                onClose();
              }}
              className="text-xs text-destructive hover:text-destructive gap-1"
            >
              <TrashIcon />
              <span>Delete row</span>
            </Button>
          )}
          <div className="ml-auto flex items-center gap-2">
            {(dirtyCount ?? 0) > 0 && onSave && (
              <Button variant="default" size="sm" onClick={onSave} disabled={isSaving} className="text-xs font-medium">
                {isSaving ? 'Saving…' : `Save ${dirtyCount} change${dirtyCount === 1 ? '' : 's'}`}
              </Button>
            )}
            <Button variant={dirtyCount ? 'ghost' : 'default'} size="sm" onClick={onClose} className="text-xs font-medium">
              Back to list
            </Button>
          </div>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

function toDateInputValue(current: RecordValue | null | undefined): string {
  if (typeof current === 'string' && /^\d{4}-\d{2}-\d{2}/.test(current)) return current.slice(0, 10);
  if (typeof current === 'object' && current !== null && 'local_date' in current) {
    return String((current as { local_date: string }).local_date);
  }
  return '';
}

function DateValueInput({ id, current, isTaskDue, onCommit }: {
  id: string;
  current: RecordValue | null | undefined;
  isTaskDue: boolean;
  onCommit: (next: RecordValue) => void;
}) {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  return (
    <Input
      id={id}
      type="date"
      value={toDateInputValue(current)}
      onChange={e => {
        const picked = e.target.value;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(picked)) return;
        onCommit(isTaskDue ? { kind: 'date', local_date: picked, timezone } : { local_date: picked });
      }}
      className="text-sm tabular-nums"
    />
  );
}

function MoneyValueInput({ id, current, offerRole, onCommit }: {
  id: string;
  current: RecordValue | null | undefined;
  offerRole: boolean;
  onCommit: (next: RecordValue) => void;
}) {
  const initialParsed = typeof current === 'string' ? parseMoneyInput(current) : null;
  const [amountText, setAmountText] = useState(() => {
    if (typeof current === 'object' && current !== null && 'amount' in current) {
      const code = 'currency' in current ? String((current as { currency: string }).currency) : 'USD';
      return String(quoteMajorUnits(Number((current as { amount: number }).amount), code));
    }
    if (initialParsed) {
      return String(quoteMajorUnits(initialParsed.amount, initialParsed.currency));
    }
    return typeof current === 'string' ? current.replace(/[^0-9.]/g, '') : '';
  });
  const [currency, setCurrency] = useState(() => {
    if (typeof current === 'object' && current !== null && 'currency' in current) {
      return String((current as { currency: string }).currency).toUpperCase();
    }
    if (initialParsed) return initialParsed.currency;
    return 'USD';
  });
  const [role, setRole] = useState(() => {
    if (typeof current === 'object' && current !== null && 'role' in current) {
      return (current as { role: string }).role === 'expected' ? 'expected' : 'offered';
    }
    if (initialParsed) return initialParsed.role;
    return 'offered';
  });
  const buildCommitPayload = (nextCurrency: string, nextRole: 'offered' | 'expected'): RecordValue | null => {
    const major = Number(amountText);
    if (!Number.isFinite(major) || major < 0 || amountText.trim() === '') return null;
    const minor = Math.round(major * 10 ** currencyFractionDigits(nextCurrency));
    return offerRole ? { amount: minor, currency: nextCurrency, role: nextRole } : { amount: minor, currency: nextCurrency };
  };
  const baseCurrencies = ['USD', 'EUR', 'GBP', 'RON', 'CHF'];
  const normalizedCurrency = currency.trim().toUpperCase();
  const currencyChoices = (
    baseCurrencies.includes(normalizedCurrency) || !/^[A-Z]{3}$/.test(normalizedCurrency)
      ? baseCurrencies
      : [normalizedCurrency, ...baseCurrencies]
  ).map(code => ({ value: code, label: code }));
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <Input
          id={id}
          type="number"
          min="0"
          step="0.01"
          value={amountText}
          onChange={e => setAmountText(e.target.value)}
          onBlur={() => {
            const payload = buildCommitPayload(currency, role);
            if (payload) onCommit(payload);
          }}
          placeholder="0.00"
          className="text-sm tabular-nums"
          aria-label="Amount"
        />
        <ChoiceSelect
          id={`${id}-currency`}
          label="Currency"
          value={currencyChoices.some(c => c.value === normalizedCurrency) ? normalizedCurrency : 'USD'}
          options={currencyChoices}
          onChange={next => {
            setCurrency(next);
            const payload = buildCommitPayload(next, role);
            if (payload) onCommit(payload);
          }}
        />
      </div>
      {offerRole && (
        <ChoiceSelect
          id={`${id}-role`}
          label="Quote role"
          value={role}
          options={[
            { value: 'offered', label: 'Offered by us' },
            { value: 'expected', label: 'Expected budget' },
          ]}
          onChange={next => {
            const picked = next === 'expected' ? 'expected' : 'offered';
            setRole(picked);
            const payload = buildCommitPayload(currency, picked);
            if (payload) onCommit(payload);
          }}
        />
      )}
    </div>
  );
}
