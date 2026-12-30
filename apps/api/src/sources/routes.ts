import {
  AUTO_INBOUND_EDITYPE,
  type ChannelsRepository,
  type PartnersRepository,
  type RouteRow,
  type RoutesRepository,
  type TenantTx,
  testIndicatorFromDb,
  testIndicatorToDb,
  withTenant,
} from '@spur/db';
import { type Editype, isSpurError, newId, type UnknownPartnerPolicy } from '@spur/domain';
import {
  type RouteRec,
  type RoutesSource,
  recordChangeAudit,
  type UserErrorShape,
} from '@spur/graphql';
import {
  type ConfigArea,
  changeConfig,
  conflict,
  inOrder,
  noSuch,
  refuseIf,
  tenantOf,
} from './config-shared.ts';

export interface RoutesDeps extends ConfigArea {
  routes: RoutesRepository;
  /** Partners, groups and envelope profiles the legs reference. */
  partners: PartnersRepository;
  channels: ChannelsRepository;
}

/** A stored route as the API returns it: `auto` is a null editype, `'T'`/`'P'` a boolean. */
export function routeRec(row: RouteRow): RouteRec {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    mode: row.mode as RouteRec['mode'],
    active: row.active,
    settings: row.settings,
    ...(row.archivedAt == null ? {} : { archivedAt: row.archivedAt.toISOString() }),
    inbound: row.inbound.map((l) => ({
      id: l.id,
      channelId: l.channelId,
      editype: l.editype === AUTO_INBOUND_EDITYPE ? null : (l.editype as Editype),
      messageType: l.messageType,
      fixedFromPartnerId: l.fixedFromPartnerId,
      fixedToPartnerId: l.fixedToPartnerId,
      unknownPartnerPolicy: l.unknownPartnerPolicy as UnknownPartnerPolicy,
      seq: l.seq,
    })),
    outbound: row.outbound.map((l) => ({
      id: l.id,
      channelId: l.channelId,
      editype: l.editype as Editype | null,
      messageType: l.messageType,
      toPartnerId: l.toPartnerId,
      toGroupId: l.toGroupId,
      testIndicator: testIndicatorFromDb(l.testIndicator),
      envelopeProfileId: l.envelopeProfileId,
      mergePolicy: l.mergePolicy,
      seq: l.seq,
    })),
  };
}

/** A reference of one leg field, checked against the rows the tenant can see. */
interface Reference {
  field: string[];
  id: string;
  kind: 'channel' | 'partner' | 'partner group' | 'envelope profile';
}

/**
 * Routes over Postgres for one request's tenant (WP-502b). Every call runs in a `withTenant`
 * transaction (REQ-SEC-001); changes go through `changeConfig`, and a route and its legs are
 * replaced as one unit. `dryRun` is `routeDryRun` (dry-run.ts).
 */
export function databaseRoutesSource(
  deps: RoutesDeps,
  tenantId: string | null,
): Omit<RoutesSource, 'dryRun'> {
  const { routes: repo, clock } = deps;
  const inTenant = <T>(fn: (tx: TenantTx) => Promise<T>) =>
    withTenant(deps.db, tenantOf(tenantId), fn);

  /** NOT_FOUND for every referenced id the tenant does not have (REQ-SEC-001). */
  async function unknownReferences(tx: TenantTx, refs: Reference[]): Promise<UserErrorShape[]> {
    const ids = (kind: Reference['kind']) => [
      ...new Set(refs.filter((r) => r.kind === kind).map((r) => r.id)),
    ];
    const found = new Set<string>([
      ...(await deps.channels.getMany(tx, ids('channel'))).map((r) => r.id),
      ...(await deps.partners.getMany(tx, ids('partner'))).map((r) => r.id),
      ...(await deps.partners.getGroups(tx, ids('partner group'))).map((r) => r.id),
      ...(await deps.partners.getProfiles(tx, ids('envelope profile'))).map((r) => r.id),
    ]);
    return refs.filter((r) => !found.has(r.id)).map((r) => noSuch(r.field, r.kind));
  }

  return {
    getRoutes: (ids) => inTenant(async (tx) => inOrder(ids, await repo.getMany(tx, ids), routeRec)),
    list: () => inTenant(async (tx) => (await repo.list(tx)).map(routeRec)),

    upsert: ({ id, inbound, outbound, ...input }, record) =>
      changeConfig(deps, tenantId, async (tx, tenant) => {
        const row = id === undefined ? undefined : (await repo.getMany(tx, [id]))[0];
        if (id !== undefined && row === undefined) refuseIf([noSuch(['input', 'id'], 'route')]);
        const existing = row === undefined ? null : routeRec(row);

        const errors: UserErrorShape[] = [];
        if (await repo.codeTaken(tx, input.code, existing?.id ?? null)) {
          errors.push(conflict(['input', 'code'], 'Another route has this code'));
        }
        const refs: Reference[] = [];
        const ref = (field: string[], value: string | null, kind: Reference['kind']) => {
          if (value !== null) refs.push({ field: ['input', ...field], id: value, kind });
        };
        inbound.forEach((leg, i) => {
          const at = ['inbound', String(i)];
          ref([...at, 'channelId'], leg.channelId, 'channel');
          ref([...at, 'fixedFromPartnerId'], leg.fixedFromPartnerId, 'partner');
          ref([...at, 'fixedToPartnerId'], leg.fixedToPartnerId, 'partner');
        });
        outbound.forEach((leg, i) => {
          const at = ['outbound', String(i)];
          ref([...at, 'channelId'], leg.channelId, 'channel');
          ref([...at, 'toPartnerId'], leg.toPartnerId, 'partner');
          ref([...at, 'toGroupId'], leg.toGroupId, 'partner group');
          ref([...at, 'envelopeProfileId'], leg.envelopeProfileId, 'envelope profile');
        });
        errors.push(...(await unknownReferences(tx, refs)));
        refuseIf(errors);

        const routeId = existing?.id ?? newId(clock);
        const next: RouteRow = {
          id: routeId,
          code: input.code,
          name: input.name,
          mode: input.mode,
          // SPEC-Q-268: left out, `active` and `settings` keep the stored values.
          active: input.active ?? existing?.active ?? true,
          settings: input.settings ?? existing?.settings ?? {},
          inbound: inbound.map((leg) => ({
            ...leg,
            id: newId(clock),
            editype: leg.editype ?? AUTO_INBOUND_EDITYPE,
          })),
          outbound: outbound.map((leg) => ({
            ...leg,
            id: newId(clock),
            testIndicator: testIndicatorToDb(leg.testIndicator),
          })),
        };
        try {
          await repo.save(tx, tenant, next, existing === null);
        } catch (error) {
          if (isSpurError(error) && error.code === 'CONFIG_INVALID') {
            refuseIf([{ field: ['input'], code: error.code, message: error.message }]);
          }
          throw error;
        }
        const saved = routeRec((await repo.getMany(tx, [routeId]))[0] as RouteRow);
        await record(recordChangeAudit('upsertRoute', 'route', existing, saved), tx);
        return saved;
      }),
  };
}
