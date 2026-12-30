import { idSchema, SpurError } from '@spur/domain';
import { and, asc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { route, routeInbound, routeOutbound } from '../../schema/index.ts';
import { validateJsonb } from '../jsonb.ts';
import type { TenantTx } from '../tenant.ts';

// Routes with their inbound and outbound legs (WP-502b). Every call runs in a `withTenant`
// transaction, so row-level security keeps it to the caller's tenant (REQ-SEC-001). A route and
// its legs are written as one unit.

export type RouteInboundRow = Omit<typeof routeInbound.$inferSelect, 'tenantId' | 'routeId'>;
export type RouteOutboundRow = Omit<typeof routeOutbound.$inferSelect, 'tenantId' | 'routeId'>;
export type RouteFields = Omit<typeof route.$inferSelect, 'id' | 'tenantId' | 'archivedAt'>;
export type RouteRow = RouteFields & {
  id: string;
  /** CR-087: null when not archived; `save` never writes it. */
  archivedAt?: Date | null;
  /** By `seq`, then id. */
  inbound: RouteInboundRow[];
  outbound: RouteOutboundRow[];
};

/** `route_inbound.editype` of a leg that detects the editype (section 8, Q-011). */
export const AUTO_INBOUND_EDITYPE = 'auto';

/** The stored values of `route_outbound.test_indicator`, as in X12 ISA15 (Q-027). */
export const TEST_INDICATORS = { test: 'T', production: 'P' } as const;

/** The API's test indicator as stored: true `'T'`, false `'P'`, null no filter (Q-027). */
export function testIndicatorToDb(value: boolean | null): 'T' | 'P' | null {
  if (value === null) return null;
  return value ? TEST_INDICATORS.test : TEST_INDICATORS.production;
}

/** The stored test indicator as the API's boolean; a value outside `'T'`/`'P'` reads as null. */
export function testIndicatorFromDb(value: string | null): boolean | null {
  if (value === TEST_INDICATORS.test) return true;
  if (value === TEST_INDICATORS.production) return false;
  return null;
}

export interface RoutesRepository {
  /** Every route by code. */
  list(tx: TenantTx): Promise<RouteRow[]>;
  /** Rows by id, in no set order; ids that are not UUIDs match nothing. */
  getMany(tx: TenantTx, ids: readonly string[]): Promise<RouteRow[]>;
  codeTaken(tx: TenantTx, code: string, exceptId: string | null): Promise<boolean>;
  /**
   * Creates or updates the route and replaces all its legs. Throws CONFIG_INVALID, writing
   * nothing, on an invalid `jsonb` value (REQ-DB-004) or test indicator (Q-027).
   */
  save(tx: TenantTx, tenantId: string, row: RouteRow, isNew: boolean): Promise<void>;
}

const uuids = (ids: readonly string[]) => ids.filter((id) => idSchema.safeParse(id).success);
const bySeq = (a: { seq: number; id: string }, b: { seq: number; id: string }) =>
  a.seq - b.seq || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function createRoutesRepository(): RoutesRepository {
  const withLegs = async (
    tx: TenantTx,
    rows: (typeof route.$inferSelect)[],
  ): Promise<RouteRow[]> => {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const inbound = await tx.select().from(routeInbound).where(inArray(routeInbound.routeId, ids));
    const outbound = await tx
      .select()
      .from(routeOutbound)
      .where(inArray(routeOutbound.routeId, ids));
    return rows.map(({ tenantId: _, ...row }) => ({
      ...row,
      inbound: inbound
        .filter((l) => l.routeId === row.id)
        .map(({ tenantId: _t, routeId: _r, ...leg }) => leg)
        .sort(bySeq),
      outbound: outbound
        .filter((l) => l.routeId === row.id)
        .map(({ tenantId: _t, routeId: _r, ...leg }) => leg)
        .sort(bySeq),
    }));
  };

  return {
    async list(tx) {
      const rows = await tx
        .select()
        .from(route)
        .orderBy(asc(sql`${route.code} collate "C"`), asc(route.id));
      return withLegs(tx, rows);
    },
    async getMany(tx, ids) {
      const valid = uuids(ids);
      if (valid.length === 0) return [];
      return withLegs(tx, await tx.select().from(route).where(inArray(route.id, valid)));
    },
    async codeTaken(tx, code, exceptId) {
      const found = await tx
        .select({ id: route.id })
        .from(route)
        .where(
          and(
            eq(route.code, code),
            exceptId === null ? undefined : ne(route.id, exceptId),
            isNull(route.archivedAt), // CR-087: an archived item's code is free
          ),
        )
        .limit(1);
      return found.length > 0;
    },
    async save(tx, tenantId, { id, inbound, outbound, archivedAt: _a, ...fields }, isNew) {
      outbound.forEach((leg, at) => {
        const v = leg.testIndicator;
        if (v !== null && v !== TEST_INDICATORS.test && v !== TEST_INDICATORS.production) {
          throw new SpurError('CONFIG_INVALID', 'Invalid value for route_outbound.test_indicator', {
            details: { column: 'route_outbound.test_indicator', leg: at },
          });
        }
      });
      // Every jsonb value is checked before the first statement (REQ-DB-004).
      const routeValues = validateJsonb(route, { ...fields, id, tenantId });
      const inboundRows = inbound.map((leg) => ({ ...leg, tenantId, routeId: id }));
      const outboundRows = validateJsonb(
        routeOutbound,
        outbound.map((leg) => ({ ...leg, tenantId, routeId: id })),
      );
      if (isNew) await tx.insert(route).values(routeValues as typeof route.$inferInsert);
      else {
        const { id: _, tenantId: _t, ...changed } = routeValues;
        await tx.update(route).set(changed).where(eq(route.id, id));
        await tx.delete(routeInbound).where(eq(routeInbound.routeId, id));
        await tx.delete(routeOutbound).where(eq(routeOutbound.routeId, id));
      }
      if (inboundRows.length > 0) await tx.insert(routeInbound).values(inboundRows);
      if (outboundRows.length > 0) await tx.insert(routeOutbound).values(outboundRows);
    },
  };
}
