import { describe, expect, it } from 'vitest';
import {
  CONFIG_KINDS,
  createArchiveRepository,
  DEACTIVATED_ON_ARCHIVE,
  REFERENCE_MAP,
} from '../src/repositories/archive.ts';
import { withTenant } from '../src/tenant.ts';
import { fakeDb } from './fake-db.ts';

// WP-822 (CR-087) archive repository over a recording fake client; the queries against Postgres,
// RLS and every kind's referrers are covered by apps/api/test/config-archive.int.test.ts.

const T = '01940000-0000-7000-8000-000000000001';
const X = '01940000-0000-7000-8000-000000008001';
const Y = '01940000-0000-7000-8000-000000008002';
const Z = '01940000-0000-7000-8000-000000008003';
const AT = new Date('2026-12-01T00:00:00Z');
const repo = createArchiveRepository();

const run = async <R>(
  answers: Parameters<typeof fakeDb>[0],
  fn: Parameters<typeof withTenant<R>>[2],
) => {
  const { db, sqlOf } = fakeDb(answers);
  const result = await withTenant(db, T, fn);
  return { result, sql: sqlOf() };
};

describe('WP-822 REQ-API-012 the reference map', () => {
  it('WP-822 AC7 REQ-API-012 names every kind, and refers only to kinds', () => {
    expect(Object.keys(REFERENCE_MAP).sort()).toEqual([...CONFIG_KINDS].sort());
    for (const refs of Object.values(REFERENCE_MAP)) {
      for (const r of refs) expect(CONFIG_KINDS).toContain(r.kind);
    }
    expect(DEACTIVATED_ON_ARCHIVE).toEqual(['CHANNEL', 'ROUTE', 'TRANSLATION_RULE', 'PARTNER']);
  });
});

describe('WP-822 REQ-API-012 archive repository get', () => {
  it('WP-822 REQ-API-012 get describes each kind, with the active flag where there is one', async () => {
    const { result } = await run(
      [
        [['IN', 'In', null]],
        [[true]],
        [['G1', 'Group', AT]],
        [['x12/850', null, AT]],
        [[false]],
        [['x12', null, null]],
        [['json/ZZ/1', 'ZZ', null]],
        [],
      ],
      async (tx) => [
        await repo.get(tx, 'CHANNEL', X),
        await repo.get(tx, 'PARTNER_GROUP', X),
        await repo.get(tx, 'TRANSLATION_RULE', X),
        await repo.get(tx, 'ENVELOPE_PROFILE', X),
        await repo.get(tx, 'GRAMMAR', X),
        await repo.get(tx, 'MAPPING', X),
        await repo.get(tx, 'ROUTE', 'not-a-uuid'),
      ],
    );
    expect(result).toEqual([
      { kind: 'CHANNEL', id: X, code: 'IN', name: 'In', archivedAt: null, active: true },
      { kind: 'PARTNER_GROUP', id: X, code: 'G1', name: 'Group', archivedAt: AT, active: null },
      {
        kind: 'TRANSLATION_RULE',
        id: X,
        code: 'x12/850',
        name: null,
        archivedAt: AT,
        active: false,
      },
      { kind: 'ENVELOPE_PROFILE', id: X, code: 'x12', name: null, archivedAt: null, active: null },
      { kind: 'GRAMMAR', id: X, code: 'json/ZZ/1', name: 'ZZ', archivedAt: null, active: null },
      null,
      null,
    ]);
  });

  it('WP-822 REQ-API-012 a shared grammar is not the tenant to archive', async () => {
    const { result, sql } = await run([[]], (tx) => repo.get(tx, 'GRAMMAR', X));
    expect(result).toBeNull();
    expect(sql[0]).toMatch(/"tenant_id" is not null/);
  });
});

