import { useCallback, useEffect, useState } from 'react';
import type { WorkspaceMemoryItem } from '@otis/contracts';
import { toast } from 'sonner';
import { api } from '../api/client.js';
import { formatRelativeDateTime } from '../i18n/format.js';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from './ui/sheet.js';
import { Button } from './ui/button.js';
import { Input } from './ui/input.js';
import { Textarea } from './ui/textarea.js';
import { ChoiceSelect } from './ui/select.js';
import { PencilIcon, PlusIcon, TrashIcon } from './icons.js';

export interface SavedMemorySheetProps {
  workspaceId: string;
  open: boolean;
  onClose: () => void;
  onOpenChat?: (chatId: string, messageId?: string | null) => void;
  onOpenClient?: (entityId: string) => void;
  onInspectAction?: (actionId: string) => void;
}

const SCOPE_LABELS: Record<WorkspaceMemoryItem['scope'], string> = {
  workspace: 'Workspace',
  entity: 'Client',
  member_in_workspace: 'Personal',
};

const CATEGORY_LABELS: Record<string, string> = {
  communication_preference: 'Communication preference',
  relationship_context: 'Relationship context',
  workflow_context: 'Workflow rule',
  other_context: 'Note',
};

/**
 * Transparent Saved Memory & Preferences viewer:
 * Lets members inspect, search, add, revise (supersede), and forget active
 * workspace/client/personal memory entries via authoritative ledger commands.
 */
