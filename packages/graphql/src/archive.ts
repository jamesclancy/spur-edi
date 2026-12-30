import type { AuditEntry } from './audit.ts';
import type { UserErrorShape } from './schema/common.ts';

// Archive and restore of configuration items (WP-822, CR-087, REQ-API-012): what the mock and the
// Postgres sources share. Audit images hold the archive state only, never item content.

/** `ConfigKind`, as the API names it. */
export const CONFIG_KINDS = [
  'CHANNEL',
  'ROUTE',
  'TRANSLATION_RULE',
  'PARTNER',
  'PARTNER_GROUP',
  'ENVELOPE_PROFILE',
  'GRAMMAR',
  'MAPPING',
  'CODE_LIST',
] as const;
export type ConfigKind = (typeof CONFIG_KINDS)[number];

/** The table of each kind: the audit entity type and the item's name in messages. */
export const CONFIG_KIND_TABLE: Readonly<Record<ConfigKind, string>> = {
  CHANNEL: 'channel',
  ROUTE: 'route',
  TRANSLATION_RULE: 'translation_rule',
  PARTNER: 'partner',
  PARTNER_GROUP: 'partner_group',
  ENVELOPE_PROFILE: 'envelope_profile',
  GRAMMAR: 'grammar',
  MAPPING: 'mapping',
  CODE_LIST: 'code_list',
};

/** The kinds with an `active` flag, which archiving turns off (CR-087). */
export const DEACTIVATED_KINDS: ReadonlySet<ConfigKind> = new Set([
  'CHANNEL',
  'ROUTE',
  'TRANSLATION_RULE',
  'PARTNER',
]);

/** `ConfigUsage`: an item that refers to another. */
export interface ConfigUsageRec {
  kind: ConfigKind;
  id: string;
  code: string | null;
  name: string | null;
  /** Archived referrers never block an archive. */
  archived: boolean;
}

/** `ArchivePayload`. */
export interface ArchivePayloadRec {
  kind: ConfigKind;
  id: string;
  archivedAt: string | null;
  errors: UserErrorShape[];
  usages: ConfigUsageRec[];
}

/** The archive state an audit entry records. */
export interface ArchiveState {
  archivedAt: string | null;
  /** Present for the kinds with an `active` flag. */
  active?: boolean;
}

/** The audit entry of an archive or restore (REQ-API-008): the state before and after. */
export function archiveAudit(
  action: 'archiveConfigItem' | 'restoreConfigItem',
  kind: ConfigKind,
  id: string,
  before: ArchiveState,
  after: ArchiveState,
): AuditEntry {
  return {
    action,
    entityType: CONFIG_KIND_TABLE[kind],
    entityId: id,
    before: { ...before },
    after: { ...after },
  };
}

/** The refusal of an archive while unarchived items refer to the target (REQ-API-012). */
export function inUseError(usages: readonly ConfigUsageRec[]): UserErrorShape {
  const blocking = usages.filter((u) => !u.archived);
  const named = blocking.map((u) => `${u.kind} ${u.code ?? u.id}`).join(', ');
  return {
    field: ['id'],
    code: 'IN_USE',
    message: `The item is still used by ${named}; archive those first`,
  };
}

/** The refusal of a restore that would collide (CR-087): a code, or a translation-rule tie. */
export function restoreConflict(message: string): UserErrorShape {
  return { field: ['id'], code: 'CONFLICT', message };
}

/** The message of a restore whose code an unarchived item now holds. */
export const CODE_TAKEN_ON_RESTORE =
  'An unarchived item of this kind has the same code; change or archive it first';

/** `archivedAt` of a record as the API shows it: an ISO string, or null. */
export function isoOrNull(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? value : value.toISOString();
}

/**
 * A stored row as a record: `archivedAt` as an ISO string when set, and left out when not, so
 * the records and audit images of unarchived items stay as they were before CR-087.
 */
export function withArchivedAt<T extends { archivedAt?: Date | string | null }>(
  row: T,
): Omit<T, 'archivedAt'> & { archivedAt?: string } {
  const { archivedAt, ...rest } = row;
  const at = isoOrNull(archivedAt);
  return at === null ? rest : { ...rest, archivedAt: at };
}
