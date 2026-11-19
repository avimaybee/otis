/**
 * @otis/worker/retrieval/embeddings
 *
 * Gemini Embedding 2 REST client (single interactive embedContent + synchronous
 * batchEmbedContents), BYOK-priority credential lookup without invalidating chat
 * credentials, vector validation, and Pacific-day quota control.
 */

import {
  decryptWorkspaceCredential,
  getCredentialMetadata,
  importWrappingKey,
  requireMembership,
} from '@otis/identity';
import { formatQueryForEmbedding, formatSourceForEmbedding } from './chunker.js';
import { pacificDayKey, RETRIEVAL_PROFILE, type RetrievalFetchFn } from './profile.js';

const GEMINI_ORIGIN = 'https://generativelanguage.googleapis.com';
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export interface EmbeddingKeyResolution {
  key: string | null;
  source?: 'workspace' | 'platform';
  reason?: 'byok_unavailable' | 'missing_key';
}

export async function resolveGeminiEmbeddingCredential(
  db: D1Database,
  params: {
    workspaceId: string;
    actorUserId?: string;
    wrappingKeyMaterial?: string;
    platformGeminiKey?: string;
  },
): Promise<EmbeddingKeyResolution> {
  if (params.actorUserId) {
    await requireMembership(db, params.workspaceId, params.actorUserId);
  }

  const meta = await getCredentialMetadata(db, {
    workspaceId: params.workspaceId,
    provider: 'gemini',
  });

  if (meta && meta.status !== 'retired') {
    if (meta.status === 'invalid_credential' || meta.status === 'unavailable' || !params.wrappingKeyMaterial) {
      return { key: null, source: 'workspace', reason: 'byok_unavailable' };
    }
    try {
      const wrappingKey = await importWrappingKey(params.wrappingKeyMaterial);
      const decrypted = await decryptWorkspaceCredential(db, {
        workspaceId: params.workspaceId,
        provider: 'gemini',
        wrappingKey,
      });
      if (!decrypted.rawKey) {
        return { key: null, source: 'workspace', reason: 'byok_unavailable' };
      }
      return { key: decrypted.rawKey, source: 'workspace' };
    } catch {
      return { key: null, source: 'workspace', reason: 'byok_unavailable' };
    }
  }

  if (params.platformGeminiKey) {
    return { key: params.platformGeminiKey, source: 'platform' };
  }
  return { key: null, reason: 'missing_key' };
}

export function validateEmbeddingVector(
  rawValues: unknown,
  expectedDim: number = RETRIEVAL_PROFILE.dimensions,
): number[] {
  if (!Array.isArray(rawValues) || rawValues.length !== expectedDim) {
    throw new Error(`Invalid embedding vector length: expected ${expectedDim}.`);
  }
  const out = new Array<number>(expectedDim);
  let sumSq = 0;
  for (let i = 0; i < expectedDim; i++) {
    const val = rawValues[i];
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      throw new Error(`Invalid non-finite value at embedding index ${i}.`);
    }
    out[i] = val;
    sumSq += val * val;
  }
  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm < 0.05 || norm > 20) {
    throw new Error('Embedding vector failed plausibility norm check.');
  }
  return out;
}

function parseRetryAfterMs(headerVal: string | null): number | undefined {
  if (!headerVal) return undefined;
  const trimmed = headerVal.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(Number(trimmed) * 1000, 30 * 60_000);
  }
  const ms = Date.parse(trimmed);
  if (!Number.isNaN(ms)) {
    return Math.min(Math.max(0, ms - Date.now()), 30 * 60_000);
  }
  return undefined;
}

async function postJsonBounded(
  url: string,
  apiKey: string,
  body: unknown,
  opts?: { fetchFn?: RetrievalFetchFn; signal?: AbortSignal; timeoutMs?: number },
): Promise<{ status: number; headers: Headers; json: Record<string, unknown> | null }> {
  const fetchImpl = opts?.fetchFn ?? fetch;
  const controller = new AbortController();
  const timeoutMs = opts?.timeoutMs ?? 4000;
  const timer = setTimeout(() => controller.abort(new DOMException('Embedding request timed out', 'TimeoutError')), timeoutMs);

  const onExternalAbort = (): void => {
    controller.abort(opts?.signal?.reason);
  };
  if (opts?.signal) {
    if (opts.signal.aborted) {
      clearTimeout(timer);
      controller.abort(opts.signal.reason);
    } else {
      opts.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const contentLen = Number(response.headers.get('content-length') ?? 0);
    if (Number.isFinite(contentLen) && contentLen > MAX_RESPONSE_BYTES) {
      throw new Error('Embedding response exceeded size limit.');
    }

    const text = await response.text();
    if (text.length > MAX_RESPONSE_BYTES) {
      throw new Error('Embedding response payload exceeded size limit.');
    }

    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = null;
    }

    return { status: response.status, headers: response.headers, json: parsed };
  } finally {
    clearTimeout(timer);
    opts?.signal?.removeEventListener('abort', onExternalAbort);
  }
}

