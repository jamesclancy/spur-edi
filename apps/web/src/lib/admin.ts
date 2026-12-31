// Pure logic for the admin screens (WP-512): the audit filter in the URL and its export, the
// bundle export scope and the import diff grouping.
import type { FormUserError } from '@spur/ui';
import { z } from 'zod';
import type { AuditFilter, ConfigScopeInput, Role } from '../gql/graphql';
import { type DiffLine, lineDiff } from './mappings/diff';

export const ROLE_OPTIONS: readonly { value: Role; label: string }[] = [
  { value: 'ADMIN', label: 'Admin' },
  { value: 'DEVELOPER', label: 'Developer' },
  { value: 'OPERATOR', label: 'Operator' },
  { value: 'VIEWER', label: 'Viewer' },
];

export const roleLabel = (role: Role): string =>
  ROLE_OPTIONS.find((r) => r.value === role)?.label ?? role;

/** A request that failed outright, shown as a form error. */
export const failure = (error: unknown, action: string): FormUserError => ({
  field: null,
  code: 'INTERNAL',
  message: error instanceof Error ? error.message : `${action} failed`,
});

// ---------------------------------------------------------------------------------------------
// Audit log (REQ-WEB-005, REQ-SEC-008)

/** The audit filter's URL params, in the order the form shows them. */
export const AUDIT_FILTER_PARAMS = [
  'entityType',
  'entityId',
  'actorId',
  'action',
  'from',
  'to',
] as const;
export type AuditFilterParam = (typeof AUDIT_FILTER_PARAMS)[number];

const text = z.string().trim().min(1).max(200);
const uuid = z.uuid();
const instant = z.iso.datetime({ offset: true });

/**
 * The `AuditFilter` in the URL, validated with Zod: entity type, entity id and actor id (UUIDs),
 * action, and `from`/`to` as ISO instants. Invalid values drop, as on the monitoring screens.
 */
export function auditFilterFrom(params: URLSearchParams): AuditFilter {
  const filter: AuditFilter = {};
  const entityType = text.safeParse(params.get('entityType')).data;
  const action = text.safeParse(params.get('action')).data;
  const entityId = uuid.safeParse(params.get('entityId')?.trim()).data;
  const actorId = uuid.safeParse(params.get('actorId')?.trim()).data;
  const from = instant.safeParse(params.get('from')).data;
  const to = instant.safeParse(params.get('to')).data;
  if (entityType !== undefined) filter.entityType = entityType;
  if (entityId !== undefined) filter.entityId = entityId;
  if (actorId !== undefined) filter.actorId = actorId;
  if (action !== undefined) filter.action = action;
  if (from !== undefined) filter.from = new Date(from).toISOString();
  if (to !== undefined) filter.to = new Date(to).toISOString();
  if (filter.from != null && filter.to != null && filter.from > filter.to) {
    delete filter.to; // the API refuses from after to; keep the lower bound
  }
  return filter;
}

/** `datetime-local` input value (local wall time) for an ISO instant; '' when absent. */
export function toLocalInput(iso: string | null | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** ISO instant for a `datetime-local` value in the browser's zone; '' when empty or invalid. */
export function fromLocalInput(value: string): string {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

export interface AuditRow {
  id: string;
  action: string;
  entityType: string;
  entityId?: string | null;
  before?: unknown;
  after?: unknown;
  at: string;
  actor?: { id: string; email: string; name?: string | null } | null;
}

export interface AuditPage {
  rows: AuditRow[];
  pageInfo: { hasNextPage: boolean; endCursor?: string | null };
}

/** Pages the export reads at most: 200 pages of 200 events. */
export const AUDIT_EXPORT_MAX_PAGES = 200;
export const AUDIT_EXPORT_PAGE_SIZE = 200;

/**
 * Every event for the filter, read page by page through `fetchPage` (the export is built in the
 * browser from all pages). Throws when the log has more than AUDIT_EXPORT_MAX_PAGES pages, so
 * an export is never silently cut short.
 */
export async function collectAuditEvents(
  fetchPage: (after: string | null) => Promise<AuditPage>,
  maxPages = AUDIT_EXPORT_MAX_PAGES,
): Promise<AuditRow[]> {
  const rows: AuditRow[] = [];
  let after: string | null = null;
  for (let page = 0; page < maxPages; page += 1) {
    const next = await fetchPage(after);
    rows.push(...next.rows);
    if (!next.pageInfo.hasNextPage || !next.pageInfo.endCursor) return rows;
    after = next.pageInfo.endCursor;
  }
  throw new Error(
    `More than ${maxPages * AUDIT_EXPORT_PAGE_SIZE} events match; narrow the filters and export again`,
  );
}

const csvField = (value: string) =>
  /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
const jsonText = (value: unknown) => (value == null ? '' : JSON.stringify(value));

export const AUDIT_CSV_HEADER = [
  'id',
  'at',
  'actorId',
  'actorEmail',
  'action',
  'entityType',
  'entityId',
  'before',
  'after',
] as const;

/** Audit events as CSV: RFC 4180 quoting, CRLF line ends, before and after as JSON text. */
export function auditCsv(rows: readonly AuditRow[]): string {
  const lines = [
    [...AUDIT_CSV_HEADER],
    ...rows.map((r) => [
      r.id,
      r.at,
      r.actor?.id ?? '',
      r.actor?.email ?? '',
      r.action,
      r.entityType,
      r.entityId ?? '',
      jsonText(r.before),
      jsonText(r.after),
    ]),
  ];
  return `${lines.map((l) => l.map(csvField).join(',')).join('\r\n')}\r\n`;
}

/** Audit events as a JSON array, the same fields as the API returns. */
export function auditJson(rows: readonly AuditRow[]): string {
  return `${JSON.stringify(rows, null, 2)}\n`;
}

// ---------------------------------------------------------------------------------------------
// Before and after views (audit rows, bundle changes)

/** JSON with object keys sorted, so two values diff by content rather than key order. */
export function stableJson(value: unknown): string {
  if (value === undefined || value === null) return '';
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, x]) => [k, sort(x)]),
      );
    }
    return v;
  };
  return JSON.stringify(sort(value), null, 2);
}

