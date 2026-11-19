/**
 * In-memory pub/sub live event bus for real-time token and activity streaming.
 *
 * Eliminates periodic D1 polling: active streaming responses (SSE and WebSockets)
 * receive events directly in RAM as the agent generates them.
 */

import type {
  RecordsPresenceEntry,
  RecordsStreamChangeEvent,
  RecordsStreamPresenceEvent,
  StreamEventName,
} from '@otis/contracts';

export interface ChatStreamEvent {
  name: StreamEventName;
  data: unknown;
  id?: number;
}

export type ChatEventListener = (event: ChatStreamEvent) => void;
export type ChatCatchUpListener = () => void;
export type RecordsChangeListener = (event: RecordsStreamChangeEvent) => void;
export type RecordsPresenceListener = (event: RecordsStreamPresenceEvent) => void;

const PRESENCE_TTL_MS = 35_000;

const MUTATING_RECORDS_TOOLS: ReadonlySet<string> = new Set([
  'create_entity',
  'rename_entity',
  'delete_entity',
  'merge_entities',
  'set_field',
  'set_fields',
  'change_contact',
  'log_event',
  'revise_interaction',
  'remove_interaction',
  'create_task',
  'update_task',
  'complete_task',
  'snooze_task',
  'record_draft',
  'mark_message_sent',
  'edit_records',
  'records_batch',
  'undo',
  'remember_fact',
  'forget_fact',
  'set_reminder_rule',
]);

class LiveChatBus {
  private listeners = new Map<string, Set<ChatEventListener>>();
  private catchUpListeners = new Map<string, Set<ChatCatchUpListener>>();
  private recordsListeners = new Map<string, Set<RecordsChangeListener>>();
  private recordsPresenceListeners = new Map<string, Set<RecordsPresenceListener>>();
  private recordsPresence = new Map<string, Map<string, { entry: RecordsPresenceEntry; expiresAt: number }>>();

  subscribe(workspaceId: string, chatId: string, listener: ChatEventListener): () => void {
    const key = `${workspaceId}:${chatId}`;
    let set = this.listeners.get(key);
    if (!set) {
      set = new Set();
      this.listeners.set(key, set);
    }
    set.add(listener);

    return () => {
      const current = this.listeners.get(key);
      if (current) {
        current.delete(listener);
        if (current.size === 0) {
          this.listeners.delete(key);
        }
      }
    };
  }

  subscribeCatchUp(workspaceId: string, chatId: string, listener: ChatCatchUpListener): () => void {
    const key = `${workspaceId}:${chatId}`;
    let set = this.catchUpListeners.get(key);
    if (!set) {
      set = new Set();
      this.catchUpListeners.set(key, set);
    }
    set.add(listener);

    return () => {
      const current = this.catchUpListeners.get(key);
      if (current) {
        current.delete(listener);
        if (current.size === 0) {
          this.catchUpListeners.delete(key);
        }
      }
    };
  }

  subscribeRecords(workspaceId: string, listener: RecordsChangeListener): () => void {
    let set = this.recordsListeners.get(workspaceId);
    if (!set) {
      set = new Set();
      this.recordsListeners.set(workspaceId, set);
    }
    set.add(listener);

    return () => {
      const current = this.recordsListeners.get(workspaceId);
      if (current) {
        current.delete(listener);
        if (current.size === 0) {
          this.recordsListeners.delete(workspaceId);
        }
      }
    };
  }

  publishRecordsChange(workspaceId: string, event: RecordsStreamChangeEvent): void {
    const set = this.recordsListeners.get(workspaceId);
    if (!set) return;
    for (const listener of set) {
      try {
        listener(event);
      } catch {
        // Individual listener failures must not abort publication to others.
      }
    }
  }

  recordsListenerCount(workspaceId: string): number {
    return this.recordsListeners.get(workspaceId)?.size ?? 0;
  }

