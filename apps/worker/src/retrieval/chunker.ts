/**
 * @otis/worker/retrieval/chunker
 *
 * Pure synchronous chunking, embedding input formatting, FTS query sanitization,
 * and canonical source text formatters for R19 retrieval.
 */

import { RETRIEVAL_PROFILE, type RetrievalSourceKind } from './profile.js';

export function normalizeWhitespace(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/[ \t\f\v]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

export function formatQueryForEmbedding(query: string): string {
  return `task: search result | query: ${normalizeWhitespace(query).slice(0, 1000)}`;
}

export function formatSourceForEmbedding(title: string | null | undefined, passage: string): string {
  const cleanTitle = title ? normalizeWhitespace(title).slice(0, 160) : '';
  return `title: ${cleanTitle || 'none'} | text: ${normalizeWhitespace(passage)}`;
}

/**
 * Splits normalized prose/records into bounded, coherent chunks without losing
 * paragraph/sentence boundaries where available.
 */
export function splitIntoChunks(
  rawText: string,
  opts?: { maxChars?: number; overlapChars?: number; maxChunks?: number },
): string[] {
  const text = normalizeWhitespace(rawText);
  if (!text) return [];
  const maxChars = Math.max(200, opts?.maxChars ?? RETRIEVAL_PROFILE.maxPassageChars);
  const overlapChars = Math.min(Math.max(0, opts?.overlapChars ?? RETRIEVAL_PROFILE.overlapChars), Math.floor(maxChars / 2));
  const maxChunks = Math.max(1, opts?.maxChunks ?? 24);

  const chunks: string[] = [];
  let start = 0;
  while (start < text.length && chunks.length < maxChunks) {
    if (start + maxChars >= text.length) {
      chunks.push(text.slice(start).trim());
      break;
    }

    let end = start + maxChars;
    const minBreak = start + Math.floor(maxChars * 0.55);
    const paraBreak = text.lastIndexOf('\n\n', end);
    const lineBreak = text.lastIndexOf('\n', end);
    const sentenceBreak = Math.max(text.lastIndexOf('. ', end), text.lastIndexOf('? ', end), text.lastIndexOf('! ', end));
    const spaceBreak = text.lastIndexOf(' ', end);

    if (paraBreak >= minBreak) {
      end = paraBreak;
    } else if (lineBreak >= minBreak) {
      end = lineBreak;
    } else if (sentenceBreak >= minBreak) {
      end = sentenceBreak + 1;
    } else if (spaceBreak >= minBreak) {
      end = spaceBreak;
    }

    const slice = text.slice(start, end).trim();
    if (slice) {
      chunks.push(slice);
    }

    if (end >= text.length) break;
    const nextStart = Math.max(end - overlapChars, start + 1);
    start = nextStart;
  }

  return chunks.filter((c) => c.length > 0);
}

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'did', 'do', 'does', 'for', 'from',
  'had', 'has', 'have', 'he', 'her', 'here', 'hers', 'him', 'his', 'how', 'i', 'if',
  'in', 'into', 'is', 'it', 'its', 'me', 'my', 'of', 'on', 'or', 'our', 'ours',
  'she', 'should', 'so', 'that', 'the', 'their', 'theirs', 'them', 'then', 'there',
  'these', 'they', 'this', 'those', 'to', 'us', 'was', 'we', 'were', 'what', 'when',
  'where', 'which', 'who', 'why', 'will', 'with', 'would', 'you', 'your', 'yours',
  'cu', 'de', 'din', 'pe', 'la', 'si', 'și', 'sau', 'care', 'ce', 'cand', 'când', 'unde', 'pentru',
]);

/**
 * Extracts sanitized FTS5 OR-joined tokens for `MATCH` queries, dropping tiny
 * stopword filler when meaningful terms remain so natural-language questions match.
 */
export function buildSafeFtsMatchQuery(rawQuery: string, maxTerms = 8): string | null {
  const matches = rawQuery.match(/[\p{L}\p{N}_]+/gu) ?? [];
  const allTerms: string[] = [];
  const seen = new Set<string>();
  for (const token of matches) {
    const clean = token.trim();
    if (clean.length < 2) continue;
    const lower = clean.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    allTerms.push(clean);
  }
  if (allTerms.length === 0) return null;

  const contentTerms = allTerms.filter((t) => !STOPWORDS.has(t.toLowerCase()));
  const selected = (contentTerms.length > 0 ? contentTerms : allTerms).slice(0, maxTerms);
  return selected.map((term) => `"${term.replace(/"/g, '""')}"`).join(' OR ');
}

