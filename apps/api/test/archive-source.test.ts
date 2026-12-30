import type { ArchiveRepository, ConfigItem, ConfigKind, ConfigUsageRow, Database } from '@spur/db';
import type { AuditEntry } from '@spur/graphql';
import { describe, expect, it } from 'vitest';
import { databaseArchiveSource } from '../src/sources/archive.ts';
import { restoringChanges } from '../src/sources/bundles.ts';
import type { ConfigPublisher } from '../src/sources/config-shared.ts';
import { clock, T } from './fakes.ts';

// Unit tests of the WP-822 archive source over an in-memory repository; config-archive.int.test.ts
// runs it on Postgres with the real compiler, snapshot and audit log.

const TX: Record<string, unknown> = { execute: async () => ({ rows: [] }) };
TX.transaction = async (fn: (tx: unknown) => unknown) => fn(TX);
const db = { transaction: async (fn: (tx: unknown) => unknown) => fn(TX) } as unknown as Database;
const id = (n: number) => `01940000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const CH = id(1);
const RULE = id(2);
const LIST = id(3);
const OTHER_RULE = id(4);
const NOW = clock.now();

const item = (kind: ConfigKind, itemId: string, over: Partial<ConfigItem> = {}): ConfigItem => ({
  kind,
  id: itemId,
  code: 'X',
  name: null,
  archivedAt: null,
  active: kind === 'CODE_LIST' ? null : true,
  ...over,
});

function world(compile: ConfigPublisher['compile'] = async () => undefined) {
  const calls = { publish: 0, audit: [] as AuditEntry[], setActive: [] as boolean[] };
  const items = new Map<string, ConfigItem>([
    [CH, item('CHANNEL', CH)],
    [RULE, item('TRANSLATION_RULE', RULE, { archivedAt: NOW, active: false })],
    [LIST, item('CODE_LIST', LIST)],
  ]);
  const usages = new Map<string, ConfigUsageRow[]>();
  const collides = new Set<string>();
  const repo: ArchiveRepository = {
    get: async (_tx, _kind, itemId) => {
      const found = items.get(itemId);
      return found === undefined ? null : { ...found };
    },
    usages: async (_tx, _kind, itemId) => usages.get(itemId) ?? [],
    setArchived: async (_tx, kind, itemId, at) => {
      const found = items.get(itemId);
      if (found === undefined) return;
      found.archivedAt = at;
      if (at !== null && found.active !== null && kind !== 'CODE_LIST') found.active = false;
    },
    setActive: async (_tx, _kind, itemId, active) => {
      calls.setActive.push(active);
      const found = items.get(itemId);
      if (found !== undefined) found.active = active;
    },
    restoreCollides: async (_tx, _kind, itemId) => collides.has(itemId),
  };
  const publisher: ConfigPublisher = {
    compile,
    publish: async () => {
      calls.publish += 1;
    },
  };
  const record = async (entry: AuditEntry) => {
    calls.audit.push(entry);
  };
  const source = databaseArchiveSource({ db, clock, publisher, archive: repo }, T.acme);
  return { calls, items, usages, collides, record, source };
}

const tie = (a: string, b: string) => ({
  translationRules: [a, b].map((r) => ({
    id: r,
    fromEditype: 'x12',
    fromMessageType: '850',
    alt: '',
    priority: 0,
  })),
  partnerGroups: [],
});

describe('WP-822 REQ-API-012 archive source', () => {
  it('WP-822 AC1 REQ-API-012 an unarchived referrer refuses with IN_USE; archived referrers do not', async () => {
    const w = world();
    const route = { kind: 'ROUTE' as const, id: id(9), code: 'R', name: 'Route', archived: false };
    w.usages.set(CH, [route]);
    expect(await w.source.archive('CHANNEL', CH, w.record)).toEqual({
      kind: 'CHANNEL',
      id: CH,
      archivedAt: null,
      errors: [expect.objectContaining({ code: 'IN_USE', field: ['id'] })],
      usages: [route],
    });
    expect(w.calls).toMatchObject({ publish: 0, audit: [] });
    w.usages.set(CH, [{ ...route, archived: true }]);
    expect(await w.source.archive('CHANNEL', CH, w.record)).toMatchObject({
      archivedAt: NOW.toISOString(),
      errors: [],
      usages: [{ archived: true }],
    });
    expect(w.calls.publish).toBe(1);
    expect(w.calls.audit).toEqual([
      expect.objectContaining({
        action: 'archiveConfigItem',
        entityType: 'channel',
        entityId: CH,
        before: { archivedAt: null, active: true },
        after: { archivedAt: NOW.toISOString(), active: false },
      }),
    ]);
  });

  it('WP-822 REQ-API-012 an unknown id is null; archiving an archived item changes nothing', async () => {
    const w = world();
    expect(await w.source.archive('CHANNEL', id(99), w.record)).toBeNull();
    expect(await w.source.restore('CHANNEL', id(99), w.record)).toBeNull();
    expect(await w.source.usages('CHANNEL', id(99))).toBeNull();
    expect(await w.source.usages('CHANNEL', CH)).toEqual([]);
    expect(await w.source.archive('TRANSLATION_RULE', RULE, w.record)).toMatchObject({
      archivedAt: NOW.toISOString(),
      errors: [],
    });
    expect(await w.source.restore('CODE_LIST', LIST, w.record)).toMatchObject({
      archivedAt: null,
      errors: [],
    });
    expect(w.calls).toMatchObject({ publish: 0, audit: [] });
  });

  it('WP-822 AC4 a code list has no active flag in its audit image', async () => {
    const w = world();
    await w.source.archive('CODE_LIST', LIST, w.record);
    expect(w.calls.audit[0]).toMatchObject({
      entityType: 'code_list',
      before: { archivedAt: null },
      after: { archivedAt: NOW.toISOString() },
    });
    expect(w.calls.audit[0]?.before).not.toHaveProperty('active');
  });

  it('WP-822 AC3 REQ-API-012 a code an unarchived item holds refuses the restore with CONFLICT', async () => {
    const w = world();
    w.collides.add(RULE);
    expect(await w.source.restore('TRANSLATION_RULE', RULE, w.record)).toMatchObject({
      archivedAt: NOW.toISOString(),
      errors: [expect.objectContaining({ code: 'CONFLICT', field: ['id'] })],
    });
    expect(w.calls).toMatchObject({ publish: 0, audit: [] });
  });

  it('WP-822 AC3 REQ-PRT-010 a rule that would tie when active refuses the restore; others restore', async () => {
    const w = world(async () => tie(RULE, OTHER_RULE));
    const refused = await w.source.restore('TRANSLATION_RULE', RULE, w.record);
    expect(refused).toMatchObject({
      archivedAt: NOW.toISOString(),
      errors: [
        expect.objectContaining({
          code: 'CONFLICT',
          message: expect.stringContaining(RULE),
        }),
      ],
    });
    expect(w.calls.setActive).toEqual([true]);
    expect(w.calls.publish).toBe(0);
  });

  it('WP-822 AC3 REQ-PRT-010 a tie between two other rules, or a rule that does not compile, is no conflict', async () => {
    const other = world(async () => tie(OTHER_RULE, id(5)));
    expect(await other.source.restore('TRANSLATION_RULE', RULE, other.record)).toMatchObject({
      archivedAt: null,
      errors: [],
    });
    let calls = 0;
    const broken = world(async () => {
      calls += 1;
      if (calls === 1) throw new Error('no published version');
      return undefined;
    });
    const restored = await broken.source.restore('TRANSLATION_RULE', RULE, broken.record);
    expect(restored).toMatchObject({ archivedAt: null, errors: [] });
    // The fake transaction does not roll the probe back; the real savepoint does.
    expect(broken.calls.audit).toEqual([
      expect.objectContaining({
        action: 'restoreConfigItem',
        before: { archivedAt: NOW.toISOString(), active: false },
      }),
    ]);
    expect(broken.calls.publish).toBe(1);
  });

  it('WP-822 REQ-API-004 an unexpected failure in the probe is not reported as a conflict', async () => {
    const w = world();
    (TX as { transaction: unknown }).transaction = async () => {
      throw new Error('connection lost');
    };
    try {
      await expect(w.source.restore('TRANSLATION_RULE', RULE, w.record)).rejects.toThrow(
        'connection lost',
      );
    } finally {
      TX.transaction = async (fn: (tx: unknown) => unknown) => fn(TX);
    }
  });
});

describe('WP-822 AC6 REQ-API-012 a bundle naming an archived item restores it', () => {
  it('WP-822 AC6 Q-964 a create whose code names an archived item becomes an update from archived', () => {
    const change = (entityType: string, code: string, action: 'create' | 'update' = 'create') => ({
      entityType,
      code,
      action,
      before: null,
      after: { code },
    });
    expect(
      restoringChanges(
        [
          change('channel', 'OLD'),
          change('channel', 'NEW'),
          change('codeList', 'OLD', 'update'),
          change('run', 'OLD'),
          change('route', 'OLD'),
        ],
        { channels: new Set(['OLD']), codeLists: new Set(['OLD']) },
      ),
    ).toEqual([
      { ...change('channel', 'OLD'), action: 'update', before: { code: 'OLD', archived: true } },
      change('channel', 'NEW'),
      change('codeList', 'OLD', 'update'),
      change('run', 'OLD'),
      change('route', 'OLD'),
    ]);
  });
});
