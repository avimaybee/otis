import { describe, expect, it } from 'vitest';
import {
  getOrderedToolDeclarations,
  renderSystemPrompt,
  serializeToolResultForModel,
} from '../src/index.js';

describe('tool schema compaction and output shaping', () => {
  it('keeps serialized tool declarations compact and exposes query.filters.list_id', () => {
    const declarations = getOrderedToolDeclarations();
    const serialized = JSON.stringify(declarations);
    expect(declarations.length).toBeGreaterThanOrEqual(40);
    expect(serialized.length).toBeLessThanOrEqual(20_000);

    const queryTool = declarations.find((t) => t.name === 'query');
    const filters = (queryTool?.parameters.properties['filters'] as { properties?: Record<string, unknown> } | undefined)?.properties;
    expect(filters?.['list_id']).toEqual({ type: 'string' });

    const thinkingTool = declarations.find((t) => t.name === 'set_chat_thinking');
    expect(thinkingTool?.description).not.toMatch(/only to Muse Spark/i);
  });

  it('prunes empty auxiliary fields while preserving disputed nulls and coverage', () => {
    const raw = {
      status: 'applied',
      action_id: 'act_1',
      data: {
        empty_str: '',
        null_aux: null,
        empty_arr: [],
        fields: {
          quote: { state: 'disputed', value: null, revision: 2 },
          company: { state: 'clear', value: 'Dan Bakery', note: null },
        },
        total: 42,
        has_more: true,
        next_cursor: 'cur_2',
        coverage: { partial_sections: ['notes'] },
      },
    };
    const parsed = JSON.parse(serializeToolResultForModel('query', raw)) as Record<string, unknown>;
    const data = parsed['data'] as Record<string, unknown>;
    const fields = data['fields'] as Record<string, Record<string, unknown>>;
    expect(parsed['status']).toBe('applied');
    expect(data['empty_str']).toBeUndefined();
    expect(data['null_aux']).toBeUndefined();
    expect(data['empty_arr']).toBeUndefined();
    expect(fields['quote']).toEqual({ state: 'disputed', value: null, revision: 2 });
    expect(fields['company']).toEqual({ state: 'clear', value: 'Dan Bakery' });
    expect(data['total']).toBe(42);
    expect(data['has_more']).toBe(true);
    expect(data['next_cursor']).toBe('cur_2');
    expect(data['coverage']).toEqual({ partial_sections: ['notes'] });
  });

  it('caps oversized latest and historical read-only outputs with truncation metadata', () => {
    const huge = {
      status: 'applied',
      action_id: 'act_big',
      data: {
        total: 100,
        has_more: true,
        next_cursor: 'next_1',
        rows: Array.from({ length: 120 }, (_, i) => ({
          id: `ent_${i}`,
          name: `Client ${i}`,
          note: 'x'.repeat(200),
        })),
      },
    };
    const latestStr = serializeToolResultForModel('query', huge, { historical: false });
    expect(latestStr.length).toBeLessThanOrEqual(14_000);
    const latest = JSON.parse(latestStr) as Record<string, unknown>;
    expect(latest['truncated']).toBe(true);
    expect(latest['total']).toBe(100);
    expect(latest['has_more']).toBe(true);
    expect(latest['next_cursor']).toBe('next_1');

    const histStr = serializeToolResultForModel('query', huge, { historical: true });
    expect(histStr.length).toBeLessThanOrEqual(4_000);
    const hist = JSON.parse(histStr) as Record<string, unknown>;
    expect(hist['truncated']).toBe(true);
  });

  it('quantizes Current Date/Time to the minute and places it at the end for prompt cache stability', () => {
    const prompt = renderSystemPrompt({
      workspaceName: 'Acme',
      actingMemberName: 'Avi',
      currentDateIso: '2026-12-30T16:45:37.981Z',
      currentTimezone: 'Europe/Bucharest',
      recentNotes: [{ id: 'n1', category: 'fact', content: 'Client prefers email.' }],
    });
    const dynamic = prompt.split('--- Current Workspace Context ---')[1]!;
    expect(dynamic).toContain('Current Date/Time: 2026-12-30T16:45Z (Europe/Bucharest)');
    expect(dynamic).not.toContain('16:45:37');
    expect(dynamic.indexOf('Current Date/Time:')).toBeGreaterThan(dynamic.indexOf('Relevant Durable Notes'));
  });
});
