/**
 * @otis/worker/retrieval/profile
 *
 * Pinned R19 embedding profile, chunk budgets, global Free-tier ceilings,
 * and deterministic Pacific-day / crash-safe vector identity helpers.
 */

import { sha256 } from '@otis/identity';

export type RetrievalSourceKind =
  | 'memory'
  | 'message'
  | 'interaction'
  | 'entity'
  | 'task'
  | 'record'
  | 'document'
  | 'generated_document';

export const ALL_RETRIEVAL_SOURCE_KINDS: readonly RetrievalSourceKind[] = [
  'entity',
  'interaction',
  'task',
  'memory',
  'record',
  'document',
  'generated_document',
  'message',
] as const;

export const EXTRA_FTS_SOURCE_KINDS: ReadonlySet<RetrievalSourceKind> = new Set([
  'entity',
  'interaction',
  'task',
  'record',
  'document',
  'generated_document',
]);

export const RETRIEVAL_PROFILE = {
  profileId: 'gemini-embedding-2:768:v1',
  model: 'gemini-embedding-2',
  dimensions: 768,
  maxPassageChars: 1400,
  overlapChars: 180,
  maxVectorsGlobal: 4500,
  quota: {
    rpdLimit: 1000,
    backgroundDailyCap: 600,
    foregroundReserve: 300,
    pacificTimeZone: 'America/Los_Angeles',
  },
  maxChunksPerSource: {
    memory: 2,
    message: 4,
    interaction: 3,
    entity: 2,
    task: 2,
    record: 4,
    document: 24,
    generated_document: 16,
  } satisfies Record<RetrievalSourceKind, number>,
} as const;

export interface RetrievalVectorMatch {
  id: string;
  score: number;
  metadata?: Record<string, unknown>;
}

export interface RetrievalVectorIndex {
  query(
    vector: VectorFloatArray | number[],
    options?: VectorizeQueryOptions,
  ): Promise<{ matches: RetrievalVectorMatch[] }>;
  upsert(vectors: VectorizeVector[]): Promise<unknown>;
  deleteByIds(ids: string[]): Promise<unknown>;
}

export type RetrievalFetchFn = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

/** Pacific day string (`YYYY-MM-DD`) matching Google Gemini daily RPD resets. */
export function pacificDayKey(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: RETRIEVAL_PROFILE.quota.pacificTimeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/**
 * Deterministic <= 48-byte ASCII Vectorize vector identifier scoped to
 * profile, workspace, source, chunk index, revision, and normalized content hash.
 */
export async function chunkVectorId(params: {
  profileId?: string;
  workspaceId: string;
  sourceKind: RetrievalSourceKind;
  sourceId: string;
  chunkIndex: number;
  sourceRevision: number;
  contentHash: string;
}): Promise<string> {
  const raw = [
    params.profileId ?? RETRIEVAL_PROFILE.profileId,
    params.workspaceId,
    params.sourceKind,
    params.sourceId,
    String(params.chunkIndex),
    String(params.sourceRevision),
    params.contentHash,
  ].join('|');
  const digest = await sha256(raw);
  return `rv1_${digest.slice(0, 44)}`;
}

export function ftsScopeToken(workspaceId: string): string {
  const bytes = new TextEncoder().encode(workspaceId);
  let hex = '';
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return `w${hex.toUpperCase()}`;
}

export function retrievalSourceKey(sourceKind: RetrievalSourceKind, sourceId: string): string {
  return `${sourceKind}:${sourceId}`;
}
