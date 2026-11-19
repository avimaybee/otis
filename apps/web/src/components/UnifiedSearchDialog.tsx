import { useState, useEffect, useMemo, useRef } from 'react';
import type { UnifiedSearchResponse, UnifiedSearchResultItem } from '@otis/contracts';
import { api } from '../api/client.js';
import { Overlay } from './Overlay.js';
import { Alert, AlertDescription } from './ui/alert.js';
import { Input } from './ui/input.js';
import { Button } from './ui/button.js';
import {
  BookmarkIcon,
  CalendarIcon,
  CloseIcon,
  ComposeIcon,
  FileTextIcon,
  KeyboardIcon,
  SearchDocIcon,
  SearchIcon,
  SettingsIcon,
  TableIcon,
} from './icons.js';

export interface UnifiedSearchDialogProps {
  workspaceId: string;
  open: boolean;
  onClose: () => void;
  onOpenChat?: (chatId: string) => void;
  onOpenClientFile?: (entityId: string) => void;
  onOpenRecords?: () => void;
  onSelectResult?: (item: UnifiedSearchResultItem) => void;
  onNewChat?: () => void;
  onRunToday?: () => void;
  onOpenFollowUps?: () => void;
  onOpenSavedMemory?: () => void;
  onOpenHistorySearch?: () => void;
  onOpenSettings?: () => void;
  onOpenShortcuts?: () => void;
}

interface RecentEntry {
  key: string;
  label: string;
  subtitle?: string;
  item: UnifiedSearchResultItem;
}

interface PaletteEntry {
  key: string;
  kind: 'action' | 'recent' | 'result';
  label: string;
  subtitle?: string;
  category?: string;
  onSelect: () => void;
}

function recentStorageKey(workspaceId: string): string {
  return `otis:recent-search:${workspaceId}`;
}