export function SavedMemorySheet({
  workspaceId,
  open,
  onClose,
  onOpenChat,
  onOpenClient,
  onInspectAction,
}: SavedMemorySheetProps) {
  const [scopeFilter, setScopeFilter] = useState<'all' | 'workspace' | 'entity' | 'member_in_workspace'>('all');
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<WorkspaceMemoryItem[]>([]);
  const [revision, setRevision] = useState<number>(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);

  const [adding, setAdding] = useState(false);
  const [newScope, setNewScope] = useState<'workspace' | 'member_in_workspace'>('workspace');
  const [newCategory, setNewCategory] = useState('workflow_context');
  const [newContent, setNewContent] = useState('');

  const [editingItem, setEditingItem] = useState<WorkspaceMemoryItem | null>(null);
  const [editDraft, setEditDraft] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await api.listWorkspaceMemory(workspaceId, {
        ...(scopeFilter !== 'all' ? { scope: scopeFilter } : {}),
        ...(query.trim() ? { q: query.trim() } : {}),
      });
      setItems(res.items);
      setRevision(res.as_of_business_revision);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load saved memory.');
    } finally {
      setLoading(false);
    }
  }, [workspaceId, scopeFilter, query]);

  useEffect(() => {
    if (!open) return;
    void load();
  }, [open, load]);

  const handleAdd = async () => {
    const trimmed = newContent.trim();
    if (!trimmed || busyId) return;
    setBusyId('add');
    try {
      const res = await api.workspaceMemoryAction(workspaceId, {
        command: 'remember_context',
        args: {
          scope: newScope,
          category: newCategory,
          content: trimmed,
          provenance: 'stated',
        },
        expected_revision: revision,
      });
      setNewContent('');
      setAdding(false);
      toast('Saved to memory', res.action_id && onInspectAction
        ? { action: { label: 'Undo', onClick: () => { onClose(); onInspectAction(res.action_id!); } } }
        : undefined);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not save memory.');
    } finally {
      setBusyId(null);
    }
  };

  const handleSaveEdit = async () => {
    if (!editingItem || !editDraft.trim() || busyId) return;
    setBusyId(editingItem.id);
    try {
      const res = await api.workspaceMemoryAction(workspaceId, {
        command: 'remember_context',
        args: {
          scope: editingItem.scope,
          ...(editingItem.subject_id ? { subject_id: editingItem.subject_id } : {}),
          category: editingItem.category,
          content: editDraft.trim(),
          provenance: 'stated',
          supersedes_memory_id: editingItem.id,
        },
        expected_revision: revision,
      });
      setEditingItem(null);
      toast('Memory updated', res.action_id && onInspectAction
        ? { action: { label: 'Undo', onClick: () => { onClose(); onInspectAction(res.action_id!); } } }
        : undefined);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not update memory.');
    } finally {
      setBusyId(null);
    }
  };

  const handleForget = async (item: WorkspaceMemoryItem) => {
    if (busyId) return;
    setBusyId(item.id);
    try {
      const res = await api.workspaceMemoryAction(workspaceId, {
        command: 'forget_memory',
        args: { memory_id: item.id, reason: 'Removed by member from Saved Memory' },
        expected_revision: revision,
      });
      toast('Forgotten from active memory', res.action_id && onInspectAction
        ? { action: { label: 'Undo', onClick: () => { onClose(); onInspectAction(res.action_id!); } } }
        : undefined);
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not forget memory.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Sheet open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <SheetContent className="w-full sm:max-w-xl overflow-y-auto bg-sidebar">
        <SheetHeader>
          <SheetTitle>Saved memory &amp; preferences</SheetTitle>
          <SheetDescription>
            Active facts, shorthand, and preferences Otis uses in this workspace. Edits and removals are undoable.
          </SheetDescription>
        </SheetHeader>

        <div className="p-4 space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <Input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter saved memory…"
              aria-label="Filter saved memory"
              className="flex-1 min-w-0 h-8 text-sm"
            />
            <Button variant="outline" size="sm" type="button" onClick={() => setAdding((v) => !v)}>
              <PlusIcon />
              <span>{adding ? 'Close' : 'Add note'}</span>
            </Button>
          </div>

          <div className="flex flex-wrap gap-2" role="tablist" aria-label="Memory scope">
            {(
              [
                ['all', 'All'],
                ['workspace', 'Workspace'],
                ['entity', 'Clients'],
                ['member_in_workspace', 'Personal'],
              ] as const
            ).map(([val, label]) => (
              <Button
                key={val}
                variant={scopeFilter === val ? 'default' : 'ghost'}
                size="xs"
                type="button"
                role="tab"
                aria-selected={scopeFilter === val}
                onClick={() => setScopeFilter(val)}
              >
                {label}
              </Button>
            ))}
          </div>

          {adding && (
            <div className="rounded-lg border border-border bg-card p-3 space-y-3">
              <div className="grid grid-cols-2 gap-2">
                <ChoiceSelect
                  label="Scope"
                  value={newScope}
                  onChange={(val) => setNewScope(val as 'workspace' | 'member_in_workspace')}
                  options={[
                    { value: 'workspace', label: 'Workspace (shared)' },
                    { value: 'member_in_workspace', label: 'Personal (only you)' },
                  ]}
                />
                <ChoiceSelect
                  label="Category"
                  value={newCategory}
                  onChange={setNewCategory}
                  options={[
                    { value: 'workflow_context', label: 'Workflow rule' },
                    { value: 'communication_preference', label: 'Communication style' },
                    { value: 'relationship_context', label: 'Relationship context' },
                    { value: 'other_context', label: 'General note' },
                  ]}
                />
              </div>
              <Textarea
                value={newContent}
                onChange={(e) => setNewContent(e.target.value)}
                placeholder="e.g. Always show prices in EUR + RON, or 'Zsolt' refers to Thirteen Auras."
                rows={3}
                aria-label="New memory note"
              />
              <div className="flex justify-end gap-2">
                <Button variant="ghost" size="xs" type="button" onClick={() => setAdding(false)}>
                  Cancel
                </Button>
                <Button size="xs" type="button" disabled={!newContent.trim() || Boolean(busyId)} onClick={() => void handleAdd()}>
                  {busyId === 'add' ? 'Saving…' : 'Save note'}
                </Button>
              </div>
            </div>
          )}

          {error && (
            <div role="alert" className="text-sm text-destructive flex items-center justify-between gap-2">
              <span>{error}</span>
              <Button variant="outline" size="xs" type="button" onClick={() => void load()}>
                Retry
              </Button>
            </div>
          )}

          {loading ? (
            <p role="status" className="text-sm text-muted-foreground">Loading saved memory…</p>
          ) : items.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No active memory notes match this filter yet.
            </p>
          ) : (
            <ul className="space-y-3">
              {items.map((item) => {
                const isEditing = editingItem?.id === item.id;
                return (
                  <li key={item.id} className="rounded-lg border border-border bg-card p-3 space-y-2">
                    <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                      <div className="flex flex-wrap items-center gap-2 min-w-0">
                        <span className="rounded-sm bg-muted px-2 py-1 text-foreground">
                          {SCOPE_LABELS[item.scope]}
                        </span>
                        {item.scope === 'entity' && item.subject_id && item.subject_name && (
                          <button
                            type="button"
                            className="text-foreground underline-offset-4 hover:underline truncate"
                            onClick={() => {
                              onClose();
                              onOpenClient?.(item.subject_id!);
                            }}
                          >
                            {item.subject_name}
                          </button>
                        )}
                        <span>{CATEGORY_LABELS[item.category] ?? item.category}</span>
                        {item.provenance === 'inferred' && <span className="text-subtle">· inferred</span>}
                      </div>
                      <span className="text-subtle shrink-0">{formatRelativeDateTime(item.observed_at)}</span>
                    </div>

                    {isEditing ? (
                      <div className="space-y-2">
                        <Textarea
                          value={editDraft}
                          onChange={(e) => setEditDraft(e.target.value)}
                          rows={3}
                          aria-label="Edit memory note"
                        />
                        <div className="flex justify-end gap-2">
                          <Button variant="ghost" size="xs" type="button" onClick={() => setEditingItem(null)}>
                            Cancel
                          </Button>
                          <Button size="xs" type="button" disabled={!editDraft.trim() || Boolean(busyId)} onClick={() => void handleSaveEdit()}>
                            {busyId === item.id ? 'Saving…' : 'Save update'}
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <p className="text-sm text-foreground break-words whitespace-pre-wrap">{item.content}</p>
                    )}

                    {!isEditing && (
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs text-subtle">
                        <div className="flex items-center gap-2">
                          <span>{item.author_name ?? 'Member'}</span>
                          {item.source_chat_id && onOpenChat && (
                            <button
                              type="button"
                              className="text-muted-foreground underline-offset-4 hover:underline"
                              onClick={() => {
                                onClose();
                                onOpenChat(item.source_chat_id!, item.source_message_id);
                              }}
                            >
                              View source chat
                            </button>
                          )}
                        </div>
                        <div className="flex items-center gap-1">
                          <Button
                            variant="ghost"
                            size="xs"
                            type="button"
                            disabled={Boolean(busyId)}
                            onClick={() => {
                              setEditingItem(item);
                              setEditDraft(item.content);
                            }}
                          >
                            <PencilIcon size={14} />
                            <span>Edit</span>
                          </Button>
                          <Button
                            variant="ghost"
                            size="xs"
                            type="button"
                            className="text-muted-foreground hover:text-destructive"
                            disabled={Boolean(busyId)}
                            onClick={() => void handleForget(item)}
                          >
                            <TrashIcon size={14} />
                            <span>Forget</span>
                          </Button>
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
