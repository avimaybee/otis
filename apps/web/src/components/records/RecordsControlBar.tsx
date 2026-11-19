import { useMemo, useState } from 'react';
import type { RecordColumn } from './types.js';
import { Button } from '../ui/button.js';
import { Input } from '../ui/input.js';
import {
  SearchIcon, CloseIcon, PlusIcon, FilterIcon,
  TableIcon, LayoutListIcon, UndoIcon, RedoIcon,
  SaveIcon, HistoryIcon, AlertCircleIcon, RefreshIcon,
  CopyIcon, TrashIcon, CheckIcon, SparklesIcon, UploadIcon,
  ArrowDownIcon, BookmarkIcon,
} from '../icons.js';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem,
  DropdownMenuTrigger, DropdownMenuSeparator, DropdownMenuCheckboxItem,
} from '../ui/dropdown-menu.js';

export interface RecordsListRef {
  id: string;
  name: string;
  total?: number | null;
}

export interface SortSpec {
  column: string;
  dir: 'asc' | 'desc';
}

export interface RecordConflictComparison {
  opId?: string | null;
  columnId?: string;
  columnName?: string;
  rowLabel?: string;
  yours: string;
  saved: string;
  updatedAt?: string;
}

export interface RecordsControlBarProps {
  lists: RecordsListRef[];
  activeListId: string;
  onSelectList: (listId: string) => void;
  onOpenNewList: () => void;
  searchQuery: string;
  onSearchChange: (query: string) => void;
  searching: boolean;
  statusFilter: string | null;
  onStatusFilterChange: (status: string | null) => void;
  sort: SortSpec;
  sortOptions: Array<{ id: string; label: string }>;
  onSortChange: (column: string, dir: 'asc' | 'desc') => void;
  viewMode: 'grid' | 'cards';
  onToggleViewMode: () => void;
  columns: RecordColumn[];
  hiddenColumns: Set<string>;
  onToggleColumn: (columnId: string) => void;
  onOpenAddColumn: () => void;
  onAddRow: () => void;
  selectionCount: number;
  onCopySelection: () => void;
  onRemoveSelection: () => void;
  onClearSelection: () => void;
  onAskOtisSelection?: () => void;
  copying: boolean;
  copyFeedback: string | null;
  onOpenHistory: () => void;
  onOpenDuplicates?: () => void;
  onOpenImport?: () => void;
  onExportCsv?: () => void;
  onRefresh: () => void;
  isRefreshing: boolean;
  /** Optional Auto-save toggle (must default to false in parent). */
  autoSave?: boolean;
  onToggleAutoSave?: (next: boolean) => void;
  /** Optional live sync status indicator. */
  liveStatus?: 'connecting' | 'live' | 'resyncing' | 'closed';
  liveLabel?: string;
  /** Optional ephemeral teammate presence count & names on this list. */
  peerViewingCount?: number;
  peerViewingNames?: string[];
  /** Optional Saved Views strip (built-in quick slices + custom local views). */
  views?: Array<{ id: string; name: string; custom?: boolean }>;
  activeViewId?: string;
  onSelectView?: (viewId: string) => void;
  onSaveCurrentView?: () => void;
  onDeleteCustomView?: (viewId: string) => void;
}

const STATUS_OPTIONS = ['all', 'new', 'warm', 'hot', 'won', 'cold', 'lost', 'deprioritized', 'open', 'done'];

function liveStatusText(status: NonNullable<RecordsControlBarProps['liveStatus']>): string {
  switch (status) {
    case 'live':
      return 'Live';
    case 'resyncing':
      return 'Syncing…';
    case 'connecting':
      return 'Connecting…';
    case 'closed':
      return 'Offline';
  }
}

