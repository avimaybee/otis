import { useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Drawer } from 'vaul';
import type { Chat } from '@otis/contracts';
import { dayKeyInZone } from '../i18n/format.js';
import {
  CloseIcon,
  ComposeIcon,
  MoreVerticalIcon,
  PinIcon,
  SearchIcon,
  SettingsIcon,
  TableIcon,
  TelegramIcon,
} from './icons.js';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from './ui/dropdown-menu.js';
import { ChoiceSelect } from './ui/select.js';
import { Button } from './ui/button.js';
import { Input } from './ui/input.js';
import { useOverlayHistory } from './overlay-history.js';

export interface HistoryNavProps {
  userId?: string;
  workspaceName: string;
  workspaces: { id: string; name: string }[];
  workspaceId: string;
  ownChats: Chat[];
  teamChats: Chat[];
  activeChatId: string | null;
  variant: 'sidebar' | 'drawer';
  /** Controlled drawer state; the Vaul drawer stays mounted so its graceful
      close lifecycle (focus return, exit) runs instead of an abrupt unmount. */
  open?: boolean;
  members?: Record<string, string>;
  loading?: boolean;
  isRecordsActive?: boolean;
  onSelectChat: (chatId: string) => void;
  onNewChat: () => void;
  onOpenRecords?: () => void;
  onSwitchWorkspace: (workspaceId: string) => void;
  onOpenSettings: () => void;
  onOpenSearch?: () => void;
  onClose?: () => void;
  onLoadMore?: () => void;
  hasMore?: boolean;
  onRenameChat?: (chatId: string, currentTitle: string) => void;
  onDeleteChat?: (chatId: string, currentTitle: string) => void;
  onCreateWorkspace?: () => void;
}

const MAX_PINNED_CHATS = 5;

function pinStorageKey(workspaceId: string, userId?: string): string {
  return `otis:pinned-chats:${userId ?? 'anon'}:${workspaceId}`;
}