export async function embedQueryText(
  apiKey: string,
  query: string,
  opts?: { fetchFn?: RetrievalFetchFn; signal?: AbortSignal; timeoutMs?: number },
): Promise<{ ok: true; vector: number[] } | { ok: false; rateLimited?: boolean; reason: string }> {
  try {
    const url = `${GEMINI_ORIGIN}/v1beta/models/${RETRIEVAL_PROFILE.model}:embedContent`;
    const formatted = formatQueryForEmbedding(query);
    const res = await postJsonBounded(
      url,
      apiKey,
      {
        model: `models/${RETRIEVAL_PROFILE.model}`,
        content: { parts: [{ text: formatted }] },
        outputDimensionality: RETRIEVAL_PROFILE.dimensions,
      },
      { fetchFn: opts?.fetchFn, signal: opts?.signal, timeoutMs: opts?.timeoutMs ?? 1200 },
    );

    if (res.status === 429) {
      return { ok: false, rateLimited: true, reason: 'embedding_rate_limited' };
    }
    if (res.status < 200 || res.status >= 300 || !res.json) {
      return { ok: false, reason: `embedding_http_${res.status}` };
    }

    const embeddingObj = res.json['embedding'] as { values?: unknown } | undefined;
    const vector = validateEmbeddingVector(embeddingObj?.values);
    return { ok: true, vector };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error && err.name === 'TimeoutError' ? 'embedding_timeout' : 'embedding_error',
    };
  }
}

export async function embedPassagesBatch(
  apiKey: string,
  items: Array<{ title?: string | null; text: string }>,
  opts?: { fetchFn?: RetrievalFetchFn; signal?: AbortSignal; timeoutMs?: number },
): Promise<
  | { ok: true; vectors: number[][] }
  | { ok: false; rateLimited?: boolean; retryAfterMs?: number; reason: string }
> {
  if (items.length === 0) return { ok: true, vectors: [] };
  try {
    const url = `${GEMINI_ORIGIN}/v1beta/models/${RETRIEVAL_PROFILE.model}:batchEmbedContents`;
    const requests = items.map((item) => ({
      model: `models/${RETRIEVAL_PROFILE.model}`,
      content: { parts: [{ text: formatSourceForEmbedding(item.title, item.text) }] },
      outputDimensionality: RETRIEVAL_PROFILE.dimensions,
    }));

    const res = await postJsonBounded(
      url,
      apiKey,
      { requests },
      { fetchFn: opts?.fetchFn, signal: opts?.signal, timeoutMs: opts?.timeoutMs ?? 10_000 },
    );

    if (res.status === 429) {
      return {
        ok: false,
        rateLimited: true,
        retryAfterMs: parseRetryAfterMs(res.headers.get('retry-after')),
        reason: 'embedding_rate_limited',
      };
    }
    if (res.status < 200 || res.status >= 300 || !res.json) {
      return { ok: false, reason: `embedding_http_${res.status}` };
    }

    const embeddings = res.json['embeddings'];
    if (!Array.isArray(embeddings) || embeddings.length !== items.length) {
      return { ok: false, reason: 'embedding_count_mismatch' };
    }

    const vectors: number[][] = [];
    for (let i = 0; i < embeddings.length; i++) {
      const entry = embeddings[i] as { values?: unknown } | undefined;
      vectors.push(validateEmbeddingVector(entry?.values));
    }
    return { ok: true, vectors };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error && err.name === 'TimeoutError' ? 'embedding_timeout' : 'embedding_error',
    };
  }
}

export interface BackgroundQuotaStatus {
  allowed: boolean;
  reason?: string;
  pacificDay: string;
  remainingDailyUnits: number;
}

export async function checkBackgroundQuota(
  db: D1Database,
  now: Date,
  requestedUnits: number,
): Promise<BackgroundQuotaStatus> {
  const day = pacificDayKey(now);
  const nowIso = now.toISOString();
  const row = await db
    .prepare(
      `SELECT pacific_day, background_units, rate_limited_until
       FROM retrieval_control WHERE id = 1`,
    )
    .first<{ pacific_day: string; background_units: number; rate_limited_until: string | null }>();

  const usedToday = row && row.pacific_day === day ? Number(row.background_units ?? 0) : 0;
  const remaining = Math.max(0, RETRIEVAL_PROFILE.quota.backgroundDailyCap - usedToday);

  if (row?.rate_limited_until && row.rate_limited_until > nowIso) {
    return { allowed: false, reason: 'rate_limited', pacificDay: day, remainingDailyUnits: remaining };
  }
  if (usedToday + requestedUnits > RETRIEVAL_PROFILE.quota.backgroundDailyCap) {
    return { allowed: false, reason: 'daily_cap_reached', pacificDay: day, remainingDailyUnits: remaining };
  }
  return { allowed: true, pacificDay: day, remainingDailyUnits: remaining };
}

export async function recordBackgroundUsage(
  db: D1Database,
  now: Date,
  usedUnits: number,
  rateLimitedUntilIso?: string | null,
): Promise<void> {
  const day = pacificDayKey(now);
  const nowIso = now.toISOString();
  await db
    .prepare(
      `UPDATE retrieval_control
       SET background_units = CASE WHEN pacific_day = ? THEN background_units + ? ELSE ? END,
           foreground_units = CASE WHEN pacific_day = ? THEN foreground_units ELSE 0 END,
           pacific_day = ?,
           rate_limited_until = COALESCE(?, CASE WHEN pacific_day = ? THEN rate_limited_until ELSE NULL END),
           updated_at = ?
       WHERE id = 1`,
    )
    .bind(day, usedUnits, usedUnits, day, day, rateLimitedUntilIso ?? null, day, nowIso)
    .run();
}

export async function checkVectorCapacity(db: D1Database): Promise<{ used: number; remaining: number }> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM retrieval_chunks WHERE state IN ('submitted', 'active', 'retiring')`,
    )
    .first<{ n: number }>();
  const used = Number(row?.n ?? 0);
  return { used, remaining: Math.max(0, RETRIEVAL_PROFILE.maxVectorsGlobal - used) };
}
