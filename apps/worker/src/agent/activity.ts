import type { PublicActivityType } from '@otis/contracts';
import { holderGuardSql, type TurnContext } from '../actor/dispatch.js';
import { liveChatBus } from '../chat/liveBus.js';

export interface ActivityInsertDescriptor {
  id: string;
  key: string;
  type: PublicActivityType;
  payload: unknown;
  now: string;
}

/**
 * Builds the atomic UPDATE chats + INSERT run_activity RETURNING cursor pair
 * for one activity event so callers can fold it into a larger db.batch.
 */
export function buildPublishActivityStatements(
  ctx: TurnContext,
  key: string,
  type: PublicActivityType,
  payload: unknown,
  now = new Date().toISOString(),
): { descriptor: ActivityInsertDescriptor; statements: [D1PreparedStatement, D1PreparedStatement] } {
  const id = `act_${ctx.runId}_${key}`;
  const hasGuard = Boolean(ctx.attemptId && ctx.fence !== undefined);
  const guardSql = hasGuard ? ` AND EXISTS ${holderGuardSql()}` : '';
  const guardBindings = hasGuard
    ? [ctx.runId, ctx.attemptId!, ctx.fence!, ctx.fence!, ctx.attemptId!, ctx.attemptId!, now]
    : [];
  return {
    descriptor: { id, key, type, payload, now },
    statements: [
      ctx.db.prepare(
        `UPDATE chats SET activity_cursor = activity_cursor + 1, last_activity_at = ?, updated_at = ? WHERE id = ? AND workspace_id = ? AND NOT EXISTS (SELECT 1 FROM run_activity WHERE id = ? AND workspace_id = ?)${guardSql}`,
      ).bind(now, now, ctx.chatId, ctx.workspaceId, id, ctx.workspaceId, ...guardBindings),
      ctx.db.prepare(
        `INSERT INTO run_activity (id, workspace_id, chat_id, run_id, cursor, type, payload_json, created_at)
         SELECT ?, ?, ?, ?, activity_cursor, ?, ?, ? FROM chats WHERE id = ? AND workspace_id = ? AND NOT EXISTS (SELECT 1 FROM run_activity WHERE id = ? AND workspace_id = ?)${guardSql}
         RETURNING cursor`,
      ).bind(id, ctx.workspaceId, ctx.chatId, ctx.runId, type, JSON.stringify(payload), now, ctx.chatId, ctx.workspaceId, id, ctx.workspaceId, ...guardBindings),
    ],
  };
}

/** Broadcasts a committed activity row from its RETURNING cursor result. */
export function broadcastCommittedActivity(
  ctx: TurnContext,
  descriptor: ActivityInsertDescriptor,
  insertResult: D1Result | undefined,
): void {
  const rows = ((insertResult as unknown as { results?: Array<{ cursor: number }> } | undefined)?.results) ?? [];
  if (rows.length === 0) return;
  const committedCursor = Number(rows[0]!.cursor);
  liveChatBus.broadcast(ctx.workspaceId, ctx.chatId, {
    name: 'activity',
    id: committedCursor,
    data: {
      schema_version: 1,
      id: descriptor.id,
      cursor: committedCursor,
      workspace_id: ctx.workspaceId,
      chat_id: ctx.chatId,
      run_id: ctx.runId,
      created_at: descriptor.now,
      type: descriptor.type,
      payload: descriptor.payload,
    },
  });
}

/** Public activity is durable and broadcast immediately to in-memory listeners. */
export async function publishAgentActivity(
  ctx: TurnContext,
  key: string,
  type: PublicActivityType,
  payload: unknown,
): Promise<void> {
  if (!ctx.chatId) return;
  // A stopped turn's late frames never reach D1: Stop aborts the turn signal,
  // and any frame after it is stale by definition. Silent refusal keeps a
  // cosmetic write from failing the turn that already moved on.
  if (ctx.signal?.aborted) return;
  const { descriptor, statements } = buildPublishActivityStatements(ctx, key, type, payload);
  const [, inserted] = await ctx.db.batch(statements);
  broadcastCommittedActivity(ctx, descriptor, inserted);
}

/**
 * Publishes multiple activity records in ONE D1 batch (e.g. draining all
 * text_chunk rows when a provider stream closes), avoiding N roundtrips.
 */
export async function publishAgentActivityBatch(
  ctx: TurnContext,
  items: Array<{ key: string; type: PublicActivityType; payload: unknown }>,
): Promise<void> {
  if (!ctx.chatId || items.length === 0 || ctx.signal?.aborted) return;
  if (items.length === 1) {
    await publishAgentActivity(ctx, items[0]!.key, items[0]!.type, items[0]!.payload);
    return;
  }
  const now = new Date().toISOString();
  const built = items.map((item) => buildPublishActivityStatements(ctx, item.key, item.type, item.payload, now));
  const statements = built.flatMap((entry) => entry.statements);
  const results = await ctx.db.batch(statements);
  built.forEach((entry, index) => {
    broadcastCommittedActivity(ctx, entry.descriptor, results[index * 2 + 1]);
  });
}

