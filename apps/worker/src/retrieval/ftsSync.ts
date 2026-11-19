/**
 * @otis/worker/retrieval/ftsSync
 *
 * Synchronizes non-memory, non-message R19 sources into `retrieval_extra_fts`.
 * Memories already sync to `memory_entries_fts`; messages sync to `chat_message_fts`.
 */

import { EXTRA_FTS_SOURCE_KINDS, ftsScopeToken, retrievalSourceKey, type RetrievalSourceKind } from './profile.js';

export function syncSourceExtraFtsStatements(
  db: D1Database,
  params: {
    workspaceId: string;
    sourceKind: RetrievalSourceKind;
    sourceId: string;
    title: string | null;
    body: string;
    eligible: boolean;
  },
): D1PreparedStatement[] {
  if (!EXTRA_FTS_SOURCE_KINDS.has(params.sourceKind)) {
    return [];
  }
  const scopeToken = ftsScopeToken(params.workspaceId);
  const sourceKey = retrievalSourceKey(params.sourceKind, params.sourceId);

  const stmts: D1PreparedStatement[] = [
    db
      .prepare(`DELETE FROM retrieval_extra_fts WHERE scope_token = ? AND source_key = ?`)
      .bind(scopeToken, sourceKey),
  ];

  if (params.eligible && params.body.trim().length > 0) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO retrieval_extra_fts (scope_token, source_key, title, body)
           VALUES (?, ?, ?, ?)`,
        )
        .bind(scopeToken, sourceKey, params.title ?? '', params.body),
    );
  }
  return stmts;
}
