import { describe, expect, it } from 'vitest';
import { splitTelegramMarkdown } from '../src/telegramMarkdown.js';

describe('Telegram native Markdown entities', () => {
  it('renders common formatting and uses UTF-16 entity offsets without parsing HTML', () => {
    const [part] = splitTelegramMarkdown('\u{1f600} **Bold** *italic* `/model` & <em>literal</em> [Link](https://example.com)');
    expect(part!.text).toBe('\u{1f600} Bold italic /model & <em>literal</em> Link');
    expect(part!.entities.map(e => [e.type, part!.text.slice(e.offset, e.offset + e.length)])).toEqual([
      ['bold','Bold'], ['italic','italic'], ['code','/model'], ['text_link','Link'],
    ]);
    expect(part!.entities[0]!.offset).toBe(3);
    expect(part!.entities.at(-1)!.url).toBe('https://example.com');
    expect(part!.fallbackText).toBe(part!.text+'\nhttps://example.com');
  });

  it('handles headings and lists, code blocks, and GFM strikethrough', () => {
    const [part] = splitTelegramMarkdown('# Title\n\n- **One**\n- ~~Two~~\n\n```ts\nconst a = 1;\n```');
    expect(part!.text).toBe('Title\n\n\u2022 One\n\u2022 Two\n\nconst a = 1;');
    expect(part!.entities.map(e => [e.type, part!.text.slice(e.offset,e.offset+e.length)])).toEqual([
      ['bold','Title'],['bold','One'],['strikethrough','Two'],['pre','const a = 1;'],
    ]);
    expect(part!.entities.at(-1)!.language).toBe('ts');
  });

  it('splits long nested spans without dropping content or cutting a surrogate pair', () => {
    const inside = '\u{1f600}x'.repeat(2700);
    const parts = splitTelegramMarkdown('**' + inside + '**');
    expect(parts.map(p=>p.text).join('')).toBe(inside);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      expect(part.text.length).toBeLessThanOrEqual(4000);
      expect(part.text).not.toMatch(/^[\udc00-\udfff]|[\ud800-\udbff]$/);
      expect(part.entities).toEqual([{ type:'bold', offset:0, length:part.text.length }]);
    }
  });

  it('does not nest code under emphasis and keeps malformed or unsafe text literal', () => {
    const [part] = splitTelegramMarkdown('**before `code` after**');
    const c = part!.entities.find(e => e.type==='code')!;
    expect(part!.entities.filter(e => e.type!=='code').every(e=>e.offset+e.length<=c.offset || e.offset>=c.offset+c.length)).toBe(true);
    const malformed = '**partial';
    expect(splitTelegramMarkdown(malformed)).toEqual([{text:malformed,entities:[]}]);
    const unsafe = '[click](javascript:alert(1))';
    expect(splitTelegramMarkdown(unsafe)).toEqual([{text:unsafe,entities:[]}]);
    expect(splitTelegramMarkdown('literal <>& "world"')).toEqual([{text:'literal <>& "world"',entities:[]}]);
  });

  it('renders GFM tables as mobile-scannable cards preserving links and UTF-16 offsets', () => {
    const md = '| Client | Status | Link |\n| --- | --- | --- |\n| Dan Bakery | Active | [Open](https://example.com/dan) |\n| Nord Studio | Quoted | €500 |';
    const [part] = splitTelegramMarkdown(md);
    expect(part!.text).toBe(
      'Dan Bakery\n• Status: Active\n• Link: Open\n\nNord Studio\n• Status: Quoted\n• Link: €500',
    );
    expect(part!.entities.map(e => [e.type, part!.text.slice(e.offset, e.offset + e.length)])).toEqual([
      ['bold', 'Dan Bakery'],
      ['bold', 'Status'],
      ['bold', 'Link'],
      ['text_link', 'Open'],
      ['bold', 'Nord Studio'],
      ['bold', 'Status'],
      ['bold', 'Link'],
    ]);
    expect(part!.entities.find(e => e.type === 'text_link')?.url).toBe('https://example.com/dan');
  });
});
