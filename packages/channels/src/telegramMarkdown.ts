/**
 * Telegram native MessageEntity formatting for assistant Markdown, with no
 * parse_mode: user/model text remains literal (including raw HTML).
 */
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { splitTelegramText, TELEGRAM_MAX_PART_CHARS } from './telegramSend.js';

export interface TelegramTextEntity {
  type: 'bold' | 'italic' | 'strikethrough' | 'code' | 'pre' | 'text_link';
  offset: number;
  length: number;
  url?: string;
  language?: string;
}
export interface TelegramFormattedPart {
  text: string;
  entities: TelegramTextEntity[];
  /** Plain retry also preserves the target of inline links. */
  fallbackText?: string;
}
type MarkdownNode = {
  type: string;
  children?: MarkdownNode[];
  value?: string;
  url?: string;
  lang?: string | null;
  ordered?: boolean | null;
  start?: number | null;
  position?: { start: { offset?: number }; end: { offset?: number } };
};

function safeLink(value: string | undefined): string | null {
  if (!value || value.length > 2048) return null;
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password
      ? value : null;
  } catch {
    return null;
  }
}

/** Parse once before splitting so native entity ranges can be clipped at safe
 * UTF-16 boundaries without losing text or leaving incomplete markup. */
function render(source: string): TelegramFormattedPart {
  // Bound parse cost. Enormous input still travels in full, as plain text.
  const hasMarkup = ['*', '_', '~', '`', '['].some(m => source.includes(m))
    || /^[\t ]*(?:#{1,6}\s|>\s|[-+]\s|\d+\.\s|\|)/m.test(source);
  if (!source.trim() || source.length > 64_000 || !hasMarkup) return { text: source, entities: [] };
  try {
    const root: MarkdownNode = fromMarkdown(source, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
    let text = '';
    const entities: TelegramTextEntity[] = [];
    const write = (s: string) => { text += s; };
    const span = (type: TelegramTextEntity['type'], start: number, extra: Pick<TelegramTextEntity,'url'|'language'> = {}) => {
      const length = text.slice(start).trimEnd().length;
      if (length) entities.push({ type, offset: start, length, ...extra });
    };
    const literal = (node: MarkdownNode) => source.slice(node.position?.start.offset ?? 0, node.position?.end.offset ?? 0);
    const children = (node: MarkdownNode, separator = '', depth = 0) => {
      (node.children ?? []).forEach((child, index) => {
        if (index) write(separator);
        visit(child, depth + 1);
      });
    };
    const visit = (node: MarkdownNode, depth = 0): void => {
      if (depth > 64) throw new Error('markdown depth exceeds limit');
      const start = text.length;
      switch (node.type) {
        case 'root': children(node, '\n\n', depth); break;
        case 'paragraph':
        case 'tableCell': children(node, '', depth); break;
        case 'heading':
        case 'strong': children(node, '', depth); span('bold', start); break;
        case 'emphasis': children(node, '', depth); span('italic', start); break;
        case 'delete': children(node, '', depth); span('strikethrough', start); break;
        case 'inlineCode': write(node.value ?? ''); span('code', start); break;
        case 'code':
          write(node.value ?? '');
          span('pre', start, node.lang && /^[\w+-]{1,30}$/.test(node.lang) ? { language: node.lang } : {});
          break;
        case 'link': {
          const url = safeLink(node.url);
          if (!url) { write(literal(node)); break; }
          children(node, '', depth);
          if (text.length === start) write(url);
          span('text_link', start, { url });
          break;
        }
        case 'list':
          (node.children ?? []).forEach((item, index) => {
            if (index) write('\n');
            write(node.ordered ? String((node.start ?? 1) + index) + '. ' : '• ');
            children(item, '\n  ', depth + 1);
          });
          break;
        case 'blockquote':
          // Avoid illegal nested blockquote/link/code entities.
          write('│ '); children(node, '\n│ ', depth); break;
        case 'table': {
          const rows = node.children ?? [];
          if (rows.length === 0) break;
          const headerCells = (rows[0]?.children ?? []);
          const dataRows = rows.slice(1);
          if (dataRows.length === 0 || headerCells.length === 0) {
            children(node, '\n', depth);
            break;
          }
          // Render header labels as plain strings so they stay concise in mobile cards.
          const headerText = (cell: MarkdownNode): string => {
            if (typeof cell.value === 'string') return cell.value;
            return (cell.children ?? []).map(headerText).join('');
          };
          const headers = headerCells.map((cell) => headerText(cell).trim());
          dataRows.forEach((row, rowIdx) => {
            if (rowIdx > 0) write('\n\n');
            const cells = row.children ?? [];
            const titleCell = cells[0];
            if (titleCell) {
              const titleStart = text.length;
              children(titleCell, '', depth + 2);
              if (text.length > titleStart) span('bold', titleStart);
            }
            for (let c = 1; c < cells.length; c++) {
              const cell = cells[c]!;
              const label = headers[c] || '';
              write('\n• ');
              if (label) {
                const labelStart = text.length;
                write(label);
                span('bold', labelStart);
                write(': ');
              }
              children(cell, '', depth + 2);
            }
          });
          break;
        }
        case 'tableRow': children(node, ' | ', depth); break;
        case 'break': write('\n'); break;
        case 'thematicBreak': write('────────'); break;
        case 'text':
        case 'html': write(node.value ?? ''); break;
        default: write(literal(node)); // Preserve unsupported syntax, never fetch or execute it.
      }
    };
    visit(root);
    if (!text.trim()) return { text: source, entities: [] };

    // Telegram forbids overlapping code/pre and any other entity. Subtract
    // code ranges from other emphasis while retaining their remaining text.
    const code = entities.filter((e) => e.type === 'code' || e.type === 'pre');
    const normalized = entities.flatMap((entity) => {
      if (entity.type === 'code' || entity.type === 'pre') return [entity];
      let ranges = [entity];
      for (const c of code) {
        ranges = ranges.flatMap((r) => {
          const end = r.offset + r.length;
          const cEnd = c.offset + c.length;
          if (r.offset >= cEnd || end <= c.offset) return [r];
          const pieces: TelegramTextEntity[] = [];
          if (r.offset < c.offset) pieces.push({ ...r, length: c.offset - r.offset });
          if (end > cEnd) pieces.push({ ...r, offset: cEnd, length: end - cEnd });
          return pieces;
        });
      }
      return ranges;
    });
    return { text, entities: normalized };
  } catch {
    return { text: source, entities: [] };
  }
}

export function splitTelegramMarkdown(source: string, maxChars = TELEGRAM_MAX_PART_CHARS): TelegramFormattedPart[] {
  const { text, entities } = render(source);
  // Reserve room for a plaintext retry to include each inline link target.
  // If URLs alone are too large, keep the original Markdown literal instead
  // of silently losing content or exceeding Telegram's text limit.
  const urls = [...new Set(entities.flatMap(e => e.url ? [e.url] : []))];
  const reserve = urls.reduce((sum, url) => sum + 1 + url.length, 0);
  if (reserve && (maxChars - reserve < 128 || urls.length > 100)) {
    return splitTelegramText(source,maxChars).map(part => ({text:part,entities:[]}));
  }
  let partStart = 0;
  return splitTelegramText(text, maxChars - reserve).map((partText) => {
    const partEnd = partStart + partText.length;
    const local: TelegramTextEntity[] = [];
    for (const entity of entities) {
      const start = Math.max(entity.offset, partStart);
      const end = Math.min(entity.offset + entity.length, partEnd);
      if (end <= start) continue;
      const offset = start - partStart;
      const length = partText.slice(offset, end - partStart).trimEnd().length;
      if (length) local.push({ ...entity, offset, length });
    }
    partStart = partEnd;
    local.sort((a, b) => a.offset - b.offset || b.length - a.length);
    const seen = new Set<string>();
    const unique = local.filter((e) => {
      const key = [e.offset, e.length, e.type, e.url].join(':');
      if (seen.has(key)) return false;
      seen.add(key); return true;
    });
    // Keep link targets when decorative entities exceed Telegram's bound.
    const links = unique.filter(e => e.type === 'text_link');
    const decorative = unique.filter(e => e.type !== 'text_link');
    const selected = [...links.slice(0,100), ...decorative.slice(0,Math.max(0,100-links.length))]
      .sort((a,b)=>a.offset-b.offset || b.length-a.length);
    const fallbackUrls = [...new Set(links.flatMap(e => e.url && !partText.includes(e.url) ? [e.url] : []))];
    // All normal inline destinations are present as native entities; ensure
    // plaintext fallback retains them, too, within the reserved budget.
    const fallbackText = fallbackUrls.length ? partText + '\n' + fallbackUrls.join('\n') : undefined;
    return { text: partText, entities: selected, ...(fallbackText ? { fallbackText } : {}) };
  });
}