export function RecordsControlBar(props: RecordsControlBarProps) {
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const activeList = props.lists.find((l) => l.id === props.activeListId);

  // Merge explicit sortOptions with all sortable columns so every column can sort cleanly.
  const allSortOptions = useMemo(() => {
    const merged: Array<{ id: string; label: string }> = [];
    const seen = new Set<string>();
    for (const opt of props.sortOptions) {
      if (seen.has(opt.id)) continue;
      seen.add(opt.id);
      merged.push(opt);
    }
    for (const col of props.columns) {
      if (col.capabilities?.sortable === false) continue;
      if (seen.has(col.id)) continue;
      seen.add(col.id);
      merged.push({ id: col.id, label: col.name });
    }
    return merged;
  }, [props.sortOptions, props.columns]);

  const activeSortOpt = allSortOptions.find((o) => o.id === props.sort.column);

  // A row selection replaces the toolbar with its own actions: the count
  // always means loaded visible rows, never the whole database.
  if (props.selectionCount > 0) {
    return (
      <div className="otis-records__toolbar" role="toolbar" aria-label="Selected rows">
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium tabular-nums">
            {props.selectionCount} selected
          </span>
          <span className="text-xs text-subtle hidden sm:inline">Loaded rows only</span>
        </div>
        <div className="flex items-center gap-2">
          {props.onAskOtisSelection && (
            <Button variant="outline" size="sm" onClick={props.onAskOtisSelection} className="h-8 gap-1 text-xs">
              <SparklesIcon size={14} />
              <span>Ask Otis</span>
            </Button>
          )}
          <Button variant="ghost" size="sm" onClick={props.onCopySelection} disabled={props.copying} className="h-8 gap-1 text-xs">
            {props.copyFeedback ? <CheckIcon /> : <CopyIcon />}
            <span>{props.copyFeedback ?? (props.copying ? 'Copying…' : 'Copy')}</span>
          </Button>
          <Button variant="ghost" size="sm" onClick={props.onRemoveSelection} className="h-8 gap-1 text-xs text-destructive hover:text-destructive">
            <TrashIcon />
            <span>Remove</span>
          </Button>
          <Button variant="ghost" size="sm" onClick={props.onClearSelection} className="h-8 gap-1 text-xs">
            <CloseIcon />
            <span>Clear selection</span>
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="otis-records__toolbar" role="toolbar" aria-label="Records">
      <div className="flex flex-wrap items-center gap-2">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="sm" className="h-8 gap-2 font-medium md:hidden">
              <span>{activeList?.name ?? 'Lists'}</span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" side="bottom">
            {props.lists.map((list) => (
              <DropdownMenuItem
                key={list.id}
                onSelect={() => props.onSelectList(list.id)}
                className={list.id === props.activeListId ? 'bg-accent' : ''}
              >
                <span className="flex-1 font-medium">{list.name}</span>
                {typeof list.total === 'number' && (
                  <span className="text-xs text-subtle tabular-nums">{list.total} rows</span>
                )}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={props.onOpenNewList} className="gap-2">
              <PlusIcon />
              <span>Create new list</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>

        <div className="relative flex items-center">
          <Input
            type="search"
            placeholder="Search this list…"
            aria-label="Search this list"
            value={props.searchQuery}
            onChange={(e) => props.onSearchChange(e.target.value)}
            className="h-8 w-44 pl-8 pr-6 text-xs md:w-56"
          />
          <span className="pointer-events-none absolute left-2 text-muted-foreground">
            <SearchIcon />
          </span>
          {props.searchQuery ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              onClick={() => props.onSearchChange('')}
              className="absolute right-1 text-muted-foreground hover:text-foreground"
              aria-label="Clear search"
            >
              <CloseIcon />
            </Button>
          ) : null}
        </div>

        <DropdownMenu open={filterMenuOpen} onOpenChange={setFilterMenuOpen}>
          <DropdownMenuTrigger asChild>
            <Button
              variant={props.statusFilter ? 'secondary' : 'ghost'}
              size="sm"
              className="h-8 gap-1 text-xs"
              aria-label="Filter status"
            >
              <FilterIcon />
              <span>{props.statusFilter ? `Status: ${props.statusFilter}` : 'Filter'}</span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" side="bottom">
            {STATUS_OPTIONS.map((st) => (
              <DropdownMenuItem
                key={st}
                onSelect={() => props.onStatusFilterChange(st === 'all' ? null : st)}
                className={(props.statusFilter === st || (st === 'all' && !props.statusFilter)) ? 'bg-accent font-medium' : ''}
              >
                <span className="capitalize">{st}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="sm" className="h-8 gap-1 text-xs" aria-label="Sort rows">
              <TableIcon />
              <span>
                {activeSortOpt
                  ? `Sort: ${activeSortOpt.label} ${props.sort.dir === 'asc' ? '↑' : '↓'}`
                  : 'Sort'}
              </span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" side="bottom">
            {allSortOptions.map((opt) => (
              <DropdownMenuItem
                key={opt.id}
                onSelect={() => props.onSortChange(opt.id, props.sort.column === opt.id && props.sort.dir === 'asc' ? 'desc' : 'asc')}
                className={props.sort.column === opt.id ? 'bg-accent font-medium' : ''}
              >
                <span className="flex-1">{opt.label}</span>
                {props.sort.column === opt.id && (
                  <span className="text-xs text-subtle">{props.sort.dir === 'asc' ? '↑' : '↓'}</span>
                )}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>

        <Button variant="ghost" size="sm" onClick={props.onAddRow} className="h-8 gap-1 text-xs">
          <PlusIcon />
          <span>Add row</span>
        </Button>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="sm" className="h-8 gap-1 text-xs" aria-label="Columns">
              <LayoutListIcon />
              <span>Columns</span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" side="bottom">
            {props.columns.map((col) => (
              <DropdownMenuCheckboxItem
                key={col.id}
                checked={!props.hiddenColumns.has(col.id)}
                onCheckedChange={() => props.onToggleColumn(col.id)}
              >
                <span>{col.name}</span>
              </DropdownMenuCheckboxItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={props.onOpenAddColumn} className="gap-2">
              <PlusIcon />
              <span>Add column</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="sm" className="h-8 gap-1 text-xs text-muted-foreground" aria-label="More actions">
              <span>···</span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" side="bottom">
            {props.onOpenImport && (
              <DropdownMenuItem onSelect={props.onOpenImport} className="gap-2">
                <UploadIcon size={14} />
                <span>Import CSV</span>
              </DropdownMenuItem>
            )}
            {props.onExportCsv && (
              <DropdownMenuItem onSelect={props.onExportCsv} className="gap-2">
                <ArrowDownIcon />
                <span>Export CSV</span>
              </DropdownMenuItem>
            )}
            {(props.onOpenImport || props.onExportCsv) && <DropdownMenuSeparator />}
            <DropdownMenuItem onSelect={props.onOpenHistory} className="gap-2">
              <HistoryIcon />
              <span>History</span>
            </DropdownMenuItem>
            {props.onOpenDuplicates && (
              <DropdownMenuItem onSelect={props.onOpenDuplicates} className="gap-2">
                <span>Find duplicates</span>
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onSelect={props.onToggleViewMode} className="gap-2">
              {props.viewMode === 'grid' ? <LayoutListIcon /> : <TableIcon />}
              <span>{props.viewMode === 'grid' ? 'Card view' : 'Grid view'}</span>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={props.onRefresh} disabled={props.isRefreshing} className="gap-2">
              <RefreshIcon className={props.isRefreshing ? 'animate-spin' : ''} />
              <span>Refresh</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {(props.onToggleAutoSave || props.liveStatus) && (
        <div className="flex items-center gap-3 ml-auto">
          {props.onToggleAutoSave && (
            <button
              type="button"
              role="switch"
              aria-checked={Boolean(props.autoSave)}
              aria-label="Auto-save"
              onClick={() => props.onToggleAutoSave?.(!props.autoSave)}
              className="otis-records__autosave inline-flex h-8 items-center gap-2 rounded-md border border-border px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <span
                aria-hidden="true"
                className={`otis-records__autosave-dot size-1.5 rounded-full ${props.autoSave ? 'bg-success' : 'bg-subtle'}`}
              />
              <span>Auto-save</span>
            </button>
          )}
          {props.liveStatus && (
            <span
              role="status"
              className="otis-records__live-badge inline-flex items-center gap-1 text-xs text-muted-foreground"
            >
              <span
                aria-hidden="true"
                data-status={props.liveStatus}
                className={`otis-records__live-dot size-1.5 rounded-full ${
                  props.liveStatus === 'live'
                    ? 'bg-success'
                    : props.liveStatus === 'closed'
                      ? 'bg-subtle'
                      : 'bg-warning'
                }`}
              />
              <span>{props.liveLabel ?? liveStatusText(props.liveStatus)}</span>
            </span>
          )}
          {(props.peerViewingCount ?? 0) > 0 && (
            <span
              className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2 py-1 text-xs text-muted-foreground"
              title={props.peerViewingNames?.length ? `Viewing: ${props.peerViewingNames.join(', ')}` : undefined}
            >
              <span className="size-1.5 rounded-full bg-highlight" aria-hidden="true" />
              <span>{props.peerViewingCount} viewing</span>
            </span>
          )}
        </div>
      )}
      {props.views && props.views.length > 0 && props.onSelectView && (
        <div
          className="flex w-full items-center gap-1 overflow-x-auto pt-1"
          role="tablist"
          aria-label="Saved views"
        >
          {props.views.map((view) => {
            const active = (props.activeViewId ?? 'all') === view.id;
            return (
              <div key={view.id} className="inline-flex items-center shrink-0">
                <button
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => props.onSelectView?.(view.id)}
                  className={`inline-flex h-7 items-center gap-1 rounded-full border px-3 text-xs cursor-pointer transition-colors ${
                    active
                      ? 'border-border bg-accent text-foreground font-medium'
                      : 'border-transparent bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground'
                  }`}
                >
                  <span>{view.name}</span>
                </button>
                {view.custom && props.onDeleteCustomView && (
                  <button
                    type="button"
                    aria-label={`Remove saved view ${view.name}`}
                    onClick={() => props.onDeleteCustomView?.(view.id)}
                    className="ml-1 inline-flex size-5 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer"
                  >
                    <CloseIcon />
                  </button>
                )}
              </div>
            );
          })}
          {props.onSaveCurrentView && (
            <button
              type="button"
              onClick={props.onSaveCurrentView}
              className="ml-1 inline-flex h-7 shrink-0 items-center gap-1 rounded-full border border-dashed border-border px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground cursor-pointer"
            >
              <BookmarkIcon size={12} />
              <span>Save view</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export interface RecordsEditBarProps {
  dirtyCount: number;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onDiscard: () => void;
  onSave: () => void;
  saving: boolean;
  conflictMessage: string | null;
  onKeepMine: () => void;
  onUseSaved: () => void;
  unknownOutcome: string | null;
  onRetrySave: () => void;
  errorMessage: string | null;
  savedMessage: string | null;
  onDismissSaved: () => void;
  /** Structured comparison for a single conflict (Yours vs Teammate's saved value). */
  conflictComparison?: RecordConflictComparison | null;
  /** Optional list of conflicts with per-conflict resolution callbacks. */
  conflicts?: RecordConflictComparison[];
  onKeepConflict?: (opId: string) => void;
  onUseSavedConflict?: (opId: string) => void;
}

export function RecordsEditBar(props: RecordsEditBarProps) {
  if (props.conflictMessage) {
    const conflictItems = props.conflicts?.length
      ? props.conflicts
      : props.conflictComparison
        ? [props.conflictComparison]
        : [];
    return (
      <div role="alert" className="otis-records__conflict-banner flex flex-col gap-2 px-4 py-2 bg-card border-b border-border text-xs shrink-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-warning shrink-0"><AlertCircleIcon /></span>
          <span className="flex-1 min-w-40 font-medium text-foreground">
            This value changed while you edited. {props.conflictMessage}
          </span>
          <div className="flex items-center gap-2">
            <Button variant="default" size="sm" onClick={props.onKeepMine} className="h-6 px-2 text-xs">
              Keep mine
            </Button>
            <Button variant="ghost" size="sm" onClick={props.onUseSaved} className="h-6 px-2 text-xs">
              Use saved
            </Button>
            {props.dirtyCount > 0 && (
              <Button
                variant="outline"
                size="sm"
                onClick={props.onSave}
                disabled={props.saving}
                className="h-6 gap-1 px-2 text-xs"
              >
                <SaveIcon />
                <span>{props.saving ? 'Saving…' : 'Save'}</span>
              </Button>
            )}
          </div>
        </div>

        {conflictItems.length > 0 && (
          <div className="otis-records__conflict-grid flex flex-col gap-2">
            {conflictItems.map((item, idx) => (
              <div
                key={item.opId ?? `${item.columnId ?? 'conflict'}-${idx}`}
                className="otis-records__conflict-card rounded-md border border-border bg-background p-2 flex flex-col gap-2"
              >
                {(item.rowLabel || item.columnName) && (
                  <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span className="font-medium text-foreground">
                      {[item.rowLabel, item.columnName].filter(Boolean).join(' · ')}
                    </span>
                    {item.updatedAt && (
                      <span className="text-subtle tabular-nums">{item.updatedAt}</span>
                    )}
                  </div>
                )}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div className="rounded-sm border border-border bg-card p-2 flex flex-col gap-1">
                    <span className="text-xs text-warning font-medium">Your edit</span>
                    <span className="text-sm text-foreground break-words">{item.yours || '—'}</span>
                  </div>
                  <div className="rounded-sm border border-border bg-card p-2 flex flex-col gap-1">
                    <span className="text-xs text-muted-foreground font-medium">Teammate&apos;s saved value</span>
                    <span className="text-sm text-foreground break-words">{item.saved || '—'}</span>
                  </div>
                </div>
                {item.opId && (props.onKeepConflict || props.onUseSavedConflict) && (
                  <div className="flex items-center justify-end gap-2">
                    {props.onKeepConflict && (
                      <Button
                        variant="outline"
                        size="xs"
                        type="button"
                        onClick={() => props.onKeepConflict?.(item.opId!)}
                        className="h-6 px-2 text-xs"
                      >
                        Keep mine
                      </Button>
                    )}
                    {props.onUseSavedConflict && (
                      <Button
                        variant="ghost"
                        size="xs"
                        type="button"
                        onClick={() => props.onUseSavedConflict?.(item.opId!)}
                        className="h-6 px-2 text-xs"
                      >
                        Use saved
                      </Button>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }
  if (props.unknownOutcome) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2 px-4 py-2 bg-card border-b border-border text-xs shrink-0">
        <span className="text-warning shrink-0"><AlertCircleIcon /></span>
        <span className="flex-1 min-w-40 font-medium">{props.unknownOutcome}</span>
        <Button variant="default" size="sm" onClick={props.onRetrySave} className="h-6 px-2 text-xs">Retry save</Button>
      </div>
    );
  }
  if (props.errorMessage) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2 px-4 py-2 bg-card border-b border-border text-xs shrink-0">
        <span className="text-destructive shrink-0"><AlertCircleIcon /></span>
        <span className="flex-1 min-w-40 font-medium text-destructive">{props.errorMessage}</span>
      </div>
    );
  }
  if (props.savedMessage) {
    return (
      <div role="status" className="flex items-center justify-between px-4 py-2 text-xs border-b border-border shrink-0">
        <span>{props.savedMessage}</span>
        <Button variant="ghost" size="xs" type="button" className="h-6 px-2 text-xs" onClick={props.onDismissSaved}>
          Dismiss
        </Button>
      </div>
    );
  }
  if (props.dirtyCount === 0) return null;
  return (
    <div className="flex items-center gap-2 px-4 py-2 border-b border-border bg-background shrink-0" role="toolbar" aria-label="Unsaved changes">
      <span className="flex items-center gap-1 text-xs text-warning font-medium tabular-nums">
        <AlertCircleIcon />
        <span>{props.dirtyCount} unsaved {props.dirtyCount === 1 ? 'change' : 'changes'}</span>
      </span>
      <div className="mx-1 h-3 w-px bg-border" />
      <Button variant="ghost" size="icon-xs" onClick={props.onUndo} disabled={!props.canUndo} title="Undo edit" aria-label="Undo">
        <UndoIcon />
      </Button>
      <Button variant="ghost" size="icon-xs" onClick={props.onRedo} disabled={!props.canRedo} title="Redo edit" aria-label="Redo">
        <RedoIcon />
      </Button>
      <Button variant="ghost" size="sm" onClick={props.onDiscard} className="h-6 px-2 text-xs text-muted-foreground hover:text-destructive" title="Discard all changes">
        Discard
      </Button>
      <Button variant="default" size="sm" onClick={props.onSave} disabled={props.saving} className="h-6 gap-1 px-2 text-xs font-medium">
        <SaveIcon />
        <span>{props.saving ? 'Saving…' : 'Save'}</span>
      </Button>
    </div>
  );
}
