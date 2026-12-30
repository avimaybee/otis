/**
 * Duplicate Entity Detection Route
 * GET /api/workspaces/:workspaceId/duplicates[?entity_id=...]
 *
 * Prioritizes deterministic shared normalized phone/email contact evidence
 * ahead of fuzzy name similarity, without the old alphabetical first-100 cap.
 */

import { normalizeName, levenshteinDistance } from '@otis/ledger';
import type { Env } from '../index.js';
import { jsonError, jsonSuccess } from '../middleware/errors.js';
import { requireWorkspaceScope } from './scope.js';

interface EntitySummary {
  id: string;
  name: string;
  kind?: string | null;
  status?: string | null;
  company?: string | null;
}

export interface DuplicateCandidate {
  entity_a: EntitySummary;
  entity_b: EntitySummary;
  similarity: number;
  reason: string;
  evidence_kind?: 'phone' | 'email' | 'name';
}

export interface DuplicateScanResult {
  candidates: DuplicateCandidate[];
  total_candidates: number;
  scanned_entities: number;
  truncated: boolean;
}

const MAX_SCAN_ENTITIES = 500;

function normalizeContactValue(method: string, raw: string): string {
  if (method === 'email') return raw.trim().toLowerCase();
  const digits = raw.replace(/[^\d]/g, '');
  return digits.length >= 7 ? digits : '';
}

