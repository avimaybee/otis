import { describe, expect, it } from 'vitest';
import {
  buildEntityText,
  buildInteractionText,
  buildMemoryText,
  buildRecordRowText,
  buildSafeFtsMatchQuery,
  buildTaskText,
  extractQueryTerms,
  formatQueryForEmbedding,
  formatSourceForEmbedding,
  splitIntoChunks,
} from '../src/retrieval/chunker.js';
import { validateEmbeddingVector } from '../src/retrieval/embeddings.js';
import { chunkVectorId, ftsScopeToken, pacificDayKey, RETRIEVAL_PROFILE } from '../src/retrieval/profile.js';

describe('R19 retrieval pure chunker & vector helpers', () => {
  it('formats queries and sources using pinned gemini-embedding-2 prefixes', () => {
    expect(formatQueryForEmbedding('  pricing   spitaluloncologic  ')).toBe(
      'task: search result | query: pricing spitaluloncologic',
    );
    expect(formatSourceForEmbedding(null, 'Site was down today')).toBe(
      'title: none | text: Site was down today',
    );
    expect(formatSourceForEmbedding(' Alpha SRL ', 'Offered 2500 EUR')).toBe(
      'title: Alpha SRL | text: Offered 2500 EUR',
    );
  });

  it('splits long text coherently on boundaries within chunk cap', () => {
    const para1 = 'First paragraph about the clinic website outage and WordPress fatal error. '.repeat(8).trim();
    const para2 = 'Second paragraph detailing callback with the receptionist on Tuesday. '.repeat(8).trim();
    const para3 = 'Third paragraph summarizing backup and DNS remediation pricing. '.repeat(8).trim();
    const chunks = splitIntoChunks(`${para1}\n\n${para2}\n\n${para3}`, {
      maxChars: 700,
      overlapChars: 80,
      maxChunks: 6,
    });
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.length).toBeLessThanOrEqual(6);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(700);
    }
    expect(chunks.join('\n')).toContain('WordPress fatal error');
    expect(chunks.join('\n')).toContain('DNS remediation pricing');
  });

  it('sanitizes arbitrary punctuation and stopwords safely for FTS5 MATCH', () => {
    expect(buildSafeFtsMatchQuery('??? !!!')).toBeNull();
    expect(buildSafeFtsMatchQuery('What is the website status for Spitalul-Oncologic? (Cluj)'))
      .toBe('"website" OR "status" OR "Spitalul" OR "Oncologic" OR "Cluj"');
    expect(extractQueryTerms('cu pe la și Spitalul')).toEqual(['spitalul']);
  });

  it('renders canonical structured source descriptions cleanly', () => {
    expect(
      buildEntityText({
        name: 'Spitalul Oncologic',
        kind: 'lead',
        status: 'warm',
        aliases: ['Onco Clinic'],
        fields: [{ field_name: 'website', value_text: 'spitaluloncologic.ro' }],
        contacts: [{ method: 'phone', value: '+40 712 000 111', label: 'reception' }],
      }),
    ).toContain('Contacts: phone (reception): +40 712 000 111');

    expect(
      buildInteractionText({
        kind: 'quote',
        entityName: 'Alpha SRL',
        occurredAt: '2026-11-17T10:00:00Z',
        headValueJson: JSON.stringify({ role: 'offered', amount: 250000, currency: 'EUR', text: 'Redesign package' }),
      }),
    ).toContain('Offered quote: 2500 EUR — Redesign package');

    expect(
      buildTaskText({ title: 'Call clinic director', status: 'open', entityName: 'Onco', dueLocalDate: '2026-11-20' }),
    ).toBe('Task: Call clinic director | Status: open | Client: Onco | Due: 2026-11-20');

    expect(buildMemoryText({ category: 'preference', scope: 'workspace', content: 'Always send PDF offers' })).toBe(
      '[preference/workspace] Always send PDF offers',
    );

    expect(
      buildRecordRowText({
        listTitle: 'Partners',
        cells: [
          { columnName: 'Name', displayValue: 'Kerning' },
          { columnName: 'City', displayValue: 'Cluj' },
        ],
      }),
    ).toBe('Partners | Name: Kerning | City: Cluj');
  });

  it('validates 768-dimensional vectors, finite values, and plausible norms', () => {
    const unitVec = new Array<number>(RETRIEVAL_PROFILE.dimensions).fill(0);
    unitVec[0] = 1;
    expect(validateEmbeddingVector(unitVec)).toHaveLength(768);
    expect(() => validateEmbeddingVector([1, 2, 3])).toThrow('length');
    const zeroVec = new Array<number>(RETRIEVAL_PROFILE.dimensions).fill(0);
    expect(() => validateEmbeddingVector(zeroVec)).toThrow('norm');
    const nanVec = [...unitVec];
    nanVec[5] = Number.NaN;
    expect(() => validateEmbeddingVector(nanVec)).toThrow('non-finite');
  });

  it('produces <= 48-byte isolated vector IDs, hex FTS scope tokens, and Pacific day keys', async () => {
    const id1 = await chunkVectorId({
      workspaceId: 'ws_1',
      sourceKind: 'entity',
      sourceId: 'ent_1',
      chunkIndex: 0,
      sourceRevision: 1,
      contentHash: 'abc123',
    });
    const id2 = await chunkVectorId({
      workspaceId: 'ws_2',
      sourceKind: 'entity',
      sourceId: 'ent_1',
      chunkIndex: 0,
      sourceRevision: 1,
      contentHash: 'abc123',
    });
    expect(id1.length).toBeLessThanOrEqual(48);
    expect(id1.startsWith('rv1_')).toBe(true);
    expect(id1).not.toBe(id2);
    expect(ftsScopeToken('ws-1')).toMatch(/^w[0-9A-F]+$/);
    expect(pacificDayKey(new Date('2026-11-17T07:59:59Z'))).toBe('2026-11-16');
    expect(pacificDayKey(new Date('2026-11-17T08:00:01Z'))).toBe('2026-11-17');
  });
});