export function extractQueryTerms(rawQuery: string, maxTerms = 12): string[] {
  const matches = rawQuery.match(/[\p{L}\p{N}_]+/gu) ?? [];
  const allTerms: string[] = [];
  const seen = new Set<string>();
  for (const token of matches) {
    const lower = token.trim().toLowerCase();
    if (lower.length < 2 || seen.has(lower)) continue;
    seen.add(lower);
    allTerms.push(lower);
  }
  const contentTerms = allTerms.filter((t) => !STOPWORDS.has(t));
  return (contentTerms.length > 0 ? contentTerms : allTerms).slice(0, maxTerms);
}

export function buildEntityText(params: {
  name: string;
  kind?: string | null;
  status?: string | null;
  aliases?: string[];
  fields?: Array<{ field_name: string; value_text: string | null }>;
  contacts?: Array<{ method: string; value: string; label?: string | null }>;
}): string {
  const parts: string[] = [
    `${params.name} (${params.kind || 'lead'}${params.status ? `, status: ${params.status}` : ''})`,
  ];
  if (params.aliases && params.aliases.length > 0) {
    parts.push(`Aliases: ${params.aliases.join(', ')}`);
  }
  if (params.fields && params.fields.length > 0) {
    const fieldLines = params.fields
      .filter((f) => f.value_text && f.value_text.trim())
      .map((f) => `${f.field_name}: ${f.value_text!.trim()}`);
    if (fieldLines.length > 0) parts.push(fieldLines.join('; '));
  }
  if (params.contacts && params.contacts.length > 0) {
    const contactLines = params.contacts.map((c) => `${c.method}${c.label ? ` (${c.label})` : ''}: ${c.value}`);
    parts.push(`Contacts: ${contactLines.join(', ')}`);
  }
  return parts.join('\n');
}

export function buildInteractionText(params: {
  kind: string;
  entityName?: string | null;
  occurredAt?: string | null;
  headValueJson?: string | null;
  payloadJson?: string | null;
}): string {
  let body = '';
  try {
    const parsed = JSON.parse(params.headValueJson || params.payloadJson || '{}') as Record<string, unknown>;
    if (params.kind === 'quote') {
      const role = parsed['role'] === 'expected' ? 'Expected budget' : 'Offered quote';
      const amount = Number(parsed['amount'] ?? 0);
      const currency = String(parsed['currency'] ?? '');
      const note = String(parsed['text'] ?? parsed['notes'] ?? '').trim();
      body = `${role}: ${Number.isFinite(amount) ? amount / 100 : 0} ${currency}`.trim() + (note ? ` — ${note}` : '');
    } else {
      body = String(
        parsed['text'] ?? parsed['summary'] ?? parsed['notes'] ?? parsed['description'] ?? '',
      ).trim();
    }
  } catch {
    body = String(params.headValueJson || '').trim();
  }
  const header = [
    params.kind,
    params.entityName ? `for ${params.entityName}` : null,
    params.occurredAt ? `on ${params.occurredAt.slice(0, 10)}` : null,
  ]
    .filter(Boolean)
    .join(' ');
  return body ? `${header}\n${body}` : header;
}

export function buildTaskText(params: {
  title: string;
  status: string;
  entityName?: string | null;
  dueLocalDate?: string | null;
  dueInstant?: string | null;
}): string {
  const due = params.dueLocalDate || params.dueInstant;
  return [
    `Task: ${params.title}`,
    `Status: ${params.status}`,
    params.entityName ? `Client: ${params.entityName}` : null,
    due ? `Due: ${due}` : null,
  ]
    .filter(Boolean)
    .join(' | ');
}

export function buildMemoryText(params: {
  category: string;
  scope: string;
  content: string;
  entityName?: string | null;
}): string {
  return [
    params.entityName ? `About ${params.entityName}` : null,
    `[${params.category}/${params.scope}]`,
    params.content,
  ]
    .filter(Boolean)
    .join(' ');
}

export function buildRecordRowText(params: {
  listTitle: string;
  status?: string | null;
  cells: Array<{ columnName: string; displayValue: string }>;
}): string {
  const cellPairs = params.cells
    .filter((c) => c.displayValue.trim().length > 0)
    .map((c) => `${c.columnName}: ${c.displayValue.trim()}`);
  if (cellPairs.length === 0) return '';
  return [`${params.listTitle}`, ...cellPairs, params.status && params.status !== 'active' ? `status: ${params.status}` : null]
    .filter(Boolean)
    .join(' | ');
}

export function chunkLimitForKind(kind: RetrievalSourceKind): number {
  return RETRIEVAL_PROFILE.maxChunksPerSource[kind];
}