function loadRecents(workspaceId: string): RecentEntry[] {
  try {
    const raw = localStorage.getItem(recentStorageKey(workspaceId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as RecentEntry[]).slice(0, 4) : [];
  } catch {
    return [];
  }
}

function saveRecent(workspaceId: string, item: UnifiedSearchResultItem): void {
  try {
    const existing = loadRecents(workspaceId);
    const key = `${item.category}:${item.id}`;
    const next: RecentEntry[] = [
      { key, label: item.title, subtitle: item.detail ?? item.entityName ?? item.category, item },
      ...existing.filter((entry) => entry.key !== key),
    ].slice(0, 4);
    localStorage.setItem(recentStorageKey(workspaceId), JSON.stringify(next));
  } catch {
    // Non-fatal in private browsing or restricted storage.
  }
}

export function UnifiedSearchDialog({
  workspaceId,
  open,
  onClose,
  onOpenChat,
  onOpenClientFile,
  onOpenRecords,
  onSelectResult,
  onNewChat,
  onRunToday,
  onOpenFollowUps,
  onOpenSavedMemory,
  onOpenHistorySearch,
  onOpenSettings,
  onOpenShortcuts,
}: UnifiedSearchDialogProps) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<UnifiedSearchResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [reloadTick, setReloadTick] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);
  const [recents, setRecents] = useState<RecentEntry[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setResults(null);
      setError('');
      setActiveIndex(0);
      setRecents(loadRecents(workspaceId));
      setTimeout(() => inputRef.current?.focus(), 40);
    }
  }, [open, workspaceId]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        if (open) {
          e.preventDefault();
          onClose();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  const isCommandMode = query.trim().startsWith('>');
  const searchQuery = isCommandMode ? '' : query.trim();

  useEffect(() => {
    if (!searchQuery) {
      setResults(null);
      setError('');
      setLoading(false);
      return;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setLoading(true);
    setError('');
    const timer = setTimeout(() => {
      api
        .unifiedSearch(workspaceId, searchQuery, 5, controller.signal)
        .then((res) => {
          setResults(res);
          setError('');
          setLoading(false);
          setActiveIndex(0);
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          setResults(null);
          setError(err instanceof Error && err.message ? err.message : 'Search could not be completed. Try again.');
          setLoading(false);
        });
    }, 180);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [workspaceId, searchQuery, reloadTick]);

  const handleItemClick = (item: UnifiedSearchResultItem) => {
    saveRecent(workspaceId, item);
    onClose();
    if (onSelectResult) {
      onSelectResult(item);
      return;
    }
    if (item.category === 'chat' && item.chatId) {
      onOpenChat?.(item.chatId);
    } else if (item.entityId && onOpenClientFile) {
      onOpenClientFile(item.entityId);
    } else if (item.category === 'entity' && onOpenRecords) {
      onOpenRecords();
    }
  };

  const quickActions = useMemo(() => {
    const all: Array<{ id: string; label: string; subtitle: string; run: () => void }> = [];
    if (onNewChat) {
      all.push({ id: 'new_chat', label: 'New conversation', subtitle: 'Alt+N', run: () => { onClose(); onNewChat(); } });
    }
    if (onOpenRecords) {
      all.push({ id: 'records', label: 'Open Your information', subtitle: 'Alt+I · Spreadsheet & lists', run: () => { onClose(); onOpenRecords(); } });
    }
    if (onRunToday) {
      all.push({ id: 'today', label: 'Today’s focus', subtitle: '/today · Due promises & follow-ups', run: () => { onClose(); onRunToday(); } });
    }
    if (onOpenFollowUps) {
      all.push({ id: 'followups', label: 'Your follow-ups', subtitle: 'Pause, resume, or cancel recurring reminders', run: () => { onClose(); onOpenFollowUps(); } });
    }
    if (onOpenSavedMemory) {
      all.push({ id: 'memory', label: 'Saved memory & preferences', subtitle: 'Inspect, edit, or forget what Otis remembers', run: () => { onClose(); onOpenSavedMemory(); } });
    }
    if (onOpenHistorySearch) {
      all.push({ id: 'history_search', label: 'Filter conversation history', subtitle: 'Search by author, date range, or source', run: () => { onClose(); onOpenHistorySearch(); } });
    }
    if (onOpenSettings) {
      all.push({ id: 'settings', label: 'Settings', subtitle: 'Timezone, brief, Telegram, workspace', run: () => { onClose(); onOpenSettings(); } });
    }
    if (onOpenShortcuts) {
      all.push({ id: 'shortcuts', label: 'Keyboard shortcuts', subtitle: '?', run: () => { onClose(); onOpenShortcuts(); } });
    }
    if (!isCommandMode) return all;
    const needle = query.trim().slice(1).trim().toLowerCase();
    if (!needle) return all;
    return all.filter((act) => act.label.toLowerCase().includes(needle) || act.subtitle.toLowerCase().includes(needle));
  }, [
    isCommandMode,
    query,
    onClose,
    onNewChat,
    onOpenRecords,
    onRunToday,
    onOpenFollowUps,
    onOpenSavedMemory,
    onOpenHistorySearch,
    onOpenSettings,
    onOpenShortcuts,
  ]);

  const flatEntries = useMemo<PaletteEntry[]>(() => {
    if (!searchQuery) {
      const list: PaletteEntry[] = [];
      if (!isCommandMode) {
        for (const rec of recents) {
          list.push({
            key: `recent:${rec.key}`,
            kind: 'recent',
            label: rec.label,
            subtitle: rec.subtitle,
            onSelect: () => handleItemClick(rec.item),
          });
        }
      }
      for (const act of quickActions) {
        list.push({
          key: `action:${act.id}`,
          kind: 'action',
          label: act.label,
          subtitle: act.subtitle,
          onSelect: act.run,
        });
      }
      return list;
    }
    if (!results) return [];
    const ordered: UnifiedSearchResultItem[] = [
      ...results.categories.entities,
      ...results.categories.notes,
      ...results.categories.quotes,
      ...results.categories.tasks,
      ...results.categories.files,
      ...results.categories.chats,
    ];
    return ordered.map((item) => ({
      key: `${item.category}:${item.id}`,
      kind: 'result',
      label: item.title,
      subtitle: item.detail ?? item.entityName,
      category: item.category,
      onSelect: () => handleItemClick(item),
    }));
  }, [searchQuery, isCommandMode, recents, quickActions, results]);

  useEffect(() => {
    if (activeIndex >= flatEntries.length) {
      setActiveIndex(0);
    }
  }, [flatEntries.length, activeIndex]);

  if (!open) return null;

  const returnedCount = results ? (results.returned_count ?? results.total_matches) : 0;
  const hasAnyResults = Boolean(results && returnedCount > 0);
  const activeKey = flatEntries[activeIndex]?.key ?? null;

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (flatEntries.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % flatEntries.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) => (prev - 1 + flatEntries.length) % flatEntries.length);
    } else if (e.key === 'Enter') {
      const target = flatEntries[activeIndex];
      if (target) {
        e.preventDefault();
        target.onSelect();
      }
    }
  };

  const renderActionIcon = (id: string) => {
    switch (id) {
      case 'new_chat': return <ComposeIcon size={14} />;
      case 'records': return <TableIcon size={14} />;
      case 'today': return <CalendarIcon size={14} />;
      case 'memory': return <BookmarkIcon size={14} />;
      case 'settings': return <SettingsIcon size={14} />;
      case 'shortcuts': return <KeyboardIcon size={14} />;
      default: return <SearchDocIcon size={14} />;
    }
  };

  const renderCategorySection = (
    heading: string,
    items: UnifiedSearchResultItem[],
    keyPrefix: string,
    withIcon = false,
  ) => {
    if (items.length === 0) return null;
    return (
      <section>
        <h3 className="text-xs font-medium text-muted-foreground mb-2">
          {heading} ({items.length})
        </h3>
        <div className="space-y-1">
          {items.map((item) => {
            const entryKey = `${item.category}:${item.id}`;
            const isSelected = activeKey === entryKey;
            return (
              <button
                key={`${keyPrefix}-${item.id}`}
                type="button"
                data-selected={isSelected || undefined}
                aria-current={isSelected ? 'true' : undefined}
                onMouseEnter={() => {
                  const idx = flatEntries.findIndex((entry) => entry.key === entryKey);
                  if (idx >= 0) setActiveIndex(idx);
                }}
                onClick={() => handleItemClick(item)}
                className={`w-full text-left px-3 py-2 rounded-lg transition-colors flex flex-col gap-1 ${
                  isSelected ? 'bg-accent text-foreground' : 'hover:bg-accent/60'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-sm text-foreground flex items-center gap-2 min-w-0 truncate">
                    {withIcon && <FileTextIcon size={14} />}
                    <span className="truncate">{item.title}</span>
                  </span>
                  {(item.detail || item.entityName) && (
                    <span className="text-xs text-muted-foreground shrink-0">{item.detail ?? item.entityName}</span>
                  )}
                </div>
                {item.snippet && (
                  <p className="text-xs text-muted-foreground line-clamp-2">{item.snippet}</p>
                )}
              </button>
            );
          })}
        </div>
      </section>
    );
  };

  return (
    <Overlay label="Unified Workspace Search" className="otis-overlay--dialog" onClose={onClose}>
      <div className="otis-dialog-card max-w-2xl w-full flex flex-col overflow-hidden">
        <header className="otis-dialog-card__header flex items-center justify-between border-b border-border p-3 shrink-0">
          <div className="flex items-center gap-2 flex-1 mr-2">
            <SearchIcon />
            <Input
              ref={inputRef}
              type="search"
              placeholder="Search clients, notes, quotes, tasks, files, chats — or type > for actions…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={handleInputKeyDown}
              className="border-0 focus-visible:ring-0 shadow-none text-base h-9 px-2"
              aria-label="Search across workspace"
            />
          </div>
          <Button
            variant="ghost"
            size="icon"
            type="button"
            className="otis-iconbutton shrink-0"
            aria-label="Close search"
            onClick={onClose}
          >
            <CloseIcon />
          </Button>
        </header>

        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {loading && (
            <div className="flex items-center justify-center py-8 text-muted-foreground text-sm">
              <SearchDocIcon />
              <span className="ml-2">Searching workspace…</span>
            </div>
          )}

          {!loading && !searchQuery && (
            <div className="space-y-4">
              {!isCommandMode && recents.length > 0 && (
                <section>
                  <h3 className="text-xs font-medium text-muted-foreground mb-2">Recent</h3>
                  <div className="space-y-1">
                    {recents.map((rec) => {
                      const entryKey = `recent:${rec.key}`;
                      const isSelected = activeKey === entryKey;
                      return (
                        <button
                          key={entryKey}
                          type="button"
                          data-selected={isSelected || undefined}
                          aria-current={isSelected ? 'true' : undefined}
                          onMouseEnter={() => {
                            const idx = flatEntries.findIndex((entry) => entry.key === entryKey);
                            if (idx >= 0) setActiveIndex(idx);
                          }}
                          onClick={() => handleItemClick(rec.item)}
                          className={`w-full text-left px-3 py-2 rounded-lg transition-colors flex items-center justify-between gap-2 ${
                            isSelected ? 'bg-accent text-foreground' : 'hover:bg-accent/60'
                          }`}
                        >
                          <span className="text-sm font-medium truncate">{rec.label}</span>
                          {rec.subtitle && (
                            <span className="text-xs text-subtle shrink-0">{rec.subtitle}</span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </section>
              )}

              {quickActions.length > 0 ? (
                <section>
                  <h3 className="text-xs font-medium text-muted-foreground mb-2">Quick actions</h3>
                  <div className="space-y-1">
                    {quickActions.map((act) => {
                      const entryKey = `action:${act.id}`;
                      const isSelected = activeKey === entryKey;
                      return (
                        <button
                          key={entryKey}
                          type="button"
                          data-selected={isSelected || undefined}
                          aria-current={isSelected ? 'true' : undefined}
                          onMouseEnter={() => {
                            const idx = flatEntries.findIndex((entry) => entry.key === entryKey);
                            if (idx >= 0) setActiveIndex(idx);
                          }}
                          onClick={act.run}
                          className={`w-full text-left px-3 py-2 rounded-lg transition-colors flex items-center justify-between gap-2 ${
                            isSelected ? 'bg-accent text-foreground' : 'hover:bg-accent/60'
                          }`}
                        >
                          <span className="flex items-center gap-2 text-sm font-medium min-w-0 truncate">
                            <span className="text-muted-foreground shrink-0">{renderActionIcon(act.id)}</span>
                            <span className="truncate">{act.label}</span>
                          </span>
                          <span className="text-xs text-subtle shrink-0">{act.subtitle}</span>
                        </button>
                      );
                    })}
                  </div>
                </section>
              ) : (
                <div className="py-8 text-center text-muted-foreground text-sm space-y-1">
                  <p className="font-medium text-foreground">One search for everything</p>
                  <p>Type a client name, contact detail, quote amount, task, or note topic.</p>
                  <p className="text-xs text-subtle pt-2">Shortcut: Ctrl+K / ⌘K · ↑↓ navigate · Enter open</p>
                </div>
              )}
            </div>
          )}

          {!loading && error && searchQuery && (
            <Alert variant="destructive" className="my-2">
              <AlertDescription className="flex items-center justify-between gap-2">
                <span>{error}</span>
                <Button variant="outline" size="sm" type="button" onClick={() => setReloadTick((tick) => tick + 1)}>
                  Retry
                </Button>
              </AlertDescription>
            </Alert>
          )}

          {!loading && !error && searchQuery && !hasAnyResults && !results?.partial && (
            <div className="py-8 text-center text-muted-foreground text-sm space-y-2">
              <p>No results found for &ldquo;{searchQuery}&rdquo; across clients, notes, quotes, tasks, files, or chats.</p>
              {onOpenHistorySearch && (
                <Button
                  variant="outline"
                  size="sm"
                  type="button"
                  onClick={() => {
                    onClose();
                    onOpenHistorySearch();
                  }}
                >
                  Filter conversation history by author or date
                </Button>
              )}
            </div>
          )}

          {!loading && results?.partial && (
            <Alert className="mb-3">
              <AlertDescription className="text-xs text-muted-foreground">
                Some categories could not be searched right now ({(results.failed_categories ?? []).join(', ').replaceAll('_', ' & ')}). Showing available matches.
              </AlertDescription>
            </Alert>
          )}

          {!loading && results && hasAnyResults && (
            <div className="space-y-4">
              {renderCategorySection('Clients & Businesses', results.categories.entities, 'ent')}
              {renderCategorySection('Notes & Quotes', [...results.categories.notes, ...results.categories.quotes], 'nq')}
              {renderCategorySection('Tasks & Follow-ups', results.categories.tasks, 'tsk')}
              {renderCategorySection('Files & Documents', results.categories.files, 'file', true)}
              {renderCategorySection('Conversations', results.categories.chats, 'chat')}

              {onOpenHistorySearch && (
                <div className="pt-2 border-t border-border flex items-center justify-between gap-2 text-xs text-subtle">
                  <span>Need author or date-range filters for chats?</span>
                  <Button
                    variant="ghost"
                    size="xs"
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenHistorySearch();
                    }}
                  >
                    Filter conversations
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>

        <footer className="border-t border-border px-4 py-2 flex items-center justify-between text-xs text-subtle shrink-0">
          <span>↑↓ select · Enter open · Esc close</span>
          <span>Type &gt; for quick actions</span>
        </footer>
      </div>
    </Overlay>
  );
}
