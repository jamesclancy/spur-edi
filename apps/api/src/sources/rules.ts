import {
  type PartnersRepository,
  type RuleFields,
  type RuleRow,
  type RulesRepository,
  type TenantTx,
  withTenant,
} from '@spur/db';
import { type Editype, newId } from '@spur/domain';
import { resolveTranslation, type TranslationInput } from '@spur/engine';
import {
  defined,
  type RuleRec,
  type RulesSource,
  recordChangeAudit,
  type TranslationResolutionShape,
  type UserErrorShape,
  withArchivedAt,
} from '@spur/graphql';
import {
  type ConfigArea,
  changeConfig,
  compiledRules,
  inOrder,
  noSuch,
  refuseIf,
  tenantOf,
} from './config-shared.ts';

export interface RulesDeps extends ConfigArea {
  rules: RulesRepository;
  /** Partners and groups the rules reference. */
  partners: PartnersRepository;
}

const ruleRec = (row: RuleRow): RuleRec => ({
  ...withArchivedAt(row),
  fromEditype: row.fromEditype as Editype,
});

const unresolvable = (field: string[], message: string): UserErrorShape => ({
  field,
  code: 'CONFIG_INVALID',
  message,
});

/** The defaults of a new rule. */
const NEW_RULE: Omit<RuleFields, 'fromEditype' | 'fromMessageType' | 'mappingId'> = {
  alt: '',
  fromPartnerId: null,
  fromGroupId: null,
  toPartnerId: null,
  toGroupId: null,
  pinnedVersionId: null,
  priority: 0,
  active: true,
};

/**
 * Translation rules over Postgres for one request's tenant (WP-502b). Every call runs in a
 * `withTenant` transaction (REQ-SEC-001); changes go through `changeConfig`, which refuses one
 * that would make two active rules tie (REQ-PRT-010, Q-262).
 */
export function databaseRulesSource(deps: RulesDeps, tenantId: string | null): RulesSource {
  const { rules: repo, clock } = deps;
  const inTenant = <T>(fn: (tx: TenantTx) => Promise<T>) =>
    withTenant(deps.db, tenantOf(tenantId), fn);

  /** Unknown references, then the Q-027 checks of an active rule. */
  async function check(tx: TenantTx, rule: RuleFields): Promise<UserErrorShape[]> {
    const errors: UserErrorShape[] = [];
    const partners = [rule.fromPartnerId, rule.toPartnerId].filter((p) => p !== null);
    const groups = [rule.fromGroupId, rule.toGroupId].filter((g) => g !== null);
    const known = new Set([
      ...(await deps.partners.getMany(tx, partners)).map((p) => p.id),
      ...(await deps.partners.getGroups(tx, groups)).map((g) => g.id),
      ...(await repo.mappingsExist(tx, [rule.mappingId])),
    ]);
    const refs = [
      ['fromPartnerId', rule.fromPartnerId, 'partner'],
      ['fromGroupId', rule.fromGroupId, 'partner group'],
      ['toPartnerId', rule.toPartnerId, 'partner'],
      ['toGroupId', rule.toGroupId, 'partner group'],
      ['mappingId', rule.mappingId, 'mapping'],
    ] as const;
    for (const [field, id, kind] of refs) {
      if (id !== null && !known.has(id)) errors.push(noSuch(['input', field], kind));
    }
    const pin =
      rule.pinnedVersionId === null ? null : (await repo.versions(tx, [rule.pinnedVersionId]))[0];
    if (pin === undefined) errors.push(noSuch(['input', 'pinnedVersionId'], 'mapping version'));
    if (pin === undefined || errors.length > 0 || !rule.active) return errors;

    // Q-027: an active rule must resolve to a published version of its own mapping.
    if (pin === null) {
      if (!(await repo.hasPublishedVersion(tx, rule.mappingId))) {
        errors.push(
          unresolvable(['input', 'mappingId'], 'The mapping has no published version yet'),
        );
      }
    } else if (pin.mappingId !== rule.mappingId) {
      errors.push(
        unresolvable(['input', 'pinnedVersionId'], 'The pinned version belongs to another mapping'),
      );
    } else if (pin.status !== 'published') {
      errors.push(
        unresolvable(['input', 'pinnedVersionId'], 'The pinned version is not published'),
      );
    }
    return errors;
  }

  return {
    getRules: (ids) => inTenant(async (tx) => inOrder(ids, await repo.getMany(tx, ids), ruleRec)),
    list: (filter) => inTenant(async (tx) => (await repo.list(tx, filter)).map(ruleRec)),

    upsert: ({ id, ...input }, record) =>
      changeConfig(
        deps,
        tenantId,
        async (tx, tenant) => {
          const row = id === undefined ? undefined : (await repo.getMany(tx, [id]))[0];
          if (id !== undefined && row === undefined) {
            refuseIf([noSuch(['input', 'id'], 'translation rule')]);
          }
          const existing = row === undefined ? null : ruleRec(row);
          // SPEC-Q-268: a left-out field keeps the stored value, else takes the default.
          // CR-087: an upsert never writes the archive state.
          const {
            id: _,
            archivedAt: _a,
            ...stored
          } = existing ?? {
            id: null,
            archivedAt: null,
            ...NEW_RULE,
          };
          const fields: RuleFields = { ...NEW_RULE, ...stored, ...defined(input) };
          refuseIf(await check(tx, fields));

          const ruleId = existing?.id ?? newId(clock);
          if (existing === null) await repo.insert(tx, tenant, ruleId, fields);
          else await repo.update(tx, ruleId, fields);
          const saved = ruleRec((await repo.getMany(tx, [ruleId]))[0] as RuleRow);
          await record(
            recordChangeAudit('upsertTranslationRule', 'translation_rule', existing, saved),
            tx,
          );
          return saved;
        },
        // REQ-PRT-010: checked against the compiled rules, under the configuration lock.
        { tieField: ['input', 'priority'] },
      ),

    resolve: (input) =>
      inTenant(async (tx): Promise<TranslationResolutionShape> => {
        // The compiled configuration is what the translate stage resolves against: active rules
        // with a published version, groups without inactive partners (section 12).
        const compiled = compiledRules(await deps.publisher.compile(tx, tenantOf(tenantId)));
        const document: TranslationInput = {
          fromEditype: input.fromEditype,
          fromMessageType: input.fromMessageType,
          alt: input.alt ?? '',
          ...(input.fromPartnerId == null ? {} : { fromPartnerId: input.fromPartnerId }),
          ...(input.toPartnerId == null ? {} : { toPartnerId: input.toPartnerId }),
        };
        const result = resolveTranslation(
          document,
          compiled ?? { translationRules: [], partnerGroups: [] },
        );
        const rows = await repo.getMany(
          tx,
          result.candidates.map((c) => c.rule.id),
        );
        const byId = new Map(rows.map((r) => [r.id, ruleRec(r)]));
        const candidates = result.candidates.flatMap((c) => {
          const rule = byId.get(c.rule.id);
          return rule === undefined ? [] : [{ rule, score: c.score }];
        });
        if (result.errorCode !== undefined) {
          return { rule: null, score: null, candidates, errorCode: result.errorCode };
        }
        return {
          rule: byId.get(result.rule.id) ?? null,
          score: result.score,
          candidates,
          errorCode: null,
        };
      }),
  };
}