describe('WP-822 AC7 REQ-API-012 archive repository usages', () => {
  const routeRow = (id: string, at: Date | null = null) => [id, `R-${id.slice(-1)}`, 'Route', at];

  it('WP-822 AC7 REQ-API-012 each kind reads its referrers, sorted by kind and code, each once', async () => {
    const { result } = await run(
      [
        // CHANNEL: routes on either leg.
        [routeRow(Y), routeRow(X, AT)],
        // ROUTE: partners whose acknowledgement leg is on the route.
        [[Z, 'P', 'Partner', null]],
        // PARTNER: routes, rules, groups, envelope profiles.
        [routeRow(X)],
        [[Y, 'x12/850', null]],
        [[Z, 'G', 'Group', null]],
        [[X, 'x12', AT]],
        // PARTNER_GROUP: routes, rules.
        [routeRow(X), routeRow(X)],
        [],
        // ENVELOPE_PROFILE: routes.
        [routeRow(Y)],
        // GRAMMAR: the family, grammars extending it, mappings naming it.
        [['json', 'ZZ']],
        [[Y, 'json/ZY/1', 'ZY', null]],
        [[Z, 'M', 'Mapping', null]],
        // MAPPING: rules.
        [[X, 'x12/850/alt', AT]],
        // CODE_LIST: the list's code, mappings whose sources name it.
        [['UOM']],
        [[Z, 'M', 'Mapping', null]],
      ],
      async (tx) => ({
        CHANNEL: await repo.usages(tx, 'CHANNEL', X),
        ROUTE: await repo.usages(tx, 'ROUTE', X),
        TRANSLATION_RULE: await repo.usages(tx, 'TRANSLATION_RULE', X),
        PARTNER: await repo.usages(tx, 'PARTNER', X),
        PARTNER_GROUP: await repo.usages(tx, 'PARTNER_GROUP', X),
        ENVELOPE_PROFILE: await repo.usages(tx, 'ENVELOPE_PROFILE', X),
        GRAMMAR: await repo.usages(tx, 'GRAMMAR', X),
        MAPPING: await repo.usages(tx, 'MAPPING', X),
        CODE_LIST: await repo.usages(tx, 'CODE_LIST', X),
      }),
    );
    const brief = (rows: { kind: string; id: string; archived: boolean }[]) =>
      rows.map((r) => `${r.kind}:${r.id}:${r.archived}`);
    expect(brief(result.CHANNEL)).toEqual([`ROUTE:${X}:true`, `ROUTE:${Y}:false`]);
    expect(brief(result.ROUTE)).toEqual([`PARTNER:${Z}:false`]);
    expect(result.TRANSLATION_RULE).toEqual([]);
    expect(brief(result.PARTNER)).toEqual([
      `ROUTE:${X}:false`,
      `TRANSLATION_RULE:${Y}:false`,
      `PARTNER_GROUP:${Z}:false`,
      `ENVELOPE_PROFILE:${X}:true`,
    ]);
    expect(brief(result.PARTNER_GROUP)).toEqual([`ROUTE:${X}:false`]);
    expect(brief(result.ENVELOPE_PROFILE)).toEqual([`ROUTE:${Y}:false`]);
    expect(result.GRAMMAR).toEqual([
      { kind: 'GRAMMAR', id: Y, code: 'json/ZY/1', name: 'ZY', archived: false },
      { kind: 'MAPPING', id: Z, code: 'M', name: 'Mapping', archived: false },
    ]);
    expect(result.MAPPING).toEqual([
      { kind: 'TRANSLATION_RULE', id: X, code: 'x12/850/alt', name: null, archived: true },
    ]);
    expect(brief(result.CODE_LIST)).toEqual([`MAPPING:${Z}:false`]);
  });

  it('WP-822 AC7 REQ-API-012 a code list is found by its code as a literal in a version source', async () => {
    const { sql, result } = await run([[['UOM']], []], (tx) => repo.usages(tx, 'CODE_LIST', X));
    expect(result).toEqual([]);
    expect(sql[1]).toMatch(/strpos\("mapping_version"."source", \$\d+\) > 0/);
  });

  it('WP-822 REQ-API-012 an unknown grammar or list, or an id that is not a UUID, is used by nothing', async () => {
    const { result, sql } = await run([[], []], async (tx) => [
      await repo.usages(tx, 'GRAMMAR', X),
      await repo.usages(tx, 'CODE_LIST', X),
      await repo.usages(tx, 'CHANNEL', 'nope'),
    ]);
    expect(result).toEqual([[], [], []]);
    expect(sql).toHaveLength(2);
  });
});

describe('WP-822 REQ-API-012 archive repository writes', () => {
  it('WP-822 REQ-API-012 archiving sets archived_at, and active = false for the four flagged kinds', async () => {
    // Updates get no rows; the grammar family lookup finds its message type.
    const { sql } = await run(
      (q) => (/^select/i.test(q) ? [['json', 'ZZ']] : []),
      async (tx) => {
        for (const kind of CONFIG_KINDS) await repo.setArchived(tx, kind, X, AT);
      },
    );
    const updates = sql.filter((s) => s.startsWith('update'));
    expect(updates).toHaveLength(CONFIG_KINDS.length);
    for (const s of updates) expect(s).toMatch(/"archived_at" = \$\d/);
    const flagged = updates.filter((s) => /"active" = /.test(s)).map((s) => s.split('"')[1]);
    expect(flagged.sort()).toEqual(['channel', 'partner', 'route', 'translation_rule']);
    // A grammar is archived with every version of its message type.
    expect(updates.find((s) => s.startsWith('update "grammar"'))).toMatch(/"message_type" = /);
  });

  it('WP-822 REQ-API-012 a restore clears archived_at and leaves active alone; a shared grammar is skipped', async () => {
    const { sql } = await run([[]], async (tx) => {
      await repo.setArchived(tx, 'CHANNEL', X, null);
      await repo.setArchived(tx, 'GRAMMAR', X, null);
    });
    expect(sql).toHaveLength(2);
    expect(sql[0]).toMatch(/^update "channel" set "archived_at" = \$1 where/);
    expect(sql[0]).not.toMatch(/"active"/);
  });

  it('WP-822 REQ-PRT-010 setActive writes the flag of the flagged kinds only', async () => {
    const { sql } = await run([], async (tx) => {
      await repo.setActive(tx, 'TRANSLATION_RULE', X, true);
      await repo.setActive(tx, 'MAPPING', X, true);
    });
    expect(sql).toEqual([expect.stringMatching(/^update "translation_rule" set "active" = \$1/)]);
  });

  it('WP-822 AC3 REQ-API-012 restoreCollides checks codes and grammar types among unarchived items', async () => {
    const { result, sql } = await run(
      [[['CH']], [[Y]], [['CH']], [], [], [['json', 'ZZ']], [[Y]], []],
      async (tx) => [
        await repo.restoreCollides(tx, 'CHANNEL', X),
        await repo.restoreCollides(tx, 'MAPPING', X),
        await repo.restoreCollides(tx, 'CODE_LIST', X),
        await repo.restoreCollides(tx, 'GRAMMAR', X),
        await repo.restoreCollides(tx, 'GRAMMAR', X),
        await repo.restoreCollides(tx, 'TRANSLATION_RULE', X),
      ],
    );
    expect(result).toEqual([true, false, false, true, false, false]);
    expect(sql[1]).toMatch(/"archived_at" is null/);
  });
});
