import { useState } from 'react';
import type { TodayBriefItemDTO } from '@otis/contracts';
import { toast } from 'sonner';
import { api } from '../api/client.js';
import { CheckIcon, ClockIcon, CloseIcon, ExternalLinkIcon, MessageIcon } from './icons.js';
import { Overlay } from './Overlay.js';
import { Button } from './ui/button.js';

export interface TodayBriefDrawerProps {
  workspaceId: string;
  items: TodayBriefItemDTO[];
  fallbackText?: string | null;
  onClose: () => void;
  onOpenClient?: (entityId: string) => void;
  onDraftFollowUp?: (prompt: string) => void;
  onInspectAction?: (actionId: string) => void;
}

function nextMorningIso(daysAhead: number): string {
  const target = new Date(Date.now() + daysAhead * 86_400_000);
  target.setHours(9, 0, 0, 0);
  return target.toISOString();
}

function nextMondayIso(): string {
  const now = new Date();
  const day = now.getDay();
  const diff = ((8 - day) % 7) || 7;
  return nextMorningIso(diff);
}

/**
 * Interactive Focus Brief for `/today` (max 5 deterministic items).
 * Every Done / Snooze mutation executes through the authoritative ledger
 * and exposes Undo immediately rather than leaving `/today` as a dead modal.
 */
export function TodayBriefDrawer({
  workspaceId,
  items,
  fallbackText,
  onClose,
  onOpenClient,
  onDraftFollowUp,
  onInspectAction,
}: TodayBriefDrawerProps) {
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [handled, setHandled] = useState<Record<number, { label: string; actionId?: string }>>({});

  const runTaskAction = async (
    item: TodayBriefItemDTO,
    action: 'done' | 'snooze',
    snoozeUntil?: string,
    doneLabel?: string,
  ) => {
    if (!item.task_id || busyKey) return;
    const key = `${item.position}:${action}`;
    setBusyKey(key);
    try {
      const result = await api.taskQuickAction(workspaceId, item.task_id, {
        action,
        ...(snoozeUntil ? { snooze_until: snoozeUntil } : {}),
        operation_id: crypto.randomUUID(),
      });
      const actionId = result.action_id;
      setHandled((prev) => ({
        ...prev,
        [item.position]: { label: doneLabel ?? (action === 'done' ? 'Done' : 'Snoozed'), actionId },
      }));
      toast(result.summary ?? (action === 'done' ? 'Marked done' : 'Snoozed'), actionId && onInspectAction
        ? {
            action: {
              label: 'Undo',
              onClick: () => {
                onClose();
                onInspectAction(actionId);
              },
            },
          }
        : undefined);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not update this item.');
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <Overlay label="Today’s focus" className="otis-overlay--dialog otis-overlay--wide" onClose={onClose}>
      <div className="otis-dialog-card otis-dialog-card--wide flex flex-col">
        <header className="otis-dialog-card__header">
          <div>
            <h2 className="text-base font-medium">Today’s focus</h2>
            <p className="text-xs text-muted-foreground">
              Deterministic due promises, tasks, and stale warm leads.
            </p>
          </div>
          <Button variant="ghost" size="icon" type="button" className="otis-iconbutton" aria-label="Close" onClick={onClose}>
            <CloseIcon />
          </Button>
        </header>

        <div className="otis-dialog-card__body space-y-3 overflow-y-auto">
          {items.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {fallbackText || 'You have no due work right now.'}
            </p>
          ) : (
            <ol className="space-y-3">
              {items.map((item) => {
                const state = handled[item.position];
                const isBusy = busyKey?.startsWith(`${item.position}:`) ?? false;
                return (
                  <li
                    key={`${item.position}-${item.task_id ?? item.entity_id ?? item.title}`}
                    className="rounded-lg border border-border bg-card p-3 space-y-2"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 space-y-1">
                        <p className={`text-sm font-medium text-foreground ${state ? 'line-through text-muted-foreground' : ''}`}>
                          {item.position}. {item.title}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {item.reason}
                          {item.due_date ? ` · ${item.due_date}` : ''}
                          {item.entity_name && !item.title.includes(item.entity_name) ? ` · ${item.entity_name}` : ''}
                        </p>
                      </div>
                      {state && (
                        <span className="rounded-md bg-accent px-2 py-1 text-xs text-success shrink-0">
                          {state.label}
                        </span>
                      )}
                    </div>

                    {!state && (
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        {item.task_id && (
                          <>
                            <Button
                              variant="outline"
                              size="xs"
                              type="button"
                              disabled={Boolean(busyKey)}
                              onClick={() => void runTaskAction(item, 'done', undefined, 'Done')}
                            >
                              <CheckIcon size={14} />
                              <span>{isBusy && busyKey?.endsWith(':done') ? 'Saving…' : 'Done'}</span>
                            </Button>
                            <Button
                              variant="ghost"
                              size="xs"
                              type="button"
                              disabled={Boolean(busyKey)}
                              onClick={() => void runTaskAction(item, 'snooze', nextMorningIso(1), 'Snoozed to tomorrow')}
                            >
                              <ClockIcon />
                              <span>Tomorrow</span>
                            </Button>
                            <Button
                              variant="ghost"
                              size="xs"
                              type="button"
                              disabled={Boolean(busyKey)}
                              onClick={() => void runTaskAction(item, 'snooze', nextMondayIso(), 'Snoozed to Monday')}
                            >
                              <span>Next Mon</span>
                            </Button>
                          </>
                        )}
                        {onDraftFollowUp && (
                          <Button
                            variant="ghost"
                            size="xs"
                            type="button"
                            onClick={() => {
                              const subject = item.entity_name || item.title;
                              onClose();
                              onDraftFollowUp(`Draft a concise follow-up message for ${subject} about: ${item.title}`);
                            }}
                          >
                            <MessageIcon />
                            <span>Draft</span>
                          </Button>
                        )}
                        {item.entity_id && onOpenClient && (
                          <Button
                            variant="ghost"
                            size="xs"
                            type="button"
                            onClick={() => {
                              onClose();
                              onOpenClient(item.entity_id!);
                            }}
                          >
                            <ExternalLinkIcon />
                            <span>Open client</span>
                          </Button>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ol>
          )}
        </div>

        <footer className="otis-dialog-card__footer">
          <Button variant="outline" size="sm" type="button" onClick={onClose}>
            Close
          </Button>
        </footer>
      </div>
    </Overlay>
  );
}
