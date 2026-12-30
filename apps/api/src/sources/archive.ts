import type { ArchiveRepository, ConfigItem, TenantTx } from '@spur/db';
import { withTenant } from '@spur/db';
import {
  type ArchivePayloadRec,
  type ArchiveSource,
  type ArchiveState,
  archiveAudit,
  CODE_TAKEN_ON_RESTORE,
  type ConfigKind,
  type ConfigUsageRec,
  inUseError,
  isoOrNull,
  restoreConflict,
  type UserErrorShape,
} from '@spur/graphql';
import {
  type ConfigArea,
  changeConfig,
  compiledRules,
  noSuch,
  refuseIf,
  tenantOf,
  tieErrors,
} from './config-shared.ts';

export interface ArchiveDeps extends ConfigArea {
  archive: ArchiveRepository;
}

const stateOf = (item: Pick<ConfigItem, 'archivedAt' | 'active'>): ArchiveState => ({
  archivedAt: isoOrNull(item.archivedAt),
  ...(item.active === null ? {} : { active: item.active }),
});

/** Thrown from the savepoint of the restore tie probe, always rolled back. */
class Probe extends Error {
  readonly ties: UserErrorShape[];
  constructor(ties: UserErrorShape[]) {
    super('probe');
    this.ties = ties;
  }
}

/**
 * Archive, restore and where-used over Postgres for one request's tenant (WP-822, CR-087). Each
 * change goes through `changeConfig`: the configuration lock, an audit entry in the same
 * transaction, a compile check and one snapshot after the commit (REQ-API-008, REQ-ARC-006).
 */
export function databaseArchiveSource(deps: ArchiveDeps, tenantId: string | null): ArchiveSource {
  const { archive: repo, clock } = deps;
  const inTenant = <T>(fn: (tx: TenantTx) => Promise<T>) =>
    withTenant(deps.db, tenantOf(tenantId), fn);
  const payload = (
    kind: ConfigKind,
    item: ConfigItem,
    errors: UserErrorShape[] = [],
    usages: ConfigUsageRec[] = [],
  ): ArchivePayloadRec => ({
    kind,
    id: item.id,
    archivedAt: isoOrNull(item.archivedAt),
    errors,
    usages,
  });

  /**
   * REQ-PRT-010 (WP-502b) on restore: the rule is restored inactive, so the tie check compiles the
   * configuration with it active in a savepoint that is always rolled back. SPEC-Q-1074.
   */
  async function ruleTies(tx: TenantTx, tenant: string, id: string): Promise<UserErrorShape[]> {
    try {
      await tx.transaction(async (sp) => {
        await repo.setActive(sp as TenantTx, 'TRANSLATION_RULE', id, true);
        let compiled: ReturnType<typeof compiledRules>;
        try {
          compiled = compiledRules(await deps.publisher.compile(sp as TenantTx, tenant));
        } catch {
          // Active, the rule would not compile (no published version): it cannot tie either.
          compiled = undefined;
        }
        throw new Probe(compiled === undefined ? [] : tieErrors(compiled, ['id']));
      });
    } catch (error) {
      if (error instanceof Probe) return error.ties.filter((t) => t.message.includes(id));
      throw error;
    }
    return [];
  }

  return {
    usages: (kind, id) =>
      inTenant(async (tx) =>
        (await repo.get(tx, kind, id)) === null ? null : repo.usages(tx, kind, id),
      ),

    async archive(kind, id, record) {
      const seen = await inTenant((tx) => repo.get(tx, kind, id));
      if (seen === null) return null;
      if (seen.archivedAt !== null) return payload(kind, seen);
      let usages: ConfigUsageRec[] = [];
      const result = await changeConfig(
        deps,
        tenantId,
        async (tx) => {
          const before = await repo.get(tx, kind, id);
          if (before === null) refuseIf([noSuch(['id'], kind.toLowerCase())]);
          usages = await repo.usages(tx, kind, id);
          // REQ-API-012: refused while an unarchived item refers to it.
          if (usages.some((u) => !u.archived)) refuseIf([inUseError(usages)]);
          await repo.setArchived(tx, kind, id, clock.now());
          const after = (await repo.get(tx, kind, id)) as ConfigItem;
          await record(
            archiveAudit(
              'archiveConfigItem',
              kind,
              id,
              stateOf(before as ConfigItem),
              stateOf(after),
            ),
            tx,
          );
          return after;
        },
        { field: ['id'] },
      );
      return 'ok' in result
        ? payload(kind, result.ok, [], usages)
        : payload(kind, seen, result.errors, usages);
    },

    async restore(kind, id, record) {
      const seen = await inTenant((tx) => repo.get(tx, kind, id));
      if (seen === null) return null;
      if (seen.archivedAt === null) return payload(kind, seen);
      const result = await changeConfig(
        deps,
        tenantId,
        async (tx, tenant) => {
          const before = await repo.get(tx, kind, id);
          if (before === null) refuseIf([noSuch(['id'], kind.toLowerCase())]);
          // CR-087: the code checks of an upsert, and the WP-502b rule tie check.
          if (await repo.restoreCollides(tx, kind, id)) {
            refuseIf([restoreConflict(CODE_TAKEN_ON_RESTORE)]);
          }
          // Restored inactive: `active` stays as archiving left it. A refusal below rolls back.
          await repo.setArchived(tx, kind, id, null);
          if (kind === 'TRANSLATION_RULE') {
            const ties = await ruleTies(tx, tenant, id);
            refuseIf(ties.map((t) => restoreConflict(t.message)));
          }
          const after = (await repo.get(tx, kind, id)) as ConfigItem;
          await record(
            archiveAudit(
              'restoreConfigItem',
              kind,
              id,
              stateOf(before as ConfigItem),
              stateOf(after),
            ),
            tx,
          );
          return after;
        },
        { field: ['id'] },
      );
      return 'ok' in result ? payload(kind, result.ok) : payload(kind, seen, result.errors);
    },
  };
}