/** The line diff from `before` to `after`, both as stable JSON. */
export function jsonDiff(before: unknown, after: unknown): DiffLine[] {
  return lineDiff(stableJson(before), stableJson(after));
}

// ---------------------------------------------------------------------------------------------
// Config bundles (Q-076, REQ-API-009)

export const SCOPE_KINDS = [
  { field: 'partnerIds', label: 'Partners' },
  { field: 'channelIds', label: 'Channels' },
  { field: 'routeIds', label: 'Routes' },
  { field: 'ruleIds', label: 'Translation rules' },
  { field: 'grammarIds', label: 'Grammars' },
  { field: 'mappingIds', label: 'Mappings' },
  { field: 'codeListIds', label: 'Code lists' },
] as const;
export type ScopeField = (typeof SCOPE_KINDS)[number]['field'];

/**
 * The `ConfigScopeInput` for the export form: `{ all: true }`, or the chosen ids per entity
 * type (only non-empty lists). Null when nothing is chosen, which the API would refuse.
 */
export function exportScope(
  all: boolean,
  chosen: Partial<Record<ScopeField, readonly string[]>>,
): ConfigScopeInput | null {
  if (all) return { all: true };
  const scope: ConfigScopeInput = {};
  for (const { field } of SCOPE_KINDS) {
    const ids = [...new Set(chosen[field] ?? [])];
    if (ids.length > 0) scope[field] = ids;
  }
  return Object.keys(scope).length > 0 ? scope : null;
}

export type ChangeAction = 'CREATE' | 'UPDATE' | 'DELETE';

export interface BundleChange {
  entityType: string;
  code: string;
  action: ChangeAction;
  before?: unknown;
  after?: unknown;
}

export interface ChangeGroup {
  entityType: string;
  counts: Record<ChangeAction, number>;
  changes: BundleChange[];
}

/** The preview's changes grouped by entity type (sorted), with create, update and delete counts. */
export function groupChanges(changes: readonly BundleChange[]): ChangeGroup[] {
  const groups = new Map<string, ChangeGroup>();
  for (const change of changes) {
    let group = groups.get(change.entityType);
    if (!group) {
      group = {
        entityType: change.entityType,
        counts: { CREATE: 0, UPDATE: 0, DELETE: 0 },
        changes: [],
      };
      groups.set(change.entityType, group);
    }
    group.counts[change.action] += 1;
    group.changes.push(change);
  }
  return [...groups.values()].sort((a, b) => (a.entityType < b.entityType ? -1 : 1));
}

const ACTION_LABEL: Record<ChangeAction, string> = {
  CREATE: 'Create',
  UPDATE: 'Update',
  DELETE: 'Delete',
};

/**
 * The verb of one change. CR-087, Q-964: an import that names an archived item restores it; the
 * API sends that as an update from `{ code, archived: true }`, so it reads "Restore".
 */
export function bundleActionLabel(change: BundleChange): string {
  const before = change.before;
  const restores =
    change.action === 'UPDATE' &&
    typeof before === 'object' &&
    before !== null &&
    (before as { archived?: unknown }).archived === true;
  return restores ? 'Restore' : ACTION_LABEL[change.action];
}

/** "Partner group" for `partner_group`. */
export function entityTypeLabel(entityType: string): string {
  const words = entityType.replace(/[_-]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** True when an `applyConfigImport` UserError says the previewed diff is stale. */
export function isStaleDiff(error: { field?: readonly string[] | null; code: string }): boolean {
  return error.code === 'CONFLICT' && error.field?.[0] === 'expectedDiffHash';
}