export async function findDuplicateCandidates(
  db: D1Database,
  workspaceId: string,
  options: { focusEntityId?: string | null; limit?: number } = {},
): Promise<DuplicateScanResult> {
  const focusEntityId = options.focusEntityId?.trim() || null;
  const maxReturned = Math.min(Math.max(1, options.limit ?? 25), 50);

  const [entitiesRes, contactsRes] = await db.batch([
    db.prepare(
      `SELECT id, name, kind, status,
              (SELECT value_text FROM entity_state s WHERE s.workspace_id = entities.workspace_id AND s.entity_id = entities.id AND s.field_name = 'company' AND s.state = 'clear') AS company
       FROM entities
       WHERE workspace_id = ?
         AND NOT EXISTS (
           SELECT 1 FROM entity_redirects redirect
           WHERE redirect.workspace_id = entities.workspace_id
             AND redirect.source_entity_id = entities.id
         )
       ORDER BY updated_at DESC, name ASC LIMIT ?`,
    ).bind(workspaceId, MAX_SCAN_ENTITIES + 1),
    db.prepare(
      `SELECT entity_id, method, comparison_key, value
       FROM entity_contacts
       WHERE workspace_id = ? AND state = 'active'`,
    ).bind(workspaceId),
  ]);

  const rawEntities = (entitiesRes?.results ?? []) as unknown as EntitySummary[];
  const contactRows = (contactsRes?.results ?? []) as unknown as Array<{
    entity_id: string;
    method: string;
    comparison_key: string | null;
    value: string;
  }>;
  const truncated = rawEntities.length > MAX_SCAN_ENTITIES;
  const ents = truncated ? rawEntities.slice(0, MAX_SCAN_ENTITIES) : rawEntities;
  const byId = new Map(ents.map((e) => [e.id, e]));

  // Ensure a specifically focused entity is included even on very large workspaces.
  if (focusEntityId && !byId.has(focusEntityId)) {
    const focused = await db.prepare(
      `SELECT id, name, kind, status,
              (SELECT value_text FROM entity_state s WHERE s.workspace_id = entities.workspace_id AND s.entity_id = entities.id AND s.field_name = 'company' AND s.state = 'clear') AS company
       FROM entities
       WHERE workspace_id = ? AND id = ?
         AND NOT EXISTS (
           SELECT 1 FROM entity_redirects redirect
           WHERE redirect.workspace_id = entities.workspace_id
             AND redirect.source_entity_id = entities.id
         )`,
    )
      .bind(workspaceId, focusEntityId)
      .first<EntitySummary>();
    if (focused) {
      ents.unshift(focused);
      byId.set(focused.id, focused);
    }
  }

  const pairMap = new Map<string, DuplicateCandidate>();
  const addCandidate = (a: EntitySummary, b: EntitySummary, similarity: number, reason: string, evidenceKind: 'phone' | 'email' | 'name') => {
    if (a.id === b.id) return;
    if (focusEntityId && a.id !== focusEntityId && b.id !== focusEntityId) return;
    const [first, second] = a.id < b.id ? [a, b] : [b, a];
    const key = `${first.id}::${second.id}`;
    const existing = pairMap.get(key);
    if (!existing || similarity > existing.similarity) {
      pairMap.set(key, {
        entity_a: first,
        entity_b: second,
        similarity,
        reason,
        evidence_kind: evidenceKind,
      });
    }
  };

  // 1. Deterministic shared phone/email matches (highest confidence).
  const contactGroups = new Map<string, { method: 'phone' | 'email'; entityIds: Set<string> }>();
  for (const row of contactRows) {
    if (!byId.has(row.entity_id)) continue;
    const method = row.method === 'email' ? 'email' : row.method === 'phone' || row.method === 'whatsapp' ? 'phone' : null;
    if (!method) continue;
    const norm = normalizeContactValue(method, row.comparison_key || row.value);
    if (!norm) continue;
    const groupKey = `${method}:${norm}`;
    let group = contactGroups.get(groupKey);
    if (!group) {
      group = { method, entityIds: new Set() };
      contactGroups.set(groupKey, group);
    }
    group.entityIds.add(row.entity_id);
  }
  for (const { method, entityIds } of contactGroups.values()) {
    if (entityIds.size < 2) continue;
    const ids = [...entityIds];
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const ea = byId.get(ids[i]!);
        const eb = byId.get(ids[j]!);
        if (!ea || !eb) continue;
        addCandidate(
          ea,
          eb,
          1,
          method === 'phone' ? 'Shared phone number' : 'Shared email address',
          method,
        );
      }
    }
  }

  // 2. Fuzzy name similarity (secondary proposals, never identity proof on its own).
  const normNames = ents.map((e) => normalizeName(e.name));
  for (let i = 0; i < ents.length; i++) {
    const ea = ents[i]!;
    const normA = normNames[i]!;
    if (!normA) continue;
    if (focusEntityId && ea.id !== focusEntityId) continue;

    const startJ = focusEntityId ? 0 : i + 1;
    for (let j = startJ; j < ents.length; j++) {
      if (i === j) continue;
      const eb = ents[j]!;
      const normB = normNames[j]!;
      if (!normB) continue;

      const maxLen = Math.max(normA.length, normB.length);
      const dist = levenshteinDistance(normA, normB);
      const score = 1 - dist / maxLen;
      const isSubstring = (normA.length >= 3 && normB.includes(normA)) || (normB.length >= 3 && normA.includes(normB));

      if (score >= 0.75 || (isSubstring && Math.abs(normA.length - normB.length) <= 5)) {
        const sim = Math.round(Math.max(score, isSubstring ? 0.8 : 0) * 100) / 100;
        addCandidate(
          ea,
          eb,
          sim,
          score >= 0.9 ? 'Nearly identical names' : isSubstring ? 'Name variation or suffix' : 'Similar spelling',
          'name',
        );
      }
    }
  }

  const candidates = [...pairMap.values()].sort((a, b) => {
    if (b.similarity !== a.similarity) return b.similarity - a.similarity;
    return a.entity_a.name.localeCompare(b.entity_a.name);
  });

  return {
    candidates: candidates.slice(0, maxReturned),
    total_candidates: candidates.length,
    scanned_entities: ents.length,
    truncated,
  };
}

export async function handleGetDuplicates(
  request: Request,
  env: Env,
  workspaceId: string,
  requestId: string,
): Promise<Response> {
  const scope = await requireWorkspaceScope(request, env.DB, workspaceId, requestId);
  if (scope instanceof Response) return scope;

  const url = new URL(request.url);
  const focusEntityId = url.searchParams.get('entity_id')?.trim() || null;

  try {
    const result = await findDuplicateCandidates(env.DB, workspaceId, { focusEntityId, limit: 25 });
    return jsonSuccess(result, 200, { 'x-request-id': requestId });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return jsonError(500, 'duplicates_error', `Failed to find duplicates: ${msg}`, requestId);
  }
}
