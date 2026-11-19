/**
 * @otis/worker/records/read
 * Shared authoritative records reader (R16 Slices B and E): the route, the
 * agent query tool, and dossier refreshes all read through this one owner,
 * so saved edits agree everywhere without duplicated mapping logic.
 */

import {
  BUILT_IN_RECORDS_LISTS,
  collectCalculationRefs,
  currencyFractionDigits,
  evaluateCalculationTree,
  fieldDisplayType,
  propertyCellVersion,
  quoteMajorUnits,
  taskDueVersionKey,
} from '@otis/contracts';
import type {
  CalculationInput,
  CalculationTree,
  ColumnType,
  RecordCell,
  RecordColumn,
  RecordHistoryItem,
  RecordList,
  RecordRow,
  RecordsResponse,
  RecordValue,
} from '@otis/contracts';
import { formatQuoteText } from '@otis/ledger';

/**
 * Format any stored RecordValue / structured JSON cell cleanly for human table display,
 * preventing raw JSON leaks in `row.cells` while keeping structured values in `row.record_cells`.
 */
export function formatRecordValueDisplay(
  value: unknown,
  columnType?: ColumnType,
  memberMap?: Record<string, string>,
): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === 'object') {
          return formatRecordValueDisplay(parsed, columnType, memberMap);
        }
      } catch {
        // Not valid JSON; render as plain string
      }
    }
    if (columnType === 'date' && /^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
      return trimmed.slice(0, 10);
    }
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '';
  }
  if (typeof value === 'boolean') {
    return value ? 'Yes' : 'No';
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (typeof obj['amount'] === 'number' && typeof obj['currency'] === 'string') {
      const currency = obj['currency'].trim().toUpperCase();
      if (obj['role'] === 'offered' || obj['role'] === 'expected') {
        return formatQuoteText(obj['amount'], currency, obj['role']);
      }
      const digits = currencyFractionDigits(currency);
      const major = quoteMajorUnits(obj['amount'], currency);
      return `${currency} ${major.toLocaleString('en-US', {
        minimumFractionDigits: digits,
        maximumFractionDigits: digits,
      })}`;
    }
    if (typeof obj['local_date'] === 'string') return obj['local_date'];
    if (typeof obj['instant'] === 'string') return obj['instant'].slice(0, 10);
    if (obj['kind'] === 'date' && typeof obj['local_date'] === 'string') return obj['local_date'];
    if (obj['kind'] === 'instant' && typeof obj['at'] === 'string') return obj['at'].slice(0, 10);
    if (typeof obj['text'] === 'string') return obj['text'];
    if (typeof obj['summary'] === 'string') return obj['summary'];
    if (typeof obj['notes'] === 'string') return obj['notes'];
    if (typeof obj['label'] === 'string') return obj['label'];
    if (typeof obj['name'] === 'string') return obj['name'];
    if (memberMap && typeof obj['user_id'] === 'string') {
      return memberMap[obj['user_id']] ?? obj['user_id'];
    }
    const entries = Object.entries(obj)
      .filter(([, entryVal]) => entryVal !== null && entryVal !== undefined && typeof entryVal !== 'object')
      .map(([k, entryVal]) => `${k}: ${String(entryVal)}`);
    return entries.join(', ');
  }
  return '';
}

/**
 * Resolve one stored cell into a calculation input. Text parses leniently
 * when numeric; anything else is missing, never zero.
 */
function toCalculationInput(value: RecordValue | undefined): CalculationInput {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return null;
  if (typeof value === 'string') {
    const numeric = Number(value);
    return value.trim() !== '' && Number.isFinite(numeric) ? numeric : null;
  }
  if ('amount' in value && 'currency' in value) {
    return { amount: value.amount, currency: String(value.currency) };
  }
  return null;
}

export interface RecordsReadQuery {
  list?: string;
  limit: number;
  cursor?: string;
  search: string;
  sortParam: string;
  status?: string;
}
const CORE_BUSINESS_KINDS = new Set([
  'lead',
  'client',
  'prospect',
  'contact',
  'person',
  'business',
  'company',
  'organization',
  'partner',
  'vendor',
  '',
]);

function isCoreBusinessEntity(kind?: string | null): boolean {
  return !kind || CORE_BUSINESS_KINDS.has(kind.toLowerCase());
}