function readPinnedIds(workspaceId: string, userId?: string): string[] {
  try {
    const raw = localStorage.getItem(pinStorageKey(workspaceId, userId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string').slice(0, MAX_PINNED_CHATS) : [];
  } catch {
    return [];
  }
}

function writePinnedIds(workspaceId: string, userId: string | undefined, ids: string[]): void {
  try {
    localStorage.setItem(pinStorageKey(workspaceId, userId), JSON.stringify(ids.slice(0, MAX_PINNED_CHATS)));
  } catch {
    // Ignore storage quota / private browsing errors.
  }
}

function displayChatTitle(chat: Chat): { label: string; isTelegram: boolean } {
  const raw = (chat.title || 'Untitled conversation').trim();
  const hasPrefix = /^Telegram\s*·\s*/i.test(raw);
  const isTelegram = chat.channel === 'telegram' || hasPrefix;
  const cleaned = hasPrefix ? raw.replace(/^Telegram\s*·\s*/i, '').trim() || 'Telegram' : raw;
  return { label: cleaned, isTelegram };
}

function bucketLabel(iso: string, todayKey: string, yesterdayKey: string, weekFloorMs: number): 'Today' | 'Yesterday' | 'Previous 7 days' | 'Older' {
  const key = dayKeyInZone(iso);
  if (key && key === todayKey) return 'Today';
  if (key && key === yesterdayKey) return 'Yesterday';
  const ms = Date.parse(iso);
  if (Number.isFinite(ms) && ms >= weekFloorMs) return 'Previous 7 days';
  return 'Older';
}

export function HistoryNav(props: HistoryNavProps) {
  const id = useId();
  const closeButton = useRef<HTMLButtonElement>(null);
  const isDrawer = props.variant === 'drawer';
  const [filterText, setFilterText] = useState('');
  const [pinnedIds, setPinnedIds] = useState<string[]>(() => readPinnedIds(props.workspaceId, props.userId));

  useEffect(() => {
    setPinnedIds(readPinnedIds(props.workspaceId, props.userId));
    setFilterText('');
  }, [props.workspaceId, props.userId]);

  const togglePin = (chatId: string) => {
    setPinnedIds((prev) => {
      const next = prev.includes(chatId)
        ? prev.filter((item) => item !== chatId)
        : [chatId, ...prev].slice(0, MAX_PINNED_CHATS);
      writePinnedIds(props.workspaceId, props.userId, next);
      return next;
    });
  };

  // Defensively filter team chats so the acting user's own chats never leak into the team list
  const filteredTeamChats = useMemo(() => {
    return props.teamChats.filter((chat) => !props.userId || chat.author_user_id !== props.userId);
  }, [props.teamChats, props.userId]);

  const needle = filterText.trim().toLowerCase();
  const visibleOwnChats = useMemo(() => {
    if (!needle) return props.ownChats;
    return props.ownChats.filter((chat) => (chat.title || '').toLowerCase().includes(needle));
  }, [props.ownChats, needle]);

  const visibleTeamChats = useMemo(() => {
    if (!needle) return filteredTeamChats;
    return filteredTeamChats.filter((chat) => {
      const authorName = (chat.author_display_name ?? props.members?.[chat.author_user_id] ?? '').toLowerCase();
      return (chat.title || '').toLowerCase().includes(needle) || authorName.includes(needle);
    });
  }, [filteredTeamChats, needle, props.members]);

  const showQuickFilter = props.ownChats.length + filteredTeamChats.length > 12;

  const groupedOwnChats = useMemo(() => {
    const pinnedSet = new Set(pinnedIds);
    const pinned = visibleOwnChats.filter((chat) => pinnedSet.has(chat.id));
    const unpinned = visibleOwnChats.filter((chat) => !pinnedSet.has(chat.id));

    const now = Date.now();
    const todayKey = dayKeyInZone(new Date(now).toISOString());
    const yesterdayKey = dayKeyInZone(new Date(now - 86_400_000).toISOString());
    const weekFloorMs = now - 7 * 86_400_000;

    const groups: Array<{ label: string; chats: Chat[] }> = [];
    if (pinned.length > 0) groups.push({ label: 'Pinned', chats: pinned });

    // Only show recency buckets when there are multiple days of history to separate.
    const bucketOrder: Array<'Today' | 'Yesterday' | 'Previous 7 days' | 'Older'> = [
      'Today',
      'Yesterday',
      'Previous 7 days',
      'Older',
    ];
    const byBucket = new Map<string, Chat[]>();
    for (const chat of unpinned) {
      const label = bucketLabel(chat.last_activity_at || chat.updated_at || chat.created_at, todayKey, yesterdayKey, weekFloorMs);
      const list = byBucket.get(label) ?? [];
      list.push(chat);
      byBucket.set(label, list);
    }
    const nonEmptyBuckets = bucketOrder.filter((label) => (byBucket.get(label)?.length ?? 0) > 0);
    if (nonEmptyBuckets.length <= 1 && pinned.length === 0) {
      return [{ label: 'Your chats', chats: unpinned }];
    }
    for (const label of nonEmptyBuckets) {
      groups.push({ label, chats: byBucket.get(label)! });
    }
    return groups;
  }, [visibleOwnChats, pinnedIds]);

  const primaryName = props.userId && props.members?.[props.userId] ? props.members[props.userId] : undefined;
  const displayName = primaryName || 'Account';
  const avatarInitial = (primaryName || 'O').charAt(0).toUpperCase();

  const rows = (chats: Chat[], team: boolean) =>
    chats.map((chat) => {
      const { label, isTelegram } = displayChatTitle(chat);
      const isPinned = !team && pinnedIds.includes(chat.id);
      return (
        <div key={chat.id} className="relative flex items-center group w-full">
          <button
            type="button"
            className="otis-nav__row pr-8"
            aria-current={chat.id === props.activeChatId ? 'page' : undefined}
            title={chat.title || 'Untitled conversation'}
            onClick={() => {
              if (isDrawer) props.onClose?.();
              props.onSelectChat(chat.id);
            }}
          >
            <span className="flex items-center gap-1 min-w-0 flex-1">
              {chat.has_pending_question && (
                <span
                  className="size-1.5 rounded-full bg-warning shrink-0"
                  title="Waiting for your answer"
                  aria-label="Waiting for your answer"
                />
              )}
              {!chat.has_pending_question && chat.has_active_run && (
                <span
                  className="size-1.5 rounded-full bg-highlight shrink-0"
                  title="Otis is working"
                  aria-label="Otis is working"
                />
              )}
              {isTelegram && (
                <span className="text-subtle shrink-0" title="Telegram conversation">
                  <TelegramIcon />
                </span>
              )}
              <span className="otis-nav__label text-nav">{label}</span>
            </span>
            {team && (
              <span className="otis-nav__author text-xs">
                {chat.author_display_name ?? props.members?.[chat.author_user_id] ?? 'Teammate'}
              </span>
            )}
          </button>
          {!team && (
            <div
              className={`absolute right-2 ${
                isDrawer ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100'
              } transition-opacity`}
            >
              <DropdownMenu modal={false}>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    type="button"
                    className="otis-nav__options-btn size-8 p-0 text-muted-foreground hover:text-foreground"
                    aria-label={`Options for ${chat.title || 'conversation'}`}
                  >
                    <MoreVerticalIcon />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" side="bottom">
                  <DropdownMenuItem onSelect={() => togglePin(chat.id)}>
                    <PinIcon />
                    <span>{isPinned ? 'Unpin' : 'Pin to top'}</span>
                  </DropdownMenuItem>
                  {props.onRenameChat && (
                    <DropdownMenuItem onSelect={() => props.onRenameChat!(chat.id, chat.title)}>
                      Rename
                    </DropdownMenuItem>
                  )}
                  {props.onDeleteChat && (
                    <DropdownMenuItem
                      className="text-destructive focus:text-destructive"
                      onSelect={() => props.onDeleteChat!(chat.id, chat.title)}
                    >
                      Delete
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          )}
        </div>
      );
    });

  const content = (
    <nav className={isDrawer ? 'otis-drawer__nav' : 'otis-sidebar'} aria-label="History">
      <div className="otis-nav__brand">
        <span className="text-base">Otis</span>
        <div className="flex items-center gap-1">
          {props.onOpenSearch && (
            <Button
              variant="ghost"
              size="icon"
              className="otis-iconbutton"
              type="button"
              aria-label="Search"
              title="Search & commands (Ctrl+K)"
              onClick={() => {
                if (isDrawer) props.onClose?.();
                props.onOpenSearch?.();
              }}
            >
              <SearchIcon />
            </Button>
          )}
          {isDrawer && (
            <Button
              ref={closeButton}
              variant="ghost"
              size="icon"
              className="otis-iconbutton"
              type="button"
              aria-label="Close history"
              onClick={props.onClose}
            >
              <CloseIcon />
            </Button>
          )}
        </div>
      </div>

      <Button
        variant="ghost"
        className="otis-nav__action justify-start text-sm"
        type="button"
        onClick={() => {
          if (isDrawer) props.onClose?.();
          props.onNewChat();
        }}
      >
        <ComposeIcon />
        <span>New chat</span>
      </Button>

      {props.onOpenRecords && (
        <Button
          variant="ghost"
          className="otis-nav__action justify-start text-sm"
          type="button"
          aria-current={props.isRecordsActive ? 'page' : undefined}
          onClick={() => {
            if (isDrawer) props.onClose?.();
            props.onOpenRecords?.();
          }}
        >
          <TableIcon />
          <span>Your information</span>
        </Button>
      )}

      <label className="otis-visually-hidden" htmlFor={`${id}-workspace`}>
        Workspace
      </label>
      <div className="flex items-center justify-between px-4 pb-1">
        {props.workspaces.length > 1 ? (
          <ChoiceSelect
            id={`${id}-workspace`}
            label="Workspace"
            className="otis-nav__workspace flex-1 mr-2"
            value={props.workspaceId}
            options={props.workspaces.map((workspace) => ({ value: workspace.id, label: workspace.name }))}
            onChange={props.onSwitchWorkspace}
          />
        ) : (
          <p className="otis-nav__workspace-label text-sm flex-1 m-0 p-0 text-muted-foreground">
            {props.workspaceName}
          </p>
        )}
        {props.onCreateWorkspace && (
          <Button
            variant="ghost"
            size="sm"
            type="button"
            className="text-xs text-muted-foreground hover:text-foreground h-6 px-2 shrink-0"
            title="Create workspace"
            aria-label="Create workspace"
            onClick={props.onCreateWorkspace}
          >
            + New
          </Button>
        )}
      </div>

      {showQuickFilter && (
        <div className="px-4 py-1">
          <Input
            type="search"
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
            placeholder="Filter chats…"
            aria-label="Filter conversations"
            className="h-7 text-xs"
          />
        </div>
      )}

      <div className="otis-nav__history" aria-busy={props.loading}>
        {visibleOwnChats.length === 0 ? (
          <>
            <p className="otis-nav__heading text-xs">Your chats</p>
            <p className="otis-nav__empty text-sm">
              {props.loading
                ? 'Loading conversations…'
                : needle
                  ? 'No matching chats'
                  : 'No conversations yet'}
            </p>
          </>
        ) : (
          groupedOwnChats.map((group) => (
            <div key={group.label}>
              <p className="otis-nav__heading text-xs">{group.label}</p>
              {rows(group.chats, false)}
            </div>
          ))
        )}
        {visibleTeamChats.length > 0 && (
          <>
            <p className="otis-nav__heading text-xs">Team chats</p>
            {rows(visibleTeamChats, true)}
          </>
        )}
        {props.hasMore && !needle && (
          <Button
            variant="ghost"
            className="otis-nav__row w-full justify-start text-sm"
            type="button"
            onClick={props.onLoadMore}
          >
            Load more conversations
          </Button>
        )}
      </div>

      <div className="otis-nav__footer">
        <div className="flex items-center justify-between px-4 py-2">
          <div className="flex items-center gap-2 min-w-0">
            <span
              className="size-7 rounded-full bg-accent text-foreground flex items-center justify-center font-medium text-xs shrink-0"
              aria-hidden="true"
            >
              {avatarInitial}
            </span>
            <div className="flex flex-col min-w-0 leading-tight">
              <span className="text-sm font-medium text-foreground truncate">{displayName}</span>
              <span className="text-xs text-muted-foreground truncate">{props.workspaceName}</span>
            </div>
          </div>
          <Button
            variant="ghost"
            size="sm"
            type="button"
            className="text-xs text-muted-foreground hover:text-foreground h-7 px-2 shrink-0 flex items-center gap-1 rounded-md"
            onClick={() => {
              if (isDrawer) props.onClose?.();
              props.onOpenSettings();
            }}
          >
            <SettingsIcon size={14} />
            <span>Settings</span>
          </Button>
        </div>
      </div>
    </nav>
  );

  return isDrawer ? (
    <HistoryDrawer open={props.open ?? false} onClose={() => props.onClose?.()} initialFocus={closeButton}>
      {content}
    </HistoryDrawer>
  ) : (
    content
  );
}

/**
 * Mobile history drawer on the Vaul primitive with the approved drawer
 * recipe. Focus trap, Escape, backdrop/slide dismissal and return focus
 * come from the shared Vaul/Radix behavior; Back handling and marker
 * ownership come from the single shared overlay-history hook also used by
 * Overlay dialogs. No parallel native-dialog drawer beside it.
 */
function HistoryDrawer({
  open,
  onClose,
  initialFocus,
  children,
}: {
  open: boolean;
  onClose: () => void;
  initialFocus?: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  useOverlayHistory('History', open, onClose);
  const previousRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  useEffect(() => {
    if (open) {
      previousRef.current = document.activeElement as HTMLElement | null;
      wasOpenRef.current = true;
      return;
    }
    if (wasOpenRef.current) {
      wasOpenRef.current = false;
      const previous = previousRef.current;
      previousRef.current = null;
      try {
        previous?.focus?.();
      } catch {
        /* Focus return is best-effort. */
      }
    }
  }, [open]);
  return (
    <Drawer.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      modal
      direction="left"
    >
      <Drawer.Portal>
        <Drawer.Overlay className="otis-drawer-scrim" />
        <Drawer.Content
          className="otis-drawer"
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            if (initialFocus?.current) {
              event.preventDefault();
              initialFocus.current.focus();
            }
          }}
        >
          <Drawer.Title className="otis-visually-hidden">History</Drawer.Title>
          {children}
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
}
