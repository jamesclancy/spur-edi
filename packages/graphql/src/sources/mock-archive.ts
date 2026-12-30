import type { ClockLike } from '@spur/domain';
import {
  type ArchivePayloadRec,
  type ArchiveState,
  archiveAudit,
  CODE_TAKEN_ON_RESTORE,
  type ConfigKind,
  type ConfigUsageRec,
  DEACTIVATED_KINDS,
  inUseError,
  restoreConflict,
} from '../archive.ts';
import type { GrammarRec, RuleRec, TenantData } from '../records.ts';
import type { ArchiveSource } from './index.ts';

/** An archivable record of the mock world. */
type Item = { id: string; archivedAt?: string | null; active?: boolean } & Record<string, unknown>;

/**
 * Archive and restore over the mock world (CR-087), with the reference map of the Postgres
 * source (`REFERENCE_MAP` in @spur/db). Nothing is published.
 */
export function mockArchiveSource(data: () => TenantData, clock: ClockLike): ArchiveSource {
  const items = (kind: ConfigKind): Item[] => {
    const d = data();
    const lists: Record<ConfigKind, readonly object[]> = {
      CHANNEL: d.channels,
      ROUTE: d.routes,
      TRANSLATION_RULE: d.rules,
      PARTNER: d.partners,
      PARTNER_GROUP: d.partnerGroups,
      ENVELOPE_PROFILE: d.envelopeProfiles,
      // A shared grammar pack is the tenant's to read, not to archive (Q-004).
      GRAMMAR: d.grammars.filter((g) => !g.shared),
      MAPPING: d.mappings,
      CODE_LIST: d.codeLists,
    };
    return lists[kind] as Item[];
  };
  const find = (kind: ConfigKind, id: string) => items(kind).find((i) => i.id === id) ?? null;
  const usage = (kind: ConfigKind, i: Item): ConfigUsageRec => ({
    kind,
    id: i.id,
    code: codeOf(kind, i),
    name: typeof i.name === 'string' ? i.name : kind === 'GRAMMAR' ? (i.title as string) : null,
    archived: i.archivedAt != null,
  });
  const where = (kind: ConfigKind, test: (i: Item) => boolean) =>
    items(kind)
      .filter(test)
      .map((i) => usage(kind, i));
  /** The tenant's versions of a grammar's message type. */
  const family = (g: Item) =>
    (items('GRAMMAR') as unknown as GrammarRec[]).filter(
      (x) => x.editype === g.editype && x.messageType === g.messageType,
    );

  function usagesOf(kind: ConfigKind, target: Item): ConfigUsageRec[] {
    const id = target.id;
    const d = data();
    switch (kind) {
      case 'CHANNEL':
        return where('ROUTE', (r) =>
          d.routes.some(
            (x) =>
              x.id === r.id && [...x.inbound, ...x.outbound].some((leg) => leg.channelId === id),
          ),
        );
      case 'ROUTE': {
        const legs = new Set(d.routes.find((r) => r.id === id)?.outbound.map((l) => l.id));
        return where('PARTNER', (p) => legs.has(ackLegOf(p.attributes) ?? ''));
      }
      case 'PARTNER':
        return [
          ...where('ROUTE', (r) =>
            d.routes.some(
              (x) =>
                x.id === r.id &&
                (x.inbound.some((l) => l.fixedFromPartnerId === id || l.fixedToPartnerId === id) ||
                  x.outbound.some((l) => l.toPartnerId === id)),
            ),
          ),
          ...where('TRANSLATION_RULE', (r) => r.fromPartnerId === id || r.toPartnerId === id),
          ...where('PARTNER_GROUP', (g) => (g.memberIds as string[]).includes(id)),
          ...where('ENVELOPE_PROFILE', (e) => e.partnerId === id),
        ];
      case 'PARTNER_GROUP':
        return [
          ...where('ROUTE', (r) =>
            d.routes.some((x) => x.id === r.id && x.outbound.some((l) => l.toGroupId === id)),
          ),
          ...where('TRANSLATION_RULE', (r) => r.fromGroupId === id || r.toGroupId === id),
        ];
      case 'ENVELOPE_PROFILE':
        return where('ROUTE', (r) =>
          d.routes.some((x) => x.id === r.id && x.outbound.some((l) => l.envelopeProfileId === id)),
        );
      case 'GRAMMAR': {
        const ids = new Set(family(target).map((g) => g.id));
        return [
          ...where(
            'GRAMMAR',
            (g) => !ids.has(g.id) && typeof g.extendsId === 'string' && ids.has(g.extendsId),
          ),
          ...where(
            'MAPPING',
            (m) =>
              (m.fromEditype === target.editype && m.fromMessageType === target.messageType) ||
              (m.toEditype === target.editype && m.toMessageType === target.messageType),
          ),
        ];
      }
      case 'MAPPING':
        return where('TRANSLATION_RULE', (r) => r.mappingId === id);
      case 'CODE_LIST': {
        // SPEC-Q-1075: the list's code as a quoted literal in a version source.
        const literals = ["'", '"', '`'].map((q) => `${q}${String(target.code)}${q}`);
        return where('MAPPING', (m) =>
          (m.versions as { source: string }[]).some((v) =>
            literals.some((l) => v.source.includes(l)),
          ),
        );
      }
      default:
        return [];
    }
  }

  const stateOf = (kind: ConfigKind, i: Item): ArchiveState => ({
    archivedAt: i.archivedAt ?? null,
    ...(DEACTIVATED_KINDS.has(kind) ? { active: i.active === true } : {}),
  });
  const payload = (
    kind: ConfigKind,
    i: Item,
    errors: ArchivePayloadRec['errors'] = [],
    usages: ConfigUsageRec[] = [],
  ): ArchivePayloadRec => ({ kind, id: i.id, archivedAt: i.archivedAt ?? null, errors, usages });
  const targets = (kind: ConfigKind, i: Item) =>
    kind === 'GRAMMAR' ? (family(i) as unknown as Item[]) : [i];

  function restoreCollision(kind: ConfigKind, i: Item): string | null {
    const live = items(kind).filter((x) => x.id !== i.id && x.archivedAt == null);
    if (kind === 'GRAMMAR') {
      return live.some((g) => g.editype === i.editype && g.messageType === i.messageType)
        ? 'An unarchived grammar has this message type'
        : null;
    }
    if (kind === 'TRANSLATION_RULE') {
      // SPEC-Q-1074: the restored rule is compared as if active.
      const r = i as unknown as RuleRec;
      const tie = (live as unknown as RuleRec[]).find(
        (x) =>
          x.active &&
          (['fromEditype', 'fromMessageType', 'alt', 'priority'] as const).every(
            (k) => x[k] === r[k],
          ) &&
          (['fromPartnerId', 'fromGroupId', 'toPartnerId', 'toGroupId'] as const).every(
            (k) => x[k] === r[k],
          ),
      );
      return tie === undefined
        ? null
        : `Translation rules ${r.id} and ${tie.id} would tie on score and priority`;
    }
    return typeof i.code === 'string' && live.some((x) => x.code === i.code)
      ? CODE_TAKEN_ON_RESTORE
      : null;
  }

  return {
    async usages(kind, id) {
      const target = find(kind, id);
      return target === null ? null : usagesOf(kind, target);
    },
    async archive(kind, id, record) {
      const target = find(kind, id);
      if (target === null) return null;
      if (target.archivedAt != null) return payload(kind, target);
      const usages = usagesOf(kind, target);
      if (usages.some((u) => !u.archived))
        return payload(kind, target, [inUseError(usages)], usages);
      const before = stateOf(kind, target);
      const at = clock.now().toISOString();
      for (const i of targets(kind, target)) {
        i.archivedAt = at;
        if (DEACTIVATED_KINDS.has(kind)) i.active = false;
      }
      await record(archiveAudit('archiveConfigItem', kind, id, before, stateOf(kind, target)));
      return payload(kind, target, [], usages);
    },
    async restore(kind, id, record) {
      const target = find(kind, id);
      if (target === null) return null;
      if (target.archivedAt == null) return payload(kind, target);
      const collision = restoreCollision(kind, target);
      if (collision !== null) return payload(kind, target, [restoreConflict(collision)]);
      const before = stateOf(kind, target);
      for (const i of targets(kind, target)) i.archivedAt = null;
      await record(archiveAudit('restoreConfigItem', kind, id, before, stateOf(kind, target)));
      return payload(kind, target);
    },
  };
}

/** The code a usage shows: the item's own, or a key for the kinds without one. */
function codeOf(kind: ConfigKind, i: Item): string | null {
  if (typeof i.code === 'string') return i.code;
  if (kind === 'TRANSLATION_RULE') {
    return `${i.fromEditype}/${i.fromMessageType}${i.alt === '' ? '' : `/${String(i.alt)}`}`;
  }
  if (kind === 'ENVELOPE_PROFILE') return String(i.editype);
  if (kind === 'GRAMMAR') return `${i.editype}/${i.messageType}/${i.version}`;
  return null;
}

/** `attributes.acknowledgement.outboundLegId` of a partner, if set (SPEC-Q-1076). */
function ackLegOf(attributes: unknown): string | undefined {
  const ack = (attributes as { acknowledgement?: { outboundLegId?: unknown } } | null)
    ?.acknowledgement;
  return typeof ack?.outboundLegId === 'string' ? ack.outboundLegId : undefined;
}