/** Escape LIKE wildcards so search text matches literally. */
function likePattern(search: string): string {
  return `%${search.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
}

const LIKE_ESCAPE = `ESCAPE '\\'`;

/** Opaque keyset cursor: base64url JSON tuple. Invalid cursors restart at the first page. */
function encodeCursor(parts: Array<string | number>): string {
  const bytes = new TextEncoder().encode(JSON.stringify(parts));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeCursor(cursor: string | undefined, size: number): string[] | null {
  if (!cursor) return null;
  try {
    const padded = cursor.replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (!Array.isArray(parsed) || parsed.length !== size || !parsed.every((p) => typeof p === 'string')) return null;
    return parsed as string[];
  } catch {
    return null;
  }
}


export async function readRecordsPage(
  db: D1Database,
  workspaceId: string,
  query: RecordsReadQuery,
): Promise<RecordsResponse> {
  const selectedListId = query.list;
  const hasExplicitList = Boolean(selectedListId);
  const limit = query.limit;
  const cursor = query.cursor;
  const search = query.search;
  const statusFilter = (query.status ?? '').trim().toLowerCase();

    /**
     * Validated sort spec: `column:direction` against a per-list allowlist.
     * Unknown columns or directions fall back to the list default so a stale
     * client can never inject ordering SQL.
     */
    function parseSort(
      allowed: Record<string, unknown>,
      fallback: { column: string; dir: 'asc' | 'desc' },
    ): { column: string; dir: 'asc' | 'desc' } {
      const match = /^([A-Za-z0-9_-]{1,128}):(asc|desc)$/.exec(query.sortParam);
      const column = match?.[1];
      const dir = match?.[2];
      if (column && dir && Object.prototype.hasOwnProperty.call(allowed, column)) {
        return { column, dir: dir as 'asc' | 'desc' };
      }
      return fallback;
    }

    function decodeRankedCursor(
      cursorParam: string | undefined,
      numeric: boolean,
    ): { empty: number; val: string | number; id: string } | null {
      const parts = decodeCursor(cursorParam, 3);
      if (!parts) return null;
      const empty = Number(parts[0]);
      if (empty !== 0 && empty !== 1) return null;
      if (numeric) {
        const num = Number(parts[1]);
        if (!Number.isFinite(num)) return null;
        return { empty, val: num, id: parts[2]! };
      }
      return { empty, val: parts[1]!, id: parts[2]! };
    }

    // 1. Fetch workspace users to resolve assignee IDs to display names
    const usersResult = await db.prepare(
      `SELECT u.id, u.display_name FROM users u JOIN workspace_users wu ON wu.user_id = u.id WHERE wu.workspace_id = ?`,
    )
      .bind(workspaceId)
      .all<{ id: string; display_name: string | null }>();
    const memberMap: Record<string, string> = {};
    for (const u of usersResult.results || []) {
      memberMap[u.id] = u.display_name || 'Teammate';
    }

    // 2. Fetch workspace metadata and durable records definitions
    const [wsRow, listsResult, colsResult, defsResult] = await Promise.all([
      db.prepare(`SELECT business_revision FROM workspaces WHERE id = ?`)
        .bind(workspaceId)
        .first<{ business_revision: number }>(),
      db.prepare(
        `SELECT id, name, source_kind, status, revision FROM records_lists WHERE workspace_id = ? AND status = 'active' ORDER BY created_at ASC`,
      )
        .bind(workspaceId)
        .all<{ id: string; name: string; source_kind: string; status: string; revision: number }>(),
      db.prepare(
        `SELECT id, list_id, field_id, is_core, core_binding_json, position, visible, width FROM records_list_columns WHERE workspace_id = ? AND visible = 1 ORDER BY position ASC`,
      )
        .bind(workspaceId)
        .all<{
          id: string;
          list_id: string;
          field_id: string | null;
          is_core: number;
          core_binding_json: string | null;
          position: number;
          visible: number;
          width: number | null;
        }>(),
      db.prepare(
        `SELECT id, field_name, display_label, value_type, options_json, calculation_json, updated_at FROM field_defs WHERE workspace_id = ?`,
      )
        .bind(workspaceId)
        .all<{ id: string; field_name: string; display_label: string; value_type: string; options_json: string | null; calculation_json: string | null; updated_at: string }>()
        .catch(() => ({ results: [] as Array<{ id: string; field_name: string; display_label: string; value_type: string; options_json: string | null; calculation_json: string | null; updated_at: string }> })),
    ]);

    const durableLists = listsResult.results || [];
    const durableCols = colsResult.results || [];

    // Workspace field definitions: labels, storage types, and calculation
    // rules for durable custom columns. Keyed by short field name, which is
    // what columns and entity bindings reference.
    const fieldDefById = new Map<string, { name: string; value_type: string; options_json: string | null; calculation_json: string | null; updated_at: string }>();
    for (const d of (defsResult.results || []) as Array<{ id: string; field_name: string; display_label: string; value_type: string; options_json: string | null; calculation_json: string | null; updated_at: string }>) {
      fieldDefById.set(d.field_name, { name: d.display_label, value_type: d.value_type, options_json: d.options_json, calculation_json: d.calculation_json, updated_at: d.updated_at });
    }
    const fieldLabelById = new Map<string, string>();
    for (const [id, def] of fieldDefById) fieldLabelById.set(id, def.name);
    const durableColumnLabel = (fieldId: string | null, columnId: string): string => {
      if (fieldId && fieldLabelById.has(fieldId)) return fieldLabelById.get(fieldId)!;
      return columnId.replace(/_/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase());
    };
    const durableColumnType = (fieldId: string | null): ColumnType => {
      const def = fieldId ? fieldDefById.get(fieldId) : undefined;
      if (!def) return 'text';
      return fieldDisplayType({ value_type: def.value_type, options_json: def.options_json });
    };

    // Workspaces born after the 0030 migration (or tests seeding identity
    // late) own zero list rows: ensure the built-ins once, idempotently.
    // Archived lists count as present so a deliberate archive is never
    // resurrected by a read. Pre-0030 databases skip silently.
    if (durableLists.length === 0) {
      let totalLists: number | null = null;
      try {
        const counted = await db.prepare(
          `SELECT COUNT(*) AS n FROM records_lists WHERE workspace_id = ?`,
        ).bind(workspaceId).first<{ n: number }>();
        totalLists = counted?.n ?? 0;
      } catch (err) {
        if (!String(err).includes('no such table')) throw err;
      }
      if (totalLists === 0) {
        const nowEnsure = new Date().toISOString();
        await db.batch(
          BUILT_IN_RECORDS_LISTS.map((list) =>
            db.prepare(
              `INSERT OR IGNORE INTO records_lists (workspace_id, id, name, source_kind, status, revision, created_at, updated_at)
               VALUES (?, ?, ?, ?, 'active', 1, ?, ?)`,
            ).bind(workspaceId, list.id, list.name, list.source_kind, nowEnsure, nowEnsure),
          ),
        );
        const reseeded = await db.prepare(
          `SELECT id, name, source_kind, status, revision FROM records_lists WHERE workspace_id = ? AND status = 'active' ORDER BY created_at ASC`,
        ).bind(workspaceId).all<{ id: string; name: string; source_kind: string; status: string; revision: number }>();
        durableLists.push(...(reseeded.results || []));
      }
    }

    // Group durable columns by list_id
    const durableColsByList = new Map<string, typeof durableCols>();
    for (const col of durableCols) {
      let list = durableColsByList.get(col.list_id);
      if (!list) {
        list = [];
        durableColsByList.set(col.list_id, list);
      }
      list.push(col);
    }

    // 3. Entity Redirects for canonical resolution
    const redirectsResult = await db.prepare(
      'SELECT source_entity_id, target_entity_id FROM entity_redirects WHERE workspace_id = ?',
    )
      .bind(workspaceId)
      .all<{ source_entity_id: string; target_entity_id: string }>();

    const redirects = new Map(
      (redirectsResult.results ?? []).map((r) => [r.source_entity_id, r.target_entity_id]),
    );
    const canonical = (id: string) => {
      for (let depth = 0; depth < 32 && redirects.has(id); depth++) id = redirects.get(id)!;
      return id;
    };

    // 4. Hydrate entities if leads or all lists requested
    const shouldHydrateLeads = !hasExplicitList || selectedListId === 'leads';
    let leadRows: RecordRow[] = [];
    let leadColumns: RecordColumn[] = [];
    let leadsNextCursor: string | null = null;

    // Helper: entity row mapper
    const mapEntityRows = (
      rawEntities: Array<{
        id: string;
        name: string;
        kind: string;
        status: string;
        assigned_user_id: string | null;
        created_at: string;
        updated_at: string;
      }>,
      fieldsByEntity: Map<string, Array<{ field_name: string; value: string; semantic?: RecordValue; provenance?: string; revision?: number; updated_at?: string }>>,
      contactsByEntity: Map<string, Array<{ id: string; method: string; value: string; is_primary: number; state: string; revision?: number; updated_at?: string }>>,
      openTasksByEntity: Map<string, { title: string; due?: string }>,
      latestNotesByEntity: Map<string, { text: string; date: string; head_event_id: string }>,
      latestQuotesByEntity: Map<string, { quote: string; date: string; head_event_id: string; raw: { amount: number; currency: string; role: string } | null }>,
    ): RecordRow[] => {
      return rawEntities.map((e) => {
        const entityStatus = e.status || 'new';
        const cells: Record<string, string> = {
          name: e.name,
          status: entityStatus,
        };
        const recordCells: Record<string, RecordCell> = {
          name: {
            value: e.name,
            state: 'clear',
            version: propertyCellVersion('entity', 'name', e.name),
            binding: { kind: 'entity_property', property: 'name' },
            editable: true,
          },
          status: {
            value: entityStatus,
            state: 'clear',
            version: propertyCellVersion('entity', 'status', entityStatus),
            binding: { kind: 'entity_property', property: 'status' },
            editable: true,
          },
        };
        const prov: Record<string, string> = {};

        if (e.assigned_user_id) {
          const assigneeName = memberMap[e.assigned_user_id] ?? 'Teammate';
          cells.assignee = assigneeName;
          recordCells.assignee = {
            value: e.assigned_user_id,
            state: 'clear',
            version: propertyCellVersion('entity', 'assigned_user_id', e.assigned_user_id),
            binding: { kind: 'entity_property', property: 'assigned_user_id' },
            editable: true,
          };
        } else {
          recordCells.assignee = {
            value: null,
            state: 'clear',
            version: propertyCellVersion('entity', 'assigned_user_id', null),
            binding: { kind: 'entity_property', property: 'assigned_user_id' },
            editable: true,
          };
        }

        // Phone and email from entity_contacts
        const entContacts = contactsByEntity.get(e.id) || [];
        const phones = entContacts.filter((c) => c.method === 'phone');
        const emails = entContacts.filter((c) => c.method === 'email');

        if (phones.length > 0) {
          const primary = phones.find((c) => c.is_primary && c.state === 'active') || phones.find((c) => c.state === 'active');
          if (primary) {
            cells.phone = primary.value;
            recordCells.phone = {
              value: primary.value,
              state: 'clear',
              version: primary.updated_at || e.updated_at,
              binding: { kind: 'entity_contact', method: 'phone', contact_id: primary.id },
              editable: true,
            };
            prov.phone = 'Contact from business memory';
          } else if (phones.some((c) => c.state === 'disputed')) {
            cells.phone = 'Disputed';
            recordCells.phone = {
              value: 'Disputed',
              state: 'disputed',
              version: e.updated_at,
              binding: { kind: 'entity_contact', method: 'phone' },
              editable: true,
            };
          }
        }

        if (emails.length > 0) {
          const primary = emails.find((c) => c.is_primary && c.state === 'active') || emails.find((c) => c.state === 'active');
          if (primary) {
            cells.email = primary.value;
            recordCells.email = {
              value: primary.value,
              state: 'clear',
              version: primary.updated_at || e.updated_at,
              binding: { kind: 'entity_contact', method: 'email', contact_id: primary.id },
              editable: true,
            };
            prov.email = 'Contact from business memory';
          } else if (emails.some((c) => c.state === 'disputed')) {
            cells.email = 'Disputed';
            recordCells.email = {
              value: 'Disputed',
              state: 'disputed',
              version: e.updated_at,
              binding: { kind: 'entity_contact', method: 'email' },
              editable: true,
            };
          }
        }

        // Entity state fields. Legacy quote/note shadows are stashed: the
        // canonical interaction entry wins display below, and the legacy
        // field only fills in when no interaction exists, with its own
        // distinct entity_field binding.
        const fieldItems = fieldsByEntity.get(e.id) || [];
        let legacyQuoteField: { value: string; semantic: RecordValue; version: string; field_name: string } | null = null;
        let legacyNotesField: { value: string; version: string } | null = null;
        for (const item of fieldItems) {
          const key = item.field_name;
          const semanticVal = item.semantic ?? item.value;
          if (key === 'phone' && !cells.phone) {
            cells.phone = item.value;
            recordCells.phone = {
              value: item.value,
              state: 'clear',
              version: item.updated_at || e.updated_at,
              binding: { kind: 'entity_field', field_id: 'phone', field_name: 'phone' },
              editable: true,
            };
          } else if (key === 'email' && !cells.email) {
            cells.email = item.value;
            recordCells.email = {
              value: item.value,
              state: 'clear',
              version: item.updated_at || e.updated_at,
              binding: { kind: 'entity_field', field_id: 'email', field_name: 'email' },
              editable: true,
            };
          } else if (key === 'assigned_user_id') {
            if (!cells.assignee) {
              const val = item.value === 'Disputed' ? 'Disputed' : (memberMap[item.value] ?? '');
              cells.assignee = val;
              recordCells.assignee = {
                value: item.value,
                state: item.value === 'Disputed' ? 'disputed' : 'clear',
                version: propertyCellVersion('entity', 'assigned_user_id', e.assigned_user_id ?? null),
                binding: { kind: 'entity_property', property: 'assigned_user_id' },
                editable: true,
              };
            }
          } else if (key === 'preferred_language' || key === 'language') {
            cells.language = item.value;
            recordCells.language = {
              value: semanticVal,
              state: 'clear',
              version: item.updated_at || e.updated_at,
              binding: { kind: 'entity_field', field_id: key, field_name: key },
              editable: true,
            };
          } else if (key === 'quote' || key === 'deal_value' || key === 'value') {
            if (!legacyQuoteField) {
              legacyQuoteField = {
                value: item.value,
                semantic: semanticVal,
                version: item.updated_at || e.updated_at,
                field_name: key,
              };
            }
          } else if (key === 'access' || key === 'access_instructions') {
            cells.access = item.value;
            recordCells.access = {
              value: semanticVal,
              state: 'clear',
              version: item.updated_at || e.updated_at,
              binding: { kind: 'entity_field', field_id: key, field_name: key },
              editable: true,
            };
          } else if (key === 'notes' && !cells.notes) {
            if (!legacyNotesField) {
              legacyNotesField = { value: item.value, version: item.updated_at || e.updated_at };
            }
          } else if (key === 'company') {
            cells.company = item.value;
            recordCells.company = {
              value: semanticVal,
              state: 'clear',
              version: item.updated_at || e.updated_at,
              binding: { kind: 'entity_field', field_id: 'company', field_name: 'company' },
              editable: true,
            };
          } else if (key === 'address') {
            cells.address = item.value;
            recordCells.address = {
              value: semanticVal,
              state: 'clear',
              version: item.updated_at || e.updated_at,
              binding: { kind: 'entity_field', field_id: 'address', field_name: 'address' },
              editable: true,
            };
          } else if (key !== 'name' && key !== 'status' && key !== 'id' && key !== 'workspace_id') {
            cells[key] = item.value;
            recordCells[key] = {
              value: semanticVal,
              state: 'clear',
              version: item.updated_at || e.updated_at,
              binding: { kind: 'entity_field', field_id: key, field_name: key },
              editable: true,
            };
          }

          if (item.provenance) {
            prov[key] = item.provenance;
          }
        }

        // Ledger interactions (notes & quotes)
        if (!cells.notes && latestNotesByEntity.has(e.id)) {
          const note = latestNotesByEntity.get(e.id)!;
          cells.notes = note.text;
          recordCells.notes = {
            value: note.text,
            state: 'clear',
            version: note.head_event_id,
            binding: { kind: 'interaction', property: 'latest_note' },
            editable: true,
          };
          prov.notes = `Logged on ${note.date.slice(0, 10)}`;
        }

        if (!cells.value && latestQuotesByEntity.has(e.id)) {
          const quote = latestQuotesByEntity.get(e.id)!;
          cells.value = quote.quote;
          recordCells.value = {
            value: quote.raw ?? quote.quote,
            state: 'clear',
            version: quote.head_event_id,
            binding: { kind: 'interaction', property: 'latest_quote' },
            editable: true,
          };
          prov.value = `Quote from ${quote.date.slice(0, 10)}`;
        }

        // Legacy shadow fallbacks, only when no canonical entry exists.
        if (!cells.value && legacyQuoteField) {
          cells.value = legacyQuoteField.value;
          recordCells.value = {
            value: legacyQuoteField.semantic,
            state: 'clear',
            version: legacyQuoteField.version,
            binding: { kind: 'entity_field', field_id: legacyQuoteField.field_name, field_name: legacyQuoteField.field_name },
            editable: true,
          };
          prov.value = 'Legacy stored value';
        }
        if (!cells.notes && legacyNotesField) {
          cells.notes = legacyNotesField.value;
          recordCells.notes = {
            value: legacyNotesField.value,
            state: 'clear',
            version: legacyNotesField.version,
            binding: { kind: 'entity_field', field_id: 'notes', field_name: 'notes' },
            editable: true,
          };
          prov.notes = 'Legacy stored note';
        }

        // Open tasks / Next action (earliest effective due date)
        if (openTasksByEntity.has(e.id)) {
          const t = openTasksByEntity.get(e.id)!;
          cells.next_action = t.due ? `${t.title} (${t.due})` : t.title;
          recordCells.next_action = {
            value: t.due ? `${t.title} (${t.due})` : t.title,
            state: 'clear',
            version: e.updated_at,
            binding: { kind: 'task_property', property: 'title' },
            editable: false,
          };
          prov.next_action = 'Open task';
        }

        if (e.kind && e.kind !== 'lead') {
          cells.kind = e.kind.charAt(0).toUpperCase() + e.kind.slice(1);
          recordCells.kind = {
            value: cells.kind,
            state: 'clear',
            version: e.updated_at,
            binding: { kind: 'entity_property', property: 'kind' },
            editable: false,
          };
        }

        return {
          id: e.id,
          ref: { kind: 'entity', id: e.id },
          source: 'entity',
          lifecycle_token: e.updated_at,
          cells,
          record_cells: recordCells,
          ...(Object.keys(prov).length > 0 ? { provenance: prov } : {}),
        };
      });
    };

    const buildColumnsForRows = (rows: RecordRow[], isLeadsList: boolean): RecordColumn[] => {
      const hasData = (colId: string) =>
        rows.some((r) => r.cells[colId] && r.cells[colId].trim().length > 0);

      const cols: RecordColumn[] = [
        {
          id: 'name',
          name: isLeadsList ? 'Lead name' : 'Name',
          type: 'text',
          width: 200,
          is_core: true,
          isCore: true,
          binding: { kind: 'entity_property', property: 'name' },
          capabilities: { sortable: true, filterable: true, editable: true },
        },
        {
          id: 'status',
          name: 'Status',
          type: 'status',
          width: 120,
          is_core: true,
          isCore: true,
          options: ['new', 'warm', 'hot', 'won', 'cold', 'lost', 'deprioritized'],
          binding: { kind: 'entity_property', property: 'status' },
          capabilities: { sortable: true, filterable: true, editable: true },
        },
      ];

      if (isLeadsList) {
        cols.push({
          id: 'phone',
          name: 'Phone',
          type: 'phone',
          width: 160,
          is_core: true,
          isCore: true,
          binding: { kind: 'entity_contact', method: 'phone' },
          capabilities: { sortable: true, filterable: true, editable: true },
        });
        cols.push({
          id: 'email',
          name: 'Email',
          type: 'text',
          width: 180,
          binding: { kind: 'entity_contact', method: 'email' },
          capabilities: { sortable: true, filterable: true, editable: true },
        });
        cols.push({
          id: 'company',
          name: 'Company',
          type: 'text',
          width: 160,
          binding: { kind: 'entity_field', field_id: 'company', field_name: 'company' },
          capabilities: { sortable: true, filterable: true, editable: true },
        });
        cols.push({
          id: 'value',
          name: 'Deal value',
          type: 'currency',
          width: 130,
          binding: { kind: 'interaction', property: 'latest_quote' },
          capabilities: { sortable: true, filterable: true, editable: true },
        });
        cols.push({
          id: 'notes',
          name: 'Notes',
          type: 'text',
          width: 280,
          binding: { kind: 'interaction', property: 'latest_note' },
          capabilities: { sortable: true, filterable: true, editable: true },
        });
        cols.push({
          id: 'next_action',
          name: 'Next action',
          type: 'text',
          width: 200,
          capabilities: { sortable: true, filterable: true, editable: false },
        });
        cols.push({
          id: 'assignee',
          name: 'Assignee',
          type: 'text',
          width: 140,
          binding: { kind: 'entity_property', property: 'assigned_user_id' },
          capabilities: { sortable: true, filterable: true, editable: true },
        });
        cols.push({
          id: 'kind',
          name: 'Type',
          type: 'text',
          width: 110,
          binding: { kind: 'entity_property', property: 'kind' },
          capabilities: { sortable: true, filterable: true, editable: false },
        });
        cols.push({
          id: 'address',
          name: 'Address',
          type: 'text',
          width: 200,
          binding: { kind: 'entity_field', field_id: 'address', field_name: 'address' },
          capabilities: { sortable: true, filterable: true, editable: true },
        });
        cols.push({
          id: 'language',
          name: 'Language',
          type: 'text',
          width: 120,
          binding: { kind: 'entity_field', field_id: 'preferred_language', field_name: 'preferred_language' },
          capabilities: { sortable: true, filterable: true, editable: true },
        });
        cols.push({
          id: 'access',
          name: 'Access instructions',
          type: 'text',
          width: 240,
          binding: { kind: 'entity_field', field_id: 'access', field_name: 'access' },
          capabilities: { sortable: true, filterable: true, editable: true },
        });
        // Durable custom columns for this list survive even when empty: they
        // come from definitions, not from scanning the loaded page.
        for (const durable of durableColsByList.get('leads') ?? []) {
          const fieldId = durable.field_id || durable.id;
          if (cols.some((c) => c.id === fieldId)) continue;
          const def = fieldDefById.get(fieldId);
          const colType = durableColumnType(durable.field_id ?? fieldId);
          let options: string[] | undefined;
          if (def?.options_json) {
            try {
              const parsed = JSON.parse(def.options_json) as { choices?: unknown };
              if (Array.isArray(parsed.choices)) {
                options = parsed.choices.map((c) => String(c));
              }
            } catch {
              // ignore invalid options
            }
          }
          cols.push({
            id: fieldId,
            name: durableColumnLabel(durable.field_id ?? fieldId, fieldId),
            type: colType,
            width: durable.width || 160,
            ...(options ? { options } : {}),
            binding: { kind: 'entity_field', field_id: fieldId, field_name: fieldId },
            capabilities: { sortable: true, filterable: true, editable: !def?.calculation_json },
          });
        }
      } else {
        if (hasData('phone')) cols.push({ id: 'phone', name: 'Phone', type: 'phone', width: 160 });
        if (hasData('email')) cols.push({ id: 'email', name: 'Email', type: 'text', width: 180 });
        if (hasData('value')) cols.push({ id: 'value', name: 'Value', type: 'currency', width: 130 });
        if (hasData('notes')) cols.push({ id: 'notes', name: 'Notes', type: 'text', width: 280 });
        if (hasData('assignee')) cols.push({ id: 'assignee', name: 'Assignee', type: 'text', width: 140 });
      }

      // Legacy fallback for projection-only values without a durable
      // definition: display as text so old data stays visible. Durable
      // definitions above always win; no type is guessed from cell text.
      const knownIds = new Set(cols.map((c) => c.id));
      for (const row of rows) {
        for (const [cellKey, cellVal] of Object.entries(row.cells)) {
          if (!knownIds.has(cellKey) && cellVal && cellVal.trim().length > 0) {
            knownIds.add(cellKey);
            const def = fieldDefById.get(cellKey);
            cols.push({
              id: cellKey,
              name: def ? def.name : cellKey.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
              type: def ? durableColumnType(cellKey) : 'text',
              width: 160,
              binding: { kind: 'entity_field', field_id: cellKey, field_name: cellKey },
              capabilities: { sortable: true, filterable: true, editable: !def?.calculation_json },
            });
          }
        }
      }

      const seen = new Set<string>();
      return cols.filter((c) => {
        if (seen.has(c.id)) return false;
        seen.add(c.id);
        return true;
      });
    };

    // Hydrate leads if needed
    let allRawEntities: Array<{
      id: string;
      name: string;
      kind: string;
      status: string;
      assigned_user_id: string | null;
      created_at: string;
      updated_at: string;
      sort_empty?: number;
      sort_val?: string | number | null;
    }> = [];

    if (shouldHydrateLeads || !hasExplicitList) {
      // Keyset on (sort_empty, sort_val, id): stable under inserts and preserves
      // blank-last Excel ordering across any built-in or custom field_defs column.
      type LeadSortSpec = { expr: string; binds?: unknown[]; numeric?: boolean };
      const entitySortMap: Record<string, LeadSortSpec> = {
        created: { expr: 'e.created_at' },
        updated: { expr: 'e.updated_at' },
        name: { expr: 'lower(e.name)' },
        status: { expr: "lower(COALESCE(e.status, 'new'))" },
        kind: { expr: "lower(COALESCE(e.kind, 'lead'))" },
        assignee: {
          expr: `(SELECT lower(COALESCE(u.display_name, e.assigned_user_id, '')) FROM users u WHERE u.id = e.assigned_user_id LIMIT 1)`,
        },
        assigned_user_id: {
          expr: `(SELECT lower(COALESCE(u.display_name, e.assigned_user_id, '')) FROM users u WHERE u.id = e.assigned_user_id LIMIT 1)`,
        },
        phone: {
          expr: `COALESCE(
            (SELECT ec.value FROM entity_contacts ec WHERE ec.workspace_id = e.workspace_id AND ec.entity_id = e.id AND ec.method = 'phone' AND ec.state = 'active' ORDER BY ec.is_primary DESC, ec.updated_at ASC LIMIT 1),
            (SELECT es.value_text FROM entity_state es WHERE es.workspace_id = e.workspace_id AND es.entity_id = e.id AND es.field_name = 'phone' LIMIT 1)
          )`,
        },
        email: {
          expr: `COALESCE(
            (SELECT lower(ec.value) FROM entity_contacts ec WHERE ec.workspace_id = e.workspace_id AND ec.entity_id = e.id AND ec.method = 'email' AND ec.state = 'active' ORDER BY ec.is_primary DESC, ec.updated_at ASC LIMIT 1),
            (SELECT lower(es.value_text) FROM entity_state es WHERE es.workspace_id = e.workspace_id AND es.entity_id = e.id AND es.field_name = 'email' LIMIT 1)
          )`,
        },
        value: {
          expr: `COALESCE(
            (SELECT CAST(json_extract(i.head_value_json, '$.amount') AS REAL) FROM interaction_state i WHERE i.workspace_id = e.workspace_id AND i.entity_id = e.id AND i.kind = 'quote' AND i.state = 'active' ORDER BY i.occurred_at DESC, i.sequence DESC LIMIT 1),
            (SELECT CAST(COALESCE(json_extract(es.value_json, '$.amount'), es.value_text) AS REAL) FROM entity_state es WHERE es.workspace_id = e.workspace_id AND es.entity_id = e.id AND es.field_name IN ('quote', 'deal_value', 'value') LIMIT 1)
          )`,
          numeric: true,
        },
        notes: {
          expr: `COALESCE(
            (SELECT lower(COALESCE(json_extract(i.head_value_json, '$.text'), json_extract(ev.payload_json, '$.text'), json_extract(ev.payload_json, '$.summary'), '')) FROM interaction_state i LEFT JOIN events ev ON ev.workspace_id = i.workspace_id AND ev.id = i.head_event_id WHERE i.workspace_id = e.workspace_id AND i.entity_id = e.id AND i.kind = 'note' AND i.state = 'active' ORDER BY i.occurred_at DESC, i.sequence DESC LIMIT 1),
            (SELECT lower(es.value_text) FROM entity_state es WHERE es.workspace_id = e.workspace_id AND es.entity_id = e.id AND es.field_name IN ('notes', 'note') LIMIT 1)
          )`,
        },
        next_action: {
          expr: `(SELECT COALESCE(t.due_local_date, t.due_instant, lower(t.title)) FROM tasks t WHERE t.workspace_id = e.workspace_id AND t.entity_id = e.id AND t.status = 'open' ORDER BY CASE WHEN t.due_local_date IS NOT NULL THEN t.due_local_date WHEN t.due_instant IS NOT NULL THEN t.due_instant ELSE '9999-99-99' END ASC LIMIT 1)`,
        },
        company: {
          expr: `(SELECT lower(COALESCE(es.value_text, es.value_json)) FROM entity_state es WHERE es.workspace_id = e.workspace_id AND es.entity_id = e.id AND es.field_name = 'company' LIMIT 1)`,
        },
        address: {
          expr: `(SELECT lower(COALESCE(es.value_text, es.value_json)) FROM entity_state es WHERE es.workspace_id = e.workspace_id AND es.entity_id = e.id AND es.field_name = 'address' LIMIT 1)`,
        },
        language: {
          expr: `(SELECT lower(COALESCE(es.value_text, es.value_json)) FROM entity_state es WHERE es.workspace_id = e.workspace_id AND es.entity_id = e.id AND es.field_name IN ('preferred_language', 'language') ORDER BY CASE WHEN es.field_name = 'preferred_language' THEN 0 ELSE 1 END ASC LIMIT 1)`,
        },
        access: {
          expr: `(SELECT lower(COALESCE(es.value_text, es.value_json)) FROM entity_state es WHERE es.workspace_id = e.workspace_id AND es.entity_id = e.id AND es.field_name IN ('access', 'access_instructions') LIMIT 1)`,
        },
      };
      for (const [fieldName, def] of fieldDefById) {
        if (Object.prototype.hasOwnProperty.call(entitySortMap, fieldName)) continue;
        if (def.value_type === 'number') {
          entitySortMap[fieldName] = {
            expr: `(SELECT CAST(COALESCE(es.value_text, es.value_json) AS REAL) FROM entity_state es WHERE es.workspace_id = e.workspace_id AND es.entity_id = e.id AND es.field_name = ? LIMIT 1)`,
            binds: [fieldName],
            numeric: true,
          };
        } else if (def.value_type === 'currency') {
          entitySortMap[fieldName] = {
            expr: `(SELECT CAST(COALESCE(json_extract(es.value_json, '$.amount'), es.value_text) AS REAL) FROM entity_state es WHERE es.workspace_id = e.workspace_id AND es.entity_id = e.id AND es.field_name = ? LIMIT 1)`,
            binds: [fieldName],
            numeric: true,
          };
        } else if (def.value_type === 'date') {
          entitySortMap[fieldName] = {
            expr: `(SELECT COALESCE(json_extract(es.value_json, '$.local_date'), json_extract(es.value_json, '$.instant'), es.value_text) FROM entity_state es WHERE es.workspace_id = e.workspace_id AND es.entity_id = e.id AND es.field_name = ? LIMIT 1)`,
            binds: [fieldName],
          };
        } else {
          entitySortMap[fieldName] = {
            expr: `(SELECT lower(COALESCE(es.value_text, es.value_json)) FROM entity_state es WHERE es.workspace_id = e.workspace_id AND es.entity_id = e.id AND es.field_name = ? LIMIT 1)`,
            binds: [fieldName],
          };
        }
      }
      for (const durable of durableColsByList.get('leads') ?? []) {
        const fieldId = durable.field_id || durable.id;
        if (Object.prototype.hasOwnProperty.call(entitySortMap, fieldId)) continue;
        entitySortMap[fieldId] = {
          expr: `(SELECT lower(COALESCE(es.value_text, es.value_json)) FROM entity_state es WHERE es.workspace_id = e.workspace_id AND es.entity_id = e.id AND es.field_name = ? LIMIT 1)`,
          binds: [fieldId],
        };
      }

      const entitySort = parseSort(entitySortMap, { column: 'created', dir: 'asc' });
      const sortSpec = entitySortMap[entitySort.column]!;
      const isNumericLeadSort = Boolean(sortSpec.numeric);
      const entityDir = entitySort.dir === 'desc' ? 'DESC' : 'ASC';
      const entityCmp = entitySort.dir === 'desc' ? '<' : '>';
      const entityCursor = hasExplicitList && selectedListId === 'leads'
        ? decodeRankedCursor(cursor, isNumericLeadSort)
        : null;

      const leadEmptyExpr = isNumericLeadSort
        ? 'CASE WHEN raw_val IS NULL THEN 1 ELSE 0 END'
        : "CASE WHEN raw_val IS NULL OR raw_val = '' THEN 1 ELSE 0 END";
      const leadValExpr = isNumericLeadSort
        ? 'COALESCE(raw_val, 0.0)'
        : "COALESCE(CAST(raw_val AS TEXT), '')";

      let entSql = `WITH raw AS (
        SELECT e.id, e.name, e.kind, e.status, e.assigned_user_id, e.created_at, e.updated_at, (${sortSpec.expr}) AS raw_val
        FROM entities e
        WHERE e.workspace_id = ? AND e.status != 'deleted'
          AND (e.kind IS NULL OR lower(e.kind) IN ('lead','client','prospect','contact','person','business','company','organization','partner','vendor',''))
          AND NOT EXISTS (SELECT 1 FROM entity_redirects redirect WHERE redirect.workspace_id = e.workspace_id AND redirect.source_entity_id = e.id)`;
      const entBinds: unknown[] = [...(sortSpec.binds ?? []), workspaceId];
      if (statusFilter) {
        entSql += ` AND lower(e.status) = ?`;
        entBinds.push(statusFilter);
      }
      if (search) {
        const pattern = likePattern(search);
        entSql += ` AND (
          e.name LIKE ? ${LIKE_ESCAPE}
          OR e.id LIKE ? ${LIKE_ESCAPE}
          OR EXISTS (SELECT 1 FROM entity_contacts ec WHERE ec.workspace_id = e.workspace_id AND ec.entity_id = e.id AND ec.state != 'removed' AND ec.value LIKE ? ${LIKE_ESCAPE})
          OR EXISTS (SELECT 1 FROM entity_state es WHERE es.workspace_id = e.workspace_id AND es.entity_id = e.id AND (es.value_text LIKE ? ${LIKE_ESCAPE} OR es.value_json LIKE ? ${LIKE_ESCAPE}))
        )`;
        entBinds.push(pattern, pattern, pattern, pattern, pattern);
      }
      entSql += `
      ), ranked AS (
        SELECT id, name, kind, status, assigned_user_id, created_at, updated_at, ${leadEmptyExpr} AS sort_empty, ${leadValExpr} AS sort_val
        FROM raw
      )
      SELECT id, name, kind, status, assigned_user_id, created_at, updated_at, sort_empty, sort_val FROM ranked`;
      if (entityCursor) {
        entSql += ` WHERE (sort_empty > ? OR (sort_empty = ? AND (sort_val ${entityCmp} ? OR (sort_val = ? AND id ${entityCmp} ?))))`;
        entBinds.push(entityCursor.empty, entityCursor.empty, entityCursor.val, entityCursor.val, entityCursor.id);
      }
      entSql += ` ORDER BY sort_empty ASC, sort_val ${entityDir}, id ${entityDir} LIMIT ?`;
      entBinds.push(limit + 1);

      const entRes = await db.prepare(entSql).bind(...entBinds).all<{
        id: string;
        name: string;
        kind: string;
        status: string;
        assigned_user_id: string | null;
        created_at: string;
        updated_at: string;
        sort_empty: number;
        sort_val: string | number | null;
      }>();
      // Safety filters only: SQL already restricts to core non-redirect rows.
      allRawEntities = (entRes.results || []).filter((e) => canonical(e.id) === e.id);

      const hasMoreEntities = allRawEntities.length > limit;
      const pageRaw = allRawEntities.slice(0, limit);
      const targetEntities = pageRaw.filter((e) => isCoreBusinessEntity(e.kind));
      leadsNextCursor = hasMoreEntities && pageRaw.length > 0
        ? encodeCursor([
            String(pageRaw[pageRaw.length - 1]!.sort_empty ?? 0),
            String(pageRaw[pageRaw.length - 1]!.sort_val ?? ''),
            pageRaw[pageRaw.length - 1]!.id,
          ])
        : null;

      if (targetEntities.length > 0) {
        const entIds = targetEntities.map((e) => e.id);
        // Bound every statement under the 100-parameter limit: entity ID
        // lists chunk at 80 (81 bindings with workspace), and each chunk
        // contributes its own four reads merged below.
        const entIdChunks: string[][] = [];
        for (let i = 0; i < entIds.length; i += 80) entIdChunks.push(entIds.slice(i, i + 80));
        const chunkedReads: D1PreparedStatement[] = [];
        for (const chunk of entIdChunks) {
          const placeholders = chunk.map(() => '?').join(',');
          chunkedReads.push(
            db.prepare(
              `SELECT id, entity_id, method, value, is_primary, state, revision, updated_at
               FROM entity_contacts WHERE workspace_id = ? AND entity_id IN (${placeholders}) AND state != 'removed'
               ORDER BY is_primary DESC, updated_at ASC`,
            ).bind(workspaceId, ...chunk),
            db.prepare(
              `SELECT entity_id, field_name, state, value_text, value_json, provenance, revision, updated_at
               FROM entity_state WHERE workspace_id = ? AND entity_id IN (${placeholders})`,
            ).bind(workspaceId, ...chunk),
            db.prepare(
              `SELECT id, entity_id, title, status, due_kind, due_local_date, due_instant, snooze_until
               FROM tasks WHERE workspace_id = ? AND entity_id IN (${placeholders}) AND status = 'open'
               ORDER BY CASE WHEN due_local_date IS NOT NULL THEN due_local_date WHEN due_instant IS NOT NULL THEN due_instant ELSE '9999-99-99' END ASC`,
            ).bind(workspaceId, ...chunk),
            db.prepare(
              `SELECT i.entity_id, i.kind, i.occurred_at, i.head_event_id, i.head_value_json, e.payload_json AS head_payload_json
               FROM interaction_state i
               LEFT JOIN events e ON e.workspace_id = i.workspace_id AND e.id = i.head_event_id
               WHERE i.workspace_id = ? AND i.entity_id IN (${placeholders}) AND i.state = 'active'
               ORDER BY i.occurred_at DESC, i.sequence DESC`,
            ).bind(workspaceId, ...chunk),
          );
        }

        const batchResults = await db.batch(chunkedReads);
        if (batchResults.length !== chunkedReads.length) {
          throw new Error('Database batch query returned incomplete results');
        }
        const cRows: Array<{ id: string; entity_id: string; method: string; value: string; is_primary: number; state: string; revision?: number; updated_at?: string }> = [];
        const fRows: Array<{ entity_id: string; field_name: string; state: string; value_text: string | null; value_json: string | null; provenance: string; revision?: number; updated_at?: string }> = [];
        const tRows: Array<{ id: string; entity_id: string; title: string; status: string; due_kind: string | null; due_local_date: string | null; due_instant: string | null; snooze_until: string | null }> = [];
        const iRows: Array<{ entity_id: string; kind: string; occurred_at: string; head_event_id: string; head_value_json: string | null; head_payload_json: string | null }> = [];
        batchResults.forEach((result, index) => {
          const rows = ((result as unknown as { results?: Array<never> }).results ?? []) as never[];
          if (index % 4 === 0) cRows.push(...(rows as typeof cRows));
          else if (index % 4 === 1) fRows.push(...(rows as typeof fRows));
          else if (index % 4 === 2) tRows.push(...(rows as typeof tRows));
          else iRows.push(...(rows as typeof iRows));
        });
        const cRes = { results: cRows };
        const fRes = { results: fRows };
        const tRes = { results: tRows };
        const iRes = { results: iRows };

        const contactsByEnt = new Map<string, Array<{ id: string; method: string; value: string; is_primary: number; state: string; revision?: number; updated_at?: string }>>();
        for (const c of (cRes.results || []) as Array<{ id: string; entity_id: string; method: string; value: string; is_primary: number; state: string; revision?: number; updated_at?: string }>) {
          const id = canonical(c.entity_id);
          let list = contactsByEnt.get(id);
          if (!list) {
            list = [];
            contactsByEnt.set(id, list);
          }
          list.push(c);
        }

        const fieldsByEnt = new Map<string, Array<{ field_name: string; value: string; semantic?: RecordValue; provenance?: string; revision?: number; updated_at?: string }>>();
        for (const f of (fRes.results || []) as Array<{ entity_id: string; field_name: string; state: string; value_text: string | null; value_json: string | null; provenance: string; revision?: number; updated_at?: string }>) {
          const id = canonical(f.entity_id);
          let list = fieldsByEnt.get(id);
          if (!list) {
            list = [];
            fieldsByEnt.set(id, list);
          }
          const def = fieldDefById.get(f.field_name);
          const colType: ColumnType = def
            ? durableColumnType(f.field_name)
            : (f.field_name === 'quote' || f.field_name === 'deal_value' || f.field_name === 'value' ? 'currency' : 'text');
          let semantic: RecordValue | undefined;
          let display = '';
          if (f.state === 'disputed') {
            display = 'Disputed';
            semantic = 'Disputed';
          } else if (f.value_json) {
            try {
              const parsed = JSON.parse(f.value_json) as RecordValue;
              semantic = parsed;
              display = formatRecordValueDisplay(parsed, colType, memberMap);
            } catch {
              semantic = f.value_json;
              display = formatRecordValueDisplay(f.value_json, colType, memberMap);
            }
          } else if (f.value_text !== null && f.value_text !== undefined) {
            if (def?.value_type === 'number') {
              const num = Number(f.value_text);
              semantic = Number.isFinite(num) ? num : f.value_text;
            } else if (def?.value_type === 'boolean') {
              semantic = f.value_text === 'true' ? true : f.value_text === 'false' ? false : f.value_text;
            } else {
              semantic = f.value_text;
            }
            display = formatRecordValueDisplay(semantic, colType, memberMap);
          }
          list.push({
            field_name: f.field_name,
            value: display,
            semantic,
            provenance: f.provenance,
            revision: f.revision,
            updated_at: f.updated_at,
          });
        }

        const openTasksByEnt = new Map<string, { title: string; due?: string }>();
        for (const t of (tRes.results || []) as Array<{ entity_id: string; title: string; due_local_date: string | null; due_instant: string | null }>) {
          const id = canonical(t.entity_id);
          if (!openTasksByEnt.has(id)) {
            openTasksByEnt.set(id, {
              title: t.title,
              due: t.due_local_date || t.due_instant || undefined,
            });
          }
        }

        const notesByEnt = new Map<string, { text: string; date: string; head_event_id: string }>();
        const quotesByEnt = new Map<string, { quote: string; date: string; head_event_id: string; raw: { amount: number; currency: string; role: string } | null }>();
        for (const inter of (iRes.results || []) as Array<{ entity_id: string; kind: string; occurred_at: string; head_event_id: string; head_value_json: string | null; head_payload_json: string | null }>) {
          const id = canonical(inter.entity_id);
          // Note text lives on the head event payload; only quotes carry a
          // head_value_json snapshot on the lifecycle row.
          const headText = ((): string => {
            const sources = [inter.head_value_json, inter.head_payload_json];
            for (const source of sources) {
              if (!source) continue;
              try {
                const p = JSON.parse(source);
                const text = String(p['text'] || p['summary'] || p['notes'] || '');
                if (text) return text;
              } catch {
                // try the next source
              }
            }
            return '';
          })();
          if (inter.kind === 'note' && !notesByEnt.has(id) && headText) {
            notesByEnt.set(id, { text: headText, date: inter.occurred_at, head_event_id: inter.head_event_id });
          } else if (inter.kind === 'quote' && !quotesByEnt.has(id) && inter.head_value_json) {
            try {
              const p = JSON.parse(inter.head_value_json);
              if (typeof p['amount'] === 'number' && typeof p['currency'] === 'string') {
                const role = p['role'] === 'expected' ? 'expected' : 'offered';
                const formatted = formatQuoteText(p['amount'], p['currency'], role);
                quotesByEnt.set(id, {
                  quote: formatted,
                  date: inter.occurred_at,
                  head_event_id: inter.head_event_id,
                  raw: { amount: p['amount'], currency: p['currency'], role },
                });
              }
            } catch {
              // ignore
            }
          }
        }

        leadRows = mapEntityRows(targetEntities, fieldsByEnt, contactsByEnt, openTasksByEnt, notesByEnt, quotesByEnt);
      }
      leadColumns = buildColumnsForRows(leadRows, true);
    }

    // 5. Tasks list
    const shouldHydrateTasks = !hasExplicitList || selectedListId === 'tasks';
    let taskRows: RecordRow[] = [];
    let tasksNextCursor: string | null = null;
    if (shouldHydrateTasks) {
      const taskSortMap: Record<string, string> = {
        due: `COALESCE(t.due_local_date, t.due_instant)`,
        title: `lower(t.title)`,
        status: `lower(t.status)`,
        assignee: `(SELECT lower(COALESCE(u.display_name, t.assignee_user_id, '')) FROM users u WHERE u.id = t.assignee_user_id LIMIT 1)`,
        entity: `(SELECT lower(COALESCE(en.name, t.entity_id, '')) FROM entities en WHERE en.workspace_id = t.workspace_id AND en.id = t.entity_id LIMIT 1)`,
        created: `t.created_at`,
        updated: `t.updated_at`,
      };
      const taskSort = parseSort(taskSortMap, { column: 'due', dir: 'asc' });
      const taskDir = taskSort.dir === 'desc' ? 'DESC' : 'ASC';
      const taskCmp = taskSort.dir === 'desc' ? '<' : '>';
      const taskExpr = taskSortMap[taskSort.column]!;
      const taskCursor = hasExplicitList && selectedListId === 'tasks' ? decodeRankedCursor(cursor, false) : null;

      let taskSql = `WITH raw AS (
        SELECT t.id, t.entity_id, t.title, t.assignee_user_id, t.status, t.due_kind, t.due_local_date, t.due_instant, t.due_timezone, t.snooze_until, t.revision, t.created_at, t.updated_at,
               (${taskExpr}) AS raw_val
        FROM tasks t
        WHERE t.workspace_id = ?`;
      const taskBinds: unknown[] = [workspaceId];
      if (statusFilter) {
        taskSql += ` AND lower(t.status) = ?`;
        taskBinds.push(statusFilter);
      }
      if (search) {
        taskSql += ` AND (t.title LIKE ? ${LIKE_ESCAPE})`;
        taskBinds.push(likePattern(search));
      }
      taskSql += `
      ), ranked AS (
        SELECT id, entity_id, title, assignee_user_id, status, due_kind, due_local_date, due_instant, due_timezone, snooze_until, revision, created_at, updated_at,
               CASE WHEN raw_val IS NULL OR raw_val = '' THEN 1 ELSE 0 END AS sort_empty,
               COALESCE(CAST(raw_val AS TEXT), '') AS sort_val
        FROM raw
      )
      SELECT id, entity_id, title, assignee_user_id, status, due_kind, due_local_date, due_instant, due_timezone, snooze_until, revision, created_at, updated_at, sort_empty, sort_val FROM ranked`;
      if (taskCursor) {
        taskSql += ` WHERE (sort_empty > ? OR (sort_empty = ? AND (sort_val ${taskCmp} ? OR (sort_val = ? AND id ${taskCmp} ?))))`;
        taskBinds.push(taskCursor.empty, taskCursor.empty, taskCursor.val, taskCursor.val, taskCursor.id);
      }
      taskSql += ` ORDER BY sort_empty ASC, sort_val ${taskDir}, id ${taskDir} LIMIT ?`;
      taskBinds.push(limit + 1);

      const taskRes = await db.prepare(taskSql).bind(...taskBinds).all<{
        id: string;
        entity_id: string | null;
        title: string;
        assignee_user_id: string | null;
        status: string;
        due_kind: string | null;
        due_local_date: string | null;
        due_instant: string | null;
        due_timezone: string | null;
        snooze_until: string | null;
        revision: number;
        created_at: string;
        updated_at: string;
        sort_empty: number;
        sort_val: string;
      }>();

      const taskPage = (taskRes.results || []).slice(0, limit);
      if ((taskRes.results || []).length > limit && taskPage.length > 0) {
        const last = taskPage[taskPage.length - 1]!;
        tasksNextCursor = encodeCursor([String(last.sort_empty), String(last.sort_val ?? ''), last.id]);
      }

      taskRows = taskPage.map((t) => {
        const dueVal = t.due_local_date
          || (t.due_instant ? t.due_instant.slice(0, 10) : '')
          || (t.snooze_until ? `Snoozed until ${t.snooze_until.slice(0, 10)}` : '');
        const dueStructured: RecordValue = t.due_kind === 'date' && t.due_local_date && t.due_timezone
          ? { kind: 'date', local_date: t.due_local_date, timezone: t.due_timezone }
          : t.due_kind === 'instant' && t.due_instant && t.due_timezone
            ? { kind: 'instant', at: t.due_instant, timezone: t.due_timezone }
            : null;
        const dueKey = taskDueVersionKey(t.due_kind, t.due_local_date, t.due_instant, t.due_timezone);
        const assigneeVal = t.assignee_user_id ? (memberMap[t.assignee_user_id] ?? 'Teammate') : '';
        return {
          id: t.id,
          ref: { kind: 'task', id: t.id },
          source: 'task',
          lifecycle_token: t.updated_at,
          cells: {
            title: t.title,
            status: t.status,
            due: dueVal,
            assignee: assigneeVal,
            entity: t.entity_id || '',
          },
          record_cells: {
            title: { value: t.title, state: 'clear', version: propertyCellVersion('task', 'title', t.title), binding: { kind: 'task_property', property: 'title' }, editable: true },
            status: { value: t.status, state: 'clear', version: propertyCellVersion('task', 'status', t.status), binding: { kind: 'task_property', property: 'status' }, editable: true },
            due: { value: dueStructured, state: 'clear', version: propertyCellVersion('task', 'due', dueKey), binding: { kind: 'task_property', property: 'due' }, editable: true },
            assignee: { value: t.assignee_user_id || '', state: 'clear', version: propertyCellVersion('task', 'assignee_user_id', t.assignee_user_id ?? null), binding: { kind: 'task_property', property: 'assignee_user_id' }, editable: true },
          },
        };
      });
    }

    const taskColumns: RecordColumn[] = [
      { id: 'title', name: 'Task', type: 'text', width: 260, is_core: true, isCore: true, binding: { kind: 'task_property', property: 'title' }, capabilities: { sortable: true, filterable: true, editable: true } },
      { id: 'status', name: 'Status', type: 'status', width: 120, is_core: true, isCore: true, options: ['open', 'done', 'cancelled'], binding: { kind: 'task_property', property: 'status' }, capabilities: { sortable: true, filterable: true, editable: true } },
      { id: 'due', name: 'Due date', type: 'date', width: 140, binding: { kind: 'task_property', property: 'due' }, capabilities: { sortable: true, filterable: true, editable: true } },
      { id: 'assignee', name: 'Assignee', type: 'text', width: 140, binding: { kind: 'task_property', property: 'assignee_user_id' }, capabilities: { sortable: true, filterable: true, editable: true } },
      { id: 'entity', name: 'Related record', type: 'text', width: 180, capabilities: { sortable: true, filterable: true, editable: false } },
    ];

    // 6. Notes & interactions list
    const shouldHydrateNotes = !hasExplicitList || selectedListId === 'notes';
    let noteRows: RecordRow[] = [];
    let notesNextCursor: string | null = null;
    if (shouldHydrateNotes) {
      const noteSortMap: Record<string, string> = {
        occurred: `i.occurred_at`,
        date: `i.occurred_at`,
        type: `lower(i.kind)`,
        summary: `lower(COALESCE(json_extract(i.head_value_json, '$.text'), json_extract(e.payload_json, '$.text'), json_extract(e.payload_json, '$.summary'), i.kind))`,
        entity: `(SELECT lower(COALESCE(en.name, i.entity_id, '')) FROM entities en WHERE en.workspace_id = i.workspace_id AND en.id = i.entity_id LIMIT 1)`,
        actor: `COALESCE((SELECT lower(u.display_name) FROM users u WHERE u.id = e.actor_user_id LIMIT 1), lower(e.actor_kind), '')`,
      };
      const noteSort = parseSort(noteSortMap, { column: 'occurred', dir: 'desc' });
      const noteDir = noteSort.dir === 'desc' ? 'DESC' : 'ASC';
      const noteCmp = noteSort.dir === 'desc' ? '<' : '>';
      const noteExpr = noteSortMap[noteSort.column]!;
      const noteCursor = hasExplicitList && selectedListId === 'notes' ? decodeRankedCursor(cursor, false) : null;
      let noteSql = `WITH raw AS (
        SELECT i.root_event_id AS id, i.root_event_id, i.head_event_id, i.entity_id, i.kind, i.occurred_at, i.sequence, i.head_value_json, e.actor_kind, e.actor_user_id, e.payload_json,
               (${noteExpr}) AS raw_val
        FROM interaction_state i
        JOIN events e ON e.workspace_id = i.workspace_id AND e.id = i.head_event_id
        WHERE i.workspace_id = ? AND i.state = 'active'`;
      const noteBinds: unknown[] = [workspaceId];
      if (search) {
        noteSql += ` AND (e.payload_json LIKE ? ${LIKE_ESCAPE})`;
        noteBinds.push(likePattern(search));
      }
      noteSql += `
      ), ranked AS (
        SELECT id, root_event_id, head_event_id, entity_id, kind, occurred_at, sequence, head_value_json, actor_kind, actor_user_id, payload_json,
               CASE WHEN raw_val IS NULL OR raw_val = '' THEN 1 ELSE 0 END AS sort_empty,
               COALESCE(CAST(raw_val AS TEXT), '') AS sort_val
        FROM raw
      )
      SELECT id, root_event_id, head_event_id, entity_id, kind, occurred_at, sequence, head_value_json, actor_kind, actor_user_id, payload_json, sort_empty, sort_val FROM ranked`;
      if (noteCursor) {
        noteSql += ` WHERE (sort_empty > ? OR (sort_empty = ? AND (sort_val ${noteCmp} ? OR (sort_val = ? AND id ${noteCmp} ?))))`;
        noteBinds.push(noteCursor.empty, noteCursor.empty, noteCursor.val, noteCursor.val, noteCursor.id);
      }
      noteSql += ` ORDER BY sort_empty ASC, sort_val ${noteDir}, id ${noteDir} LIMIT ?`;
      noteBinds.push(limit + 1);

      const noteRes = await db.prepare(noteSql).bind(...noteBinds).all<{
        id: string;
        root_event_id: string;
        head_event_id: string;
        entity_id: string | null;
        kind: string;
        occurred_at: string;
        sequence: number;
        head_value_json: string | null;
        actor_kind: string;
        actor_user_id: string | null;
        payload_json: string;
        sort_empty: number;
        sort_val: string;
      }>();

      const notePage = (noteRes.results || []).slice(0, limit);
      if ((noteRes.results || []).length > limit && notePage.length > 0) {
        const lastNote = notePage[notePage.length - 1]!;
        notesNextCursor = encodeCursor([String(lastNote.sort_empty), String(lastNote.sort_val ?? ''), lastNote.id]);
      }

      noteRows = notePage.map((ev) => {
        let summary = '';
        try {
          const p = JSON.parse(ev.head_value_json || ev.payload_json);
          summary = String(p['text'] || p['summary'] || p['notes'] || p['description'] || ev.kind);
          if (ev.kind === 'quote' && typeof p['amount'] === 'number' && typeof p['currency'] === 'string' && typeof p['role'] === 'string') {
            const quote = formatQuoteText(p['amount'], p['currency'], p['role']);
            summary = summary === 'quote' ? quote : `${quote} · ${summary}`;
          }
        } catch {
          summary = ev.kind;
        }

        const actorName = ev.actor_user_id ? (memberMap[ev.actor_user_id] ?? 'Teammate') : (ev.actor_kind === 'system' ? 'Otis' : '');

        return {
          id: ev.root_event_id,
          ref: { kind: 'interaction', id: ev.root_event_id },
          source: 'interaction',
          lifecycle_token: ev.head_event_id,
          cells: {
            date: ev.occurred_at.slice(0, 10),
            type: ev.kind,
            summary,
            entity: ev.entity_id || '',
            actor: actorName,
          },
          record_cells: {
            date: { value: ev.occurred_at, state: 'clear', version: ev.occurred_at, binding: { kind: 'interaction', property: 'latest_note' }, editable: false },
            type: { value: ev.kind, state: 'clear', version: ev.occurred_at, binding: { kind: 'interaction', property: 'latest_note' }, editable: false },
            summary: { value: summary, state: 'clear', version: ev.head_event_id, binding: { kind: 'interaction', property: 'latest_note' }, editable: true },
            entity: { value: ev.entity_id || '', state: 'clear', version: ev.occurred_at, binding: { kind: 'interaction', property: 'latest_note' }, editable: false },
            actor: { value: actorName, state: 'clear', version: ev.occurred_at, binding: { kind: 'interaction', property: 'latest_note' }, editable: false },
          },
        };
      });
    }

    const noteColumns: RecordColumn[] = [
      { id: 'date', name: 'Date', type: 'text', width: 160, is_core: true, isCore: true, capabilities: { sortable: true, filterable: true, editable: false } },
      { id: 'type', name: 'Type', type: 'text', width: 110, is_core: true, isCore: true, capabilities: { sortable: true, filterable: true, editable: false } },
      { id: 'summary', name: 'Summary / note', type: 'text', width: 340, is_core: true, isCore: true, binding: { kind: 'interaction', property: 'latest_note' }, capabilities: { sortable: true, filterable: true, editable: true } },
      { id: 'entity', name: 'Related record', type: 'text', width: 180, capabilities: { sortable: true, filterable: true, editable: false } },
      { id: 'actor', name: 'Logged by', type: 'text', width: 140, capabilities: { sortable: true, filterable: true, editable: false } },
    ];

    // 7. Drafts list
    const shouldHydrateDrafts = !hasExplicitList || selectedListId === 'drafts';
    let draftRows: RecordRow[] = [];
    let draftsNextCursor: string | null = null;
    if (shouldHydrateDrafts) {
      const draftSortMap: Record<string, string> = {
        updated: `d.updated_at`,
        title: `lower(d.content_text)`,
        content: `lower(d.content_text)`,
        channel: `lower(d.channel)`,
        recipient: `lower(COALESCE(d.recipient_address, ''))`,
        entity: `(SELECT lower(COALESCE(en.name, d.entity_id, '')) FROM entities en WHERE en.workspace_id = d.workspace_id AND en.id = d.entity_id LIMIT 1)`,
      };
      const draftSort = parseSort(draftSortMap, { column: 'updated', dir: 'desc' });
      const draftDir = draftSort.dir === 'desc' ? 'DESC' : 'ASC';
      const draftCmp = draftSort.dir === 'desc' ? '<' : '>';
      const draftExpr = draftSortMap[draftSort.column]!;
      const draftCursor = hasExplicitList && selectedListId === 'drafts' ? decodeRankedCursor(cursor, false) : null;
      let draftSql = `WITH raw AS (
        SELECT d.id, d.entity_id, d.channel, d.recipient_address, d.content_text, d.updated_at,
               (${draftExpr}) AS raw_val
        FROM draft_projections d
        WHERE d.workspace_id = ? AND d.status != 'archived'`;
      const draftBinds: unknown[] = [workspaceId];
      if (search) {
        draftSql += ` AND (d.content_text LIKE ? ${LIKE_ESCAPE})`;
        draftBinds.push(likePattern(search));
      }
      draftSql += `
      ), ranked AS (
        SELECT id, entity_id, channel, recipient_address, content_text, updated_at,
               CASE WHEN raw_val IS NULL OR raw_val = '' THEN 1 ELSE 0 END AS sort_empty,
               COALESCE(CAST(raw_val AS TEXT), '') AS sort_val
        FROM raw
      )
      SELECT id, entity_id, channel, recipient_address, content_text, updated_at, sort_empty, sort_val FROM ranked`;
      if (draftCursor) {
        draftSql += ` WHERE (sort_empty > ? OR (sort_empty = ? AND (sort_val ${draftCmp} ? OR (sort_val = ? AND id ${draftCmp} ?))))`;
        draftBinds.push(draftCursor.empty, draftCursor.empty, draftCursor.val, draftCursor.val, draftCursor.id);
      }
      draftSql += ` ORDER BY sort_empty ASC, sort_val ${draftDir}, id ${draftDir} LIMIT ?`;
      draftBinds.push(limit + 1);

      const draftRes = await db.prepare(draftSql).bind(...draftBinds).all<{
        id: string;
        entity_id: string | null;
        channel: string;
        recipient_address: string | null;
        content_text: string;
        updated_at: string;
        sort_empty: number;
        sort_val: string;
      }>();

      const draftPage = (draftRes.results || []).slice(0, limit);
      if ((draftRes.results || []).length > limit && draftPage.length > 0) {
        const lastDraft = draftPage[draftPage.length - 1]!;
        draftsNextCursor = encodeCursor([
          String(lastDraft.sort_empty),
          String(lastDraft.sort_val ?? ''),
          lastDraft.id,
        ]);
      }

      draftRows = draftPage.map((d) => ({
        id: d.id,
        ref: { kind: 'draft', id: d.id },
        source: 'draft',
        lifecycle_token: d.updated_at,
        cells: {
          channel: d.channel,
          recipient: d.recipient_address || '',
          content: d.content_text,
          entity: d.entity_id || '',
        },
        record_cells: {
          channel: { value: d.channel, state: 'clear', version: propertyCellVersion('draft', 'channel', d.channel), binding: { kind: 'draft_property', property: 'channel' }, editable: true },
          recipient: { value: d.recipient_address || '', state: 'clear', version: propertyCellVersion('draft', 'recipient_address', d.recipient_address ?? null), binding: { kind: 'draft_property', property: 'recipient_address' }, editable: true },
          content: { value: d.content_text, state: 'clear', version: propertyCellVersion('draft', 'content_text', d.content_text), binding: { kind: 'draft_property', property: 'content_text' }, editable: true },
          entity: { value: d.entity_id || '', state: 'clear', version: propertyCellVersion('draft', 'entity_id', d.entity_id ?? null), binding: { kind: 'draft_property', property: 'content_text' }, editable: false },
        },
      }));
    }

    const draftColumns: RecordColumn[] = [
      { id: 'channel', name: 'Channel', type: 'text', width: 120, is_core: true, isCore: true, binding: { kind: 'draft_property', property: 'channel' }, capabilities: { sortable: true, filterable: true, editable: true } },
      { id: 'recipient', name: 'Recipient', type: 'text', width: 180, binding: { kind: 'draft_property', property: 'recipient_address' }, capabilities: { sortable: true, filterable: true, editable: true } },
      { id: 'content', name: 'Draft message', type: 'text', width: 360, is_core: true, isCore: true, binding: { kind: 'draft_property', property: 'content_text' }, capabilities: { sortable: true, filterable: true, editable: true } },
      { id: 'entity', name: 'Related record', type: 'text', width: 180, capabilities: { sortable: true, filterable: true, editable: false } },
    ];

    // 8. Custom lists (from records_lists or non-core entity kinds)
    const customLists: RecordList[] = [];
    const handledListIds = new Set(['leads', 'tasks', 'notes', 'drafts']);

    for (const dList of durableLists) {
      if (handledListIds.has(dList.id)) continue;
      handledListIds.add(dList.id);

      const shouldHydrateCustom = !hasExplicitList || selectedListId === dList.id;
      let rows: RecordRow[] = [];
      let customNextCursor: string | null = null;
      const cols: RecordColumn[] = (durableColsByList.get(dList.id) || []).map((c) => {
        const fieldId = c.field_id || c.id;
        const def = c.field_id ? fieldDefById.get(c.field_id) : undefined;
        const columnType = durableColumnType(c.field_id);
        let calculation: RecordColumn['calculation'];
        if (def?.calculation_json) {
          try {
            const parsed = JSON.parse(def.calculation_json) as { description?: string };
            calculation = {
              expression: '',
              description: typeof parsed.description === 'string' ? parsed.description : 'Calculated value',
            };
          } catch {
            calculation = { expression: '', description: 'Calculated value' };
          }
        }
        let options: string[] | undefined;
        if (def?.options_json) {
          try {
            const parsed = JSON.parse(def.options_json) as { choices?: unknown };
            if (Array.isArray(parsed.choices)) {
              options = parsed.choices.map((ch) => String(ch));
            }
          } catch {
            // ignore invalid options
          }
        }
        return {
          id: fieldId,
          name: durableColumnLabel(c.field_id, fieldId),
          type: columnType,
          width: c.width || 160,
          is_core: c.is_core === 1,
          isCore: c.is_core === 1,
          ...(options ? { options } : {}),
          binding: { kind: 'custom_row_value', column_id: fieldId },
          capabilities: { sortable: calculation === undefined, filterable: true, editable: calculation === undefined },
          ...(calculation ? { calculation } : {}),
        };
      });

      if (shouldHydrateCustom && dList.source_kind === 'custom') {
        type CustomSortSpec = { expr: string; binds?: unknown[]; numeric?: boolean };
        const customSortMap: Record<string, CustomSortSpec> = {
          created: { expr: 'r.created_at' },
          updated: { expr: 'r.updated_at' },
        };
        for (const col of cols) {
          if (col.calculation) continue;
          const def = fieldDefById.get(col.id);
          if (def?.value_type === 'number') {
            customSortMap[col.id] = {
              expr: `(SELECT CAST(COALESCE(rv.value_text, rv.value_json) AS REAL) FROM records_values rv WHERE rv.workspace_id = r.workspace_id AND rv.row_id = r.id AND rv.column_id = ? LIMIT 1)`,
              binds: [col.id],
              numeric: true,
            };
          } else if (def?.value_type === 'currency') {
            customSortMap[col.id] = {
              expr: `(SELECT CAST(COALESCE(json_extract(rv.value_json, '$.amount'), rv.value_text) AS REAL) FROM records_values rv WHERE rv.workspace_id = r.workspace_id AND rv.row_id = r.id AND rv.column_id = ? LIMIT 1)`,
              binds: [col.id],
              numeric: true,
            };
          } else if (def?.value_type === 'date') {
            customSortMap[col.id] = {
              expr: `(SELECT COALESCE(json_extract(rv.value_json, '$.local_date'), json_extract(rv.value_json, '$.instant'), rv.value_text) FROM records_values rv WHERE rv.workspace_id = r.workspace_id AND rv.row_id = r.id AND rv.column_id = ? LIMIT 1)`,
              binds: [col.id],
            };
          } else {
            customSortMap[col.id] = {
              expr: `(SELECT lower(COALESCE(rv.value_text, rv.value_json)) FROM records_values rv WHERE rv.workspace_id = r.workspace_id AND rv.row_id = r.id AND rv.column_id = ? LIMIT 1)`,
              binds: [col.id],
            };
          }
        }
        const customSort = parseSort(customSortMap, { column: 'created', dir: 'asc' });
        const customSortSpec = customSortMap[customSort.column]!;
        const isNumericCustomSort = Boolean(customSortSpec.numeric);
        const customDir = customSort.dir === 'desc' ? 'DESC' : 'ASC';
        const customCmp = customSort.dir === 'desc' ? '<' : '>';
        const customCursor = hasExplicitList && selectedListId === dList.id
          ? decodeRankedCursor(cursor, isNumericCustomSort)
          : null;
        const customEmptyExpr = isNumericCustomSort
          ? 'CASE WHEN raw_val IS NULL THEN 1 ELSE 0 END'
          : "CASE WHEN raw_val IS NULL OR raw_val = '' THEN 1 ELSE 0 END";
        const customValExpr = isNumericCustomSort
          ? 'COALESCE(raw_val, 0.0)'
          : "COALESCE(CAST(raw_val AS TEXT), '')";

        let customSql = `WITH raw AS (
          SELECT r.id, r.created_at, r.updated_at, (${customSortSpec.expr}) AS raw_val
          FROM records_rows r
          WHERE r.workspace_id = ? AND r.list_id = ? AND r.status = 'active'`;
        const customBinds: unknown[] = [...(customSortSpec.binds ?? []), workspaceId, dList.id];
        if (search) {
          const pattern = likePattern(search);
          customSql += ` AND EXISTS (SELECT 1 FROM records_values rv WHERE rv.workspace_id = r.workspace_id AND rv.row_id = r.id AND (rv.value_text LIKE ? ${LIKE_ESCAPE} OR rv.value_json LIKE ? ${LIKE_ESCAPE}))`;
          customBinds.push(pattern, pattern);
        }
        customSql += `
        ), ranked AS (
          SELECT id, created_at, updated_at, ${customEmptyExpr} AS sort_empty, ${customValExpr} AS sort_val
          FROM raw
        )
        SELECT id, created_at, updated_at, sort_empty, sort_val FROM ranked`;
        if (customCursor) {
          customSql += ` WHERE (sort_empty > ? OR (sort_empty = ? AND (sort_val ${customCmp} ? OR (sort_val = ? AND id ${customCmp} ?))))`;
          customBinds.push(customCursor.empty, customCursor.empty, customCursor.val, customCursor.val, customCursor.id);
        }
        customSql += ` ORDER BY sort_empty ASC, sort_val ${customDir}, id ${customDir} LIMIT ?`;
        customBinds.push(limit + 1);
        const rowRes = await db.prepare(customSql).bind(...customBinds)
          .all<{ id: string; created_at: string; updated_at: string; sort_empty: number; sort_val: string | number | null }>();

        const customItems = (rowRes.results || []).slice(0, limit);
        if ((rowRes.results || []).length > limit && customItems.length > 0) {
          const lastCustom = customItems[customItems.length - 1]!;
          customNextCursor = encodeCursor([
            String(lastCustom.sort_empty),
            String(lastCustom.sort_val ?? ''),
            lastCustom.id,
          ]);
        }
        const customRowItems = customItems;
        if (customRowItems.length > 0) {
          const rowIds = customRowItems.map((r) => r.id);
          // Bound each statement under the 100-parameter limit.
          const valRows: Array<{ row_id: string; column_id: string; value_text: string | null; value_json: string | null; updated_at: string }> = [];
          for (let i = 0; i < rowIds.length; i += 80) {
            const chunk = rowIds.slice(i, i + 80);
            const placeholders = chunk.map(() => '?').join(',');
            const valRes = await db.prepare(
              `SELECT row_id, column_id, value_text, value_json, updated_at FROM records_values WHERE workspace_id = ? AND row_id IN (${placeholders})`,
            ).bind(workspaceId, ...chunk).all<{ row_id: string; column_id: string; value_text: string | null; value_json: string | null; updated_at: string }>();
            valRows.push(...(valRes.results || []));
          }

          const valuesByRow = new Map<string, Record<string, string>>();
          const recordCellsByRow = new Map<string, Record<string, RecordCell>>();
          for (const v of valRows) {
            let rowMap = valuesByRow.get(v.row_id);
            if (!rowMap) {
              rowMap = {};
              valuesByRow.set(v.row_id, rowMap);
            }
            let rcMap = recordCellsByRow.get(v.row_id);
            if (!rcMap) {
              rcMap = {};
              recordCellsByRow.set(v.row_id, rcMap);
            }
            const def = fieldDefById.get(v.column_id);
            const colType = def ? durableColumnType(v.column_id) : 'text';
            let semanticValue: RecordCell['value'] = null;
            if (v.value_json) {
              try {
                semanticValue = JSON.parse(v.value_json) as RecordCell['value'];
              } catch {
                semanticValue = v.value_json;
              }
            } else if (v.value_text !== null && v.value_text !== undefined) {
              if (def?.value_type === 'number') {
                const n = Number(v.value_text);
                semanticValue = Number.isFinite(n) ? n : v.value_text;
              } else if (def?.value_type === 'boolean') {
                semanticValue = v.value_text === 'true' ? true : v.value_text === 'false' ? false : v.value_text;
              } else {
                semanticValue = v.value_text;
              }
            }
            rowMap[v.column_id] = formatRecordValueDisplay(semanticValue, colType, memberMap);
            rcMap[v.column_id] = {
              value: semanticValue,
              state: 'clear',
              version: v.updated_at,
              binding: { kind: 'custom_row_value', column_id: v.column_id },
              editable: !def?.calculation_json,
            };
          }

          rows = customRowItems.map((r) => {
            const rcMap = recordCellsByRow.get(r.id) || {};
            for (const col of cols) {
              if (col.calculation || rcMap[col.id]) continue;
              rcMap[col.id] = {
                value: null,
                state: 'clear',
                version: propertyCellVersion('custom_row_value', col.id, null),
                binding: { kind: 'custom_row_value', column_id: col.id },
                editable: true,
              };
            }
            return {
              id: r.id,
              ref: { kind: 'custom', id: r.id },
              source: 'custom',
              lifecycle_token: r.updated_at,
              cells: valuesByRow.get(r.id) || {},
              record_cells: rcMap,
            };
          });

          // Derived calculation columns evaluate on this bounded page with
          // the shared evaluator. Outputs are read-only derived values with
          // their rule description; missing inputs, currency mismatches, and
          // division by zero display as errors instead of zeroes.
          const calcTargets = cols.filter((col) => {
            const def = fieldDefById.get(col.id);
            return !!def?.calculation_json;
          });
          if (calcTargets.length > 0) {
            for (const row of rows) {
              const rcMap = row.record_cells ?? {};
              for (const col of calcTargets) {
                const def = fieldDefById.get(col.id);
                if (!def?.calculation_json) continue;
                let tree: CalculationTree | null = null;
                let description = 'Calculated value';
                try {
                  const parsed = JSON.parse(def.calculation_json) as {
                    expression_tree?: CalculationTree;
                    description?: string;
                  };
                  if (parsed.expression_tree) tree = parsed.expression_tree;
                  if (typeof parsed.description === 'string' && parsed.description) description = parsed.description;
                } catch {
                  tree = null;
                }
                if (!tree) {
                  row.cells[col.id] = 'Calculation is not defined yet. Describe it to Otis.';
                  continue;
                }
                const inputs: Record<string, CalculationInput> = {};
                const refIds = collectCalculationRefs(tree.expression);
                for (const refId of refIds) {
                  inputs[refId] = toCalculationInput(rcMap[refId]?.value);
                }
                const result = evaluateCalculationTree(tree, inputs);
                if (result.ok) {
                  if (result.currency) {
                    const digits = currencyFractionDigits(result.currency);
                    const major = quoteMajorUnits(result.value, result.currency);
                    const formatted = `${result.currency} ${major.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
                    row.cells[col.id] = formatted;
                    rcMap[col.id] = {
                      value: { amount: result.value, currency: result.currency },
                      state: 'clear',
                      version: row.lifecycle_token ?? '',
                      binding: { kind: 'custom_row_value', column_id: col.id },
                      editable: false,
                    };
                  } else {
                    row.cells[col.id] = String(result.value);
                    rcMap[col.id] = {
                      value: result.value,
                      state: 'clear',
                      version: row.lifecycle_token ?? '',
                      binding: { kind: 'custom_row_value', column_id: col.id },
                      editable: false,
                    };
                  }
                  row.provenance = { ...row.provenance, [col.id]: description };
                } else {
                  row.cells[col.id] = result.error;
                  rcMap[col.id] = {
                    value: null,
                    state: 'unknown',
                    version: row.lifecycle_token ?? '',
                    binding: { kind: 'custom_row_value', column_id: col.id },
                    editable: false,
                  };
                  row.provenance = { ...row.provenance, [col.id]: description };
                }
              }
              row.record_cells = rcMap;
            }
          }
        }
      }

      customLists.push({
        id: dList.id,
        name: dList.name,
        source_kind: dList.source_kind as RecordList['source_kind'],
        columns: cols.length > 0 ? cols : [{ id: 'name', name: 'Name', type: 'text', width: 200, is_core: true, isCore: true }],
        rows,
        next_cursor: customNextCursor,
      });
    }

    // Preserve non-core entity kinds from entities table (legacy custom kinds like properties)
    const customKinds = new Set(
      allRawEntities
        .map((e) => e.kind)
        .filter((k): k is string => Boolean(k) && !isCoreBusinessEntity(k) && !handledListIds.has(k)),
    );
    for (const kind of customKinds) {
      handledListIds.add(kind);
      const kindEntities = allRawEntities.filter((e) => e.kind === kind);
      const kindRows = mapEntityRows(kindEntities, new Map(), new Map(), new Map(), new Map(), new Map());
      const kindName = kind.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
      customLists.push({
        id: kind,
        name: kindName,
        source_kind: 'entity',
        description: `Custom ${kindName.toLowerCase()} tracked in business memory.`,
        columns: buildColumnsForRows(kindRows, false),
        rows: kindRows,
      });
    }

    // Honest totals: single cheap counts per built-in list, skipped while
    // searching or status-filtering (a filtered total would need its own
    // count and is reported as unknown instead of a misleading full-list
    // number). Entity totals match the displayed set: core kinds,
    // non-deleted, non-redirect sources.
    let totals: Record<string, number> = {};
    if (!search && !statusFilter) {
      try {
        const counted = await db.batch([
          db.prepare(`SELECT COUNT(*) AS n FROM entities WHERE workspace_id = ? AND status != 'deleted' AND (kind IS NULL OR lower(kind) IN ('lead','client','prospect','contact','person','business','company','organization','partner','vendor','')) AND NOT EXISTS (SELECT 1 FROM entity_redirects redirect WHERE redirect.workspace_id = entities.workspace_id AND redirect.source_entity_id = entities.id)`).bind(workspaceId),
          db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE workspace_id = ?`).bind(workspaceId),
          db.prepare(`SELECT COUNT(*) AS n FROM interaction_state WHERE workspace_id = ? AND state = 'active'`).bind(workspaceId),
          db.prepare(`SELECT COUNT(*) AS n FROM draft_projections WHERE workspace_id = ? AND status != 'archived'`).bind(workspaceId),
        ]);
        const countAt = (index: number): number | null => {
          const row = ((counted[index] as unknown as { results?: Array<{ n: number }> }).results ?? [])[0];
          return row ? Number(row.n) : null;
        };
        const entityTotal = countAt(0);
        const taskTotal = countAt(1);
        const noteTotal = countAt(2);
        const draftTotal = countAt(3);
        totals = {
          ...(entityTotal === null ? {} : { leads: entityTotal }),
          ...(taskTotal === null ? {} : { tasks: taskTotal }),
          ...(noteTotal === null ? {} : { notes: noteTotal }),
          ...(draftTotal === null ? {} : { drafts: draftTotal }),
        };
      } catch (err) {
        if (!String(err).includes('no such table')) throw err;
      }
    }

    const lists: RecordList[] = [
      {
        id: 'leads',
        name: 'Leads',
        source_kind: 'entity',
        description: 'Active client and prospect records tracked by you and Otis.',
        columns: leadColumns,
        rows: leadRows,
        total_rows: totals['leads'],
        next_cursor: leadsNextCursor,
      },
      {
        id: 'tasks',
        name: 'Tasks',
        source_kind: 'task',
        description: 'Action items, commitments and upcoming deadlines.',
        columns: taskColumns,
        rows: taskRows,
        total_rows: totals['tasks'],
        next_cursor: tasksNextCursor,
      },
      {
        id: 'notes',
        name: 'Notes & interactions',
        source_kind: 'interaction',
        description: 'Current notes, calls, visits and quotes captured in conversation.',
        columns: noteColumns,
        rows: noteRows,
        total_rows: totals['notes'],
        next_cursor: notesNextCursor,
      },
      {
        id: 'drafts',
        name: 'Drafts',
        source_kind: 'draft',
        description: 'Prepared outward messages ready for review.',
        columns: draftColumns,
        rows: draftRows,
        total_rows: totals['drafts'],
        next_cursor: draftsNextCursor,
      },
      ...customLists,
    ];

    // 9. History from action receipts, keyed by the list each receipt
    // actually affected. records_batch receipts carry their list in
    // affected_resource_ids; receipts without a list stay under `workspace`
    // instead of masquerading as Leads history.
    const receiptsResult = await db.prepare(
      `SELECT action_id, command_name, result_status, result_json, actor_kind, created_at
       FROM action_receipts WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 50`,
    )
      .bind(workspaceId)
      .all<{
        action_id: string;
        command_name: string;
        result_status: string;
        result_json: string;
        actor_kind: string;
        created_at: string;
      }>();

    const historyItems: Record<string, RecordHistoryItem[]> = {};
    for (const r of receiptsResult.results || []) {
      let desc = r.command_name.replace(/_/g, ' ');
      let count = 1;
      let listKey = 'workspace';
      try {
        const parsed = JSON.parse(r.result_json) as {
          summary?: string;
          data?: { affected_count?: number };
          affected_resource_ids?: string[];
        };
        if (parsed.summary) desc = parsed.summary;
        if (typeof parsed.data?.affected_count === 'number') count = parsed.data.affected_count;
        const firstResource = parsed.affected_resource_ids?.[0];
        if (typeof firstResource === 'string' && firstResource) listKey = firstResource;
      } catch {
        // fallback
      }
      const item: RecordHistoryItem = {
        id: r.action_id,
        timestamp: r.created_at,
        actor: r.actor_kind === 'system' ? 'otis' : 'user',
        description: desc,
        affected_count: count,
        affectedCount: count,
        can_restore: r.result_status === 'applied',
        canRestore: r.result_status === 'applied',
      };
      let bucket = historyItems[listKey];
      if (!bucket) {
        bucket = [];
        historyItems[listKey] = bucket;
      }
      bucket.push(item);
    }

    const responsePayload: RecordsResponse = {
      lists,
      history: historyItems,
      selected_list_id: selectedListId,
      revision: wsRow?.business_revision ?? 0,
    };
    return responsePayload;
}