  subscribeRecordsPresence(workspaceId: string, listener: RecordsPresenceListener): () => void {
    let set = this.recordsPresenceListeners.get(workspaceId);
    if (!set) {
      set = new Set();
      this.recordsPresenceListeners.set(workspaceId, set);
    }
    set.add(listener);
    return () => {
      const current = this.recordsPresenceListeners.get(workspaceId);
      if (current) {
        current.delete(listener);
        if (current.size === 0) {
          this.recordsPresenceListeners.delete(workspaceId);
        }
      }
    };
  }

  getRecordsPresence(workspaceId: string): RecordsPresenceEntry[] {
    const map = this.recordsPresence.get(workspaceId);
    if (!map) return [];
    const now = Date.now();
    const peers: RecordsPresenceEntry[] = [];
    for (const [userId, rec] of map) {
      if (rec.expiresAt <= now) {
        map.delete(userId);
      } else {
        peers.push(rec.entry);
      }
    }
    if (map.size === 0) this.recordsPresence.delete(workspaceId);
    return peers;
  }

  updateRecordsPresence(workspaceId: string, entry: RecordsPresenceEntry): void {
    let map = this.recordsPresence.get(workspaceId);
    if (!map) {
      map = new Map();
      this.recordsPresence.set(workspaceId, map);
    }
    map.set(entry.user_id, { entry, expiresAt: Date.now() + PRESENCE_TTL_MS });
    this.broadcastPresence(workspaceId);
  }

  removeRecordsPresence(workspaceId: string, userId: string): void {
    const map = this.recordsPresence.get(workspaceId);
    if (!map || !map.has(userId)) return;
    map.delete(userId);
    if (map.size === 0) this.recordsPresence.delete(workspaceId);
    this.broadcastPresence(workspaceId);
  }

  private broadcastPresence(workspaceId: string): void {
    const set = this.recordsPresenceListeners.get(workspaceId);
    if (!set || set.size === 0) return;
    const event: RecordsStreamPresenceEvent = {
      workspace_id: workspaceId,
      peers: this.getRecordsPresence(workspaceId),
    };
    for (const listener of set) {
      try {
        listener(event);
      } catch {
        // Individual listener failures must not abort publication to others.
      }
    }
  }

  requestCatchUp(workspaceId: string, chatId: string): void {
    const set = this.catchUpListeners.get(`${workspaceId}:${chatId}`);
    if (!set) return;
    for (const listener of set) {
      try {
        listener();
      } catch {
        // Individual listener failures must not abort others.
      }
    }
  }

  broadcast(workspaceId: string, chatId: string, event: ChatStreamEvent): void {
    const key = `${workspaceId}:${chatId}`;
    const set = this.listeners.get(key);
    if (set) {
      for (const listener of set) {
        try {
          listener(event);
        } catch {
          // Individual listener failures must not abort publication to others.
        }
      }
    }

    if (this.recordsListeners.has(workspaceId) && event.name === 'activity' && event.data && typeof event.data === 'object') {
      const item = event.data as { type?: unknown; payload?: unknown; created_at?: unknown };
      const activityType = item.type;
      const payload = item.payload && typeof item.payload === 'object' ? (item.payload as Record<string, unknown>) : null;
      const isMutatingStep = activityType === 'step_finished'
        && payload?.['status'] === 'succeeded'
        && MUTATING_RECORDS_TOOLS.has(String(payload['tool_name'] ?? ''));
      const isActionChange = activityType === 'action_applied' || activityType === 'action_reverted';
      if (isMutatingStep || isActionChange) {
        this.publishRecordsChange(workspaceId, {
          workspace_id: workspaceId,
          revision: 0,
          source: isActionChange ? 'workspace_mutation' : 'agent',
          requires_refresh: true,
          occurred_at: typeof item.created_at === 'string' ? item.created_at : new Date().toISOString(),
        });
      }
    }
  }

  listenerCount(workspaceId: string, chatId: string): number {
    return this.listeners.get(`${workspaceId}:${chatId}`)?.size ?? 0;
  }
}

export const liveChatBus = new LiveChatBus();
