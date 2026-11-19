/**
 * One formatting owner for viewer-facing times, day separators and money.
 *
 * Inputs are the viewer's locale plus an explicit display timezone when the
 * product contract supplies one. No workspace display-timezone field exists
 * in @otis/contracts today (only member brief_timezone for brief schedules
 * and per-deadline source-member timezones), so callers pass `undefined` and
 * the device (viewer) zone applies. Brief, member and hardcoded zones are
 * never substituted silently; deadlines keep their server-side
 * source-member interpretation and only display through here.
 *
 * Display formatting never rewrites stored UTC instants or ledger facts.
 * Missing/invalid inputs render as empty strings, never "Invalid Date".
 * No currency is invented for a value that lacks one.
 */

import { quoteMajorUnits } from '@otis/contracts';

const SUPPORTED_APP_LANGUAGES = ['ro', 'hu', 'en'] as const;
export type AppLanguage = (typeof SUPPORTED_APP_LANGUAGES)[number];

/** Validates a language tag and keeps only the supported ro/hu/en base. */
export function parseAppLanguage(tag: string | null | undefined): AppLanguage | null {
  if (!tag) return null;
  const base = tag.trim().toLowerCase().split('-')[0] ?? '';
  return (SUPPORTED_APP_LANGUAGES as readonly string[]).includes(base) ? (base as AppLanguage) : null;
}

/** The viewer's locale for Intl display; falls back to en when unavailable. */
const resolvedLocales = new Map<string, string>();
export function viewerLocale(): string {
  try {
    const tag = navigator.language;
    if (typeof tag === 'string' && tag) {
      const hit = resolvedLocales.get(tag);
      if (hit) return hit;
      // Locale negotiation runs once per distinct tag; the fallback stays
      // uncached so a newly available Intl still resolves next call.
      if (Intl.DateTimeFormat.supportedLocalesOf([tag]).length > 0) {
        if (resolvedLocales.size < 8) resolvedLocales.set(tag, tag);
        return tag;
      }
    }
  } catch { /* Happy-dom and privacy-hardened browsers may lack Intl data. */ }
  return 'en';
}

/**
 * Bounded formatter cache (F12): one immutable Intl instance per
 * locale/options/timezone key. Only instances are shared — never formatted
 * labels — so midnight rollover and display semantics cannot change. Cache
 * misses construct (throwing for bad zones, which callers already map to
 * '') and failures are never stored.
 */
const MAX_CACHED_FORMATTERS = 16;
const dateTimeCache = new Map<string, Intl.DateTimeFormat>();
const numberCache = new Map<string, Intl.NumberFormat>();

function cachedDateTime(key: string, make: () => Intl.DateTimeFormat): Intl.DateTimeFormat {
  const hit = dateTimeCache.get(key);
  if (hit) return hit;
  const created = make();
  if (dateTimeCache.size >= MAX_CACHED_FORMATTERS) {
    const oldest = dateTimeCache.keys().next();
    if (!oldest.done) dateTimeCache.delete(oldest.value);
  }
  dateTimeCache.set(key, created);
  return created;
}

function cachedNumber(key: string, make: () => Intl.NumberFormat): Intl.NumberFormat {
  const hit = numberCache.get(key);
  if (hit) return hit;
  const created = make();
  if (numberCache.size >= MAX_CACHED_FORMATTERS) {
    const oldest = numberCache.keys().next();
    if (!oldest.done) numberCache.delete(oldest.value);
  }
  numberCache.set(key, created);
  return created;
}

function toDate(iso: string | null | undefined): Date | null {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Clock time in the viewer's locale and display zone; '' when unknown. */
export function formatClockTime(iso: string, locale?: string, timeZone?: string): string {
  const date = toDate(iso);
  if (!date) return '';
  try {
    const activeLocale = locale ?? viewerLocale();
    return cachedDateTime(`clock|${activeLocale}|${timeZone ?? ''}`, () => new Intl.DateTimeFormat(activeLocale, {
      hour: '2-digit',
      minute: '2-digit',
      ...(timeZone ? { timeZone } : {}),
    })).format(date);
  } catch { return ''; }
}

/** Day separator label in the viewer's locale and display zone. */
export function formatDayLabel(iso: string, locale?: string, timeZone?: string): string {
  const date = toDate(iso);
  if (!date) return '';
  try {
    const activeLocale = locale ?? viewerLocale();
    return cachedDateTime(`day|${activeLocale}|${timeZone ?? ''}`, () => new Intl.DateTimeFormat(activeLocale, {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      ...(timeZone ? { timeZone } : {}),
    })).format(date);
  } catch { return ''; }
}

/**
 * Calendar-date key compared in the display zone, not from UTC substrings,
 * so a UTC-midnight record lands on the viewer's correct local day.
 */
export function dayKeyInZone(iso: string, timeZone?: string): string {
  const date = toDate(iso);
  if (!date) return '';
  try {
    return cachedDateTime(`daykey|${timeZone ?? ''}`, () => new Intl.DateTimeFormat('en-CA', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      ...(timeZone ? { timeZone } : {}),
    })).format(date);
  } catch { return ''; }
}

