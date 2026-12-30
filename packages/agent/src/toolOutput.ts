/**
 * @otis/agent/toolOutput
 * Compact, lossless-where-it-matters serialization of tool results for LLM replay.
 * Strips null/empty auxiliary metadata while keeping status, errors, clarifications,
 * disputed nulls (value: null when state === 'disputed'), IDs, and pagination/coverage.
 */

const DEFAULT_LATEST_MAX_CHARS = 14_000;
const DEFAULT_HISTORICAL_MAX_CHARS = 4_000;

const PRESERVED_EMPTY_KEYS = new Set([
  'status',
  'error',
  'clarification',
  'total',
  'has_more',
  'next_cursor',
  'partial_sections',
  'coverage',
  'isAmbiguous',
  'state',
  'truncated',
]);

function pruneValue(value: unknown, parentState?: unknown): unknown {
  if (value === undefined) return undefined;
  if (value === null) {
    return parentState === 'disputed' ? null : undefined;
  }
  if (Array.isArray(value)) {
    const cleaned = value
      .map((item) => pruneValue(item))
      .filter((item) => item !== undefined);
    return cleaned.length === 0 ? undefined : cleaned;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const state = obj['state'];
    const out: Record<string, unknown> = {};
    let hasKey = false;
    for (const [key, raw] of Object.entries(obj)) {
      if (raw === undefined) continue;
      if (PRESERVED_EMPTY_KEYS.has(key)) {
        out[key] = raw;
        hasKey = true;
        continue;
      }
      if (key === 'value' && state === 'disputed') {
        out[key] = raw;
        hasKey = true;
        continue;
      }
      if (raw === null) continue;
      if (raw === '') continue;
      const pruned = pruneValue(raw);
      if (pruned === undefined) continue;
      if (Array.isArray(pruned) && pruned.length === 0) continue;
      out[key] = pruned;
      hasKey = true;
    }
    return hasKey ? out : undefined;
  }
  return value;
}

export interface SerializeToolResultOptions {
  maxChars?: number;
  historical?: boolean;
}

export function serializeToolResultForModel(
  toolName: string,
  result: unknown,
  options: SerializeToolResultOptions = {},
): string {
  const historical = options.historical === true;
  const maxChars = options.maxChars ?? (historical ? DEFAULT_HISTORICAL_MAX_CHARS : DEFAULT_LATEST_MAX_CHARS);

  const pruned = pruneValue(result) ?? result;
  let serialized: string;
  try {
    serialized = JSON.stringify(pruned);
  } catch {
    serialized = JSON.stringify(result);
  }

  if (serialized.length <= maxChars) return serialized;

  const base = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>;
  const data = (base['data'] && typeof base['data'] === 'object' ? base['data'] : null) as Record<string, unknown> | null;
  const envelopeMeta: Record<string, unknown> = {
    status: base['status'] ?? 'applied',
    truncated: true,
    tool: toolName,
    original_chars: serialized.length,
    note: historical
      ? 'Earlier tool result compacted. Re-query if exact omitted rows are needed.'
      : 'Output capped for size. Use narrower filters, section, or cursor to inspect omitted items.',
  };
  if (base['action_id']) envelopeMeta['action_id'] = base['action_id'];
  if (base['error']) envelopeMeta['error'] = base['error'];
  if (base['clarification']) envelopeMeta['clarification'] = base['clarification'];
  if (data) {
    for (const k of ['total', 'has_more', 'next_cursor', 'coverage', 'total_candidates', 'scanned_entities']) {
      if (data[k] !== undefined) envelopeMeta[k] = data[k];
    }
  }

  const overhead = JSON.stringify({ ...envelopeMeta, preview: '' }).length + 16;
  let previewBudget = Math.max(256, maxChars - overhead);
  let output = JSON.stringify({
    ...envelopeMeta,
    preview: serialized.slice(0, previewBudget),
  });
  // JSON escaping of quotes/backslashes inside preview can expand length past maxChars.
  while (output.length > maxChars && previewBudget > 256) {
    const excess = output.length - maxChars;
    previewBudget = Math.max(256, previewBudget - excess - 32);
    output = JSON.stringify({
      ...envelopeMeta,
      preview: serialized.slice(0, previewBudget),
    });
  }
  return output;
}