/** Money with its actual unit; a missing currency renders as a plain number. */
export function formatMoney(amount: number, currency?: string | null, locale?: string): string {
  if (!Number.isFinite(amount)) return '';
  const activeLocale = locale ?? viewerLocale();
  if (!currency) {
    try {
      return cachedNumber(`plain|${activeLocale}`, () => new Intl.NumberFormat(activeLocale)).format(amount);
    } catch { return String(amount); }
  }
  try {
    return cachedNumber(`money|${activeLocale}|${currency}`, () => new Intl.NumberFormat(activeLocale, { style: 'currency', currency })).format(amount);
  } catch { return `${amount} ${currency}`; }
}

/**
 * Human-readable relative/local timestamp ("Today 14:20", "Yesterday", "Oct 12")
 * in the viewer's locale and zone, avoiding noisy raw toLocaleString() dumps.
 */
export function formatRelativeDateTime(iso: string | null | undefined, locale?: string, timeZone?: string): string {
  const date = toDate(iso);
  if (!date) return iso ? String(iso) : '';
  const now = new Date();
  const targetDay = dayKeyInZone(date.toISOString(), timeZone);
  const todayKey = dayKeyInZone(now.toISOString(), timeZone);
  const clock = formatClockTime(date.toISOString(), locale, timeZone);
  if (targetDay && todayKey && targetDay === todayKey) {
    return clock ? `Today · ${clock}` : 'Today';
  }
  const yesterday = new Date(now.getTime() - 86_400_000);
  const yesterdayKey = dayKeyInZone(yesterday.toISOString(), timeZone);
  if (targetDay && yesterdayKey && targetDay === yesterdayKey) {
    return clock ? `Yesterday · ${clock}` : 'Yesterday';
  }
  const day = formatDayLabel(date.toISOString(), locale, timeZone);
  return day && clock ? `${day} · ${clock}` : (day || date.toISOString().slice(0, 10));
}

/**
 * Timezone-aware local-date overdue check for open tasks/records.
 * Compares YYYY-MM-DD against the viewer's local calendar date (never UTC slice).
 */
export function isLocalDateOverdue(
  value: string | null | undefined,
  status?: string | null,
  timeZone?: string,
): boolean {
  if (!value) return false;
  const trimmed = value.trim();
  const isoDayMatch = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
  if (!isoDayMatch) return false;
  const lowered = (status ?? '').trim().toLowerCase();
  if (lowered === 'done' || lowered === 'completed' || lowered === 'cancelled' || lowered === 'won' || lowered === 'lost') {
    return false;
  }
  const todayKey = dayKeyInZone(new Date().toISOString(), timeZone);
  if (!todayKey) return false;
  return isoDayMatch[1]! < todayKey;
}

/** Formats arbitrary structured values cleanly without dumping raw JSON strings. */
export function formatStructuredValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return 'Unknown';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    const parts = value.map(formatStructuredValue).filter((s) => s && s !== 'Unknown');
    return parts.length > 0 ? parts.join(', ') : 'Unknown';
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj['currency'] === 'string' && typeof obj['amount'] === 'number') {
      const code = String(obj['currency']).toUpperCase();
      const major = Number(quoteMajorUnits(obj['amount'], code));
      const role = typeof obj['role'] === 'string' ? ` (${obj['role']})` : '';
      return `${formatMoney(Number.isFinite(major) ? major : obj['amount'], code)}${role}`;
    }
    if (typeof obj['local_date'] === 'string') {
      return obj['timezone'] ? `${obj['local_date']} (${obj['timezone']})` : String(obj['local_date']);
    }
    if (typeof obj['at'] === 'string') {
      return formatRelativeDateTime(String(obj['at']));
    }
    const summary = Object.entries(obj)
      .filter(([k, v]) => v !== null && v !== undefined && v !== '' && !/(^id$|_id$)/.test(k))
      .slice(0, 4)
      .map(([k, v]) => `${k.replaceAll('_', ' ')}: ${typeof v === 'object' ? formatStructuredValue(v) : String(v)}`)
      .join(' · ');
    return summary || 'Saved detail';
  }
  return String(value);
}
