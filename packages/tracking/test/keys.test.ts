import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { DEFAULT_RETENTION, encodeArtifact } from '../src/codecs/index.ts';
import {
  ackDueBucket,
  ackDueShard,
  INDEX_NAMES,
  ITEM_TYPES,
  indexKeys,
  indexPk,
  keys,
  leaseShard,
  parseIndexPk,
  parseItemKey,
  prefixes,
  QUEUED_SHARDS,
  queuedShard,
  stableHash,
  tenantPrefix,
} from '../src/keys.ts';

const T = '0190a000-0000-7000-8000-000000000001';
const A = '0190a000-0000-7000-8000-0000000000a1';
const C = '0190a000-0000-7000-8000-0000000000c1';
const R = '0190a000-0000-7000-8000-0000000000f1';
const B = '0190a000-0000-7000-8000-0000000000b1';
const SHA = 'ab'.repeat(32);
const CN = {
  partnerId: 'p1',
  standard: 'x12',
  level: 'interchange',
  direction: 'in',
  value: '000000001',
};

// Expected keys copied from the section 7 tables, with the placeholders filled in.
const GOLDEN_ITEMS = {
  artifact: [keys.artifact(T, A), { PK: `T#${T}#A#${A}`, SK: 'META' }],
  childLink: [keys.childLink(T, A, C), { PK: `T#${T}#A#${A}`, SK: `C#${C}` }],
  event: [
    keys.event(T, A, '2026-12-21T12:00:00.000Z', 3),
    { PK: `T#${T}#A#${A}`, SK: 'E#2026-12-21T12:00:00.000Z#000003' },
  ],
  run: [keys.run(T, R), { PK: `T#${T}#R#${R}`, SK: 'META' }],
  runCounterShard: [keys.runCounterShard(T, R, 7), { PK: `T#${T}#R#${R}`, SK: 'N#07' }],
  mergeBatch: [keys.mergeBatch(T, 'mk1', B), { PK: `T#${T}#MB#mk1`, SK: `B#${B}` }],
  mergeMember: [keys.mergeMember(T, 'mk1', B, A), { PK: `T#${T}#MB#mk1`, SK: `M#${B}#${A}` }],
  counter: [keys.counter(T, 'invoice-2026'), { PK: `T#${T}#CTR#invoice-2026`, SK: 'META' }],
  counterAllocation: [
    keys.counterAllocation(T, A, 'invoice-2026', 2),
    { PK: `T#${T}#A#${A}`, SK: 'CTR#invoice-2026#2' },
  ],
  inboundSeen: [
    keys.inboundSeen(T, 'ch1', SHA, 'orders.edi'),
    { PK: `T#${T}#SEEN#ch1#${SHA}`, SK: 'orders.edi' },
  ],
  controlNumber: [
    keys.controlNumber(T, {
      partnerId: 'p1',
      standard: 'x12',
      level: 'interchange',
      direction: 'in',
      value: '000000001',
    }),
    { PK: `T#${T}#CN#p1#x12#interchange#in`, SK: '000000001' },
  ],
  stateEntry: [keys.stateEntry(T, 'orders', 'PO-1'), { PK: `T#${T}#ST#orders`, SK: 'PO-1' }],
  configPointer: [keys.configPointer(T), { PK: `T#${T}#CFG`, SK: 'META' }],
} as const;

describe('REQ-TRK-001 keys of section 7 frozen', () => {
  it('REQ-TRK-001 golden key for each of the 13 item types', () => {
    expect(Object.keys(GOLDEN_ITEMS).sort()).toEqual([...ITEM_TYPES].sort());
    for (const [type, [actual, expected]] of Object.entries(GOLDEN_ITEMS)) {
      expect(actual, type).toEqual(expected);
      expect(parseItemKey(actual).type, type).toBe(type);
    }
  });

  it('REQ-TRK-001 CR-035 golden key for each of the 5 indexes', () => {
    const shardOfA = stableHash(A);
    const golden = {
      GSI1: [
        indexKeys.gsi1(T, 'p1', '000000042', '2026-12-21T12:00:00.000Z'),
        { GSI1PK: `T#${T}#CTL#p1#000000042`, GSI1SK: '2026-12-21T12:00:00.000Z' },
      ],
      GSI2: [
        indexKeys.gsi2(A, '2026-12-21T13:45:00.000Z'),
        { GSI2PK: `ACKDUE#2026122113#${shardOfA % 8}`, GSI2SK: '2026-12-21T13:45:00.000Z' },
      ],
      GSI3: [
        indexKeys.gsi3(A, '2026-12-21T12:05:00.000Z'),
        { GSI3PK: `PROC#${shardOfA % 16}`, GSI3SK: '2026-12-21T12:05:00.000Z' },
      ],
      GSI4: [
        indexKeys.gsi4(T, '2026-12-21T12:00:00.000Z', A),
        { GSI4PK: `T#${T}#RUNS`, GSI4SK: `2026-12-21T12:00:00.000Z#${A}` },
      ],
      GSI5: [
        indexKeys.gsi5(A, '2026-12-21T12:00:00.000Z'),
        { GSI5PK: `QUEUED#${shardOfA % 16}`, GSI5SK: '2026-12-21T12:00:00.000Z' },
      ],
    };
    expect(Object.keys(golden)).toEqual([...INDEX_NAMES]);
    for (const [, [actual, expected]] of Object.entries(golden)) expect(actual).toEqual(expected);
    expect(indexPk.gsi2('2026122113', 0)).toBe('ACKDUE#2026122113#0');
    expect(indexPk.gsi3(15)).toBe('PROC#15');
    expect(indexPk.gsi5(0)).toBe('QUEUED#0');
    expect(indexPk.gsi5(15)).toBe('QUEUED#15');
  });

  it('CR-036 REQ-TRK-001 the GSI5 merge-file family is MERGEQ#<0..15> / updatedAt on the queued shard', () => {
    const shardOfA = stableHash(A) % 16;
    expect(indexKeys.gsi5Merge(A, '2026-12-21T12:00:00.000Z')).toEqual({
      GSI5PK: `MERGEQ#${shardOfA}`,
      GSI5SK: '2026-12-21T12:00:00.000Z',
    });
    expect(indexKeys.gsi5Merge(A, '2026-12-21T12:00:00.000Z').GSI5PK).toBe(
      indexPk.gsi5Merge(queuedShard(A)),
    );
    expect(indexPk.gsi5Merge(0)).toBe('MERGEQ#0');
    expect(indexPk.gsi5Merge(15)).toBe('MERGEQ#15');
    for (const build of [
      () => indexPk.gsi5Merge(16),
      () => indexPk.gsi5Merge(-1),
      () => indexPk.gsi5Merge(1.5),
      () => indexKeys.gsi5Merge(A, '2026#x'),
    ]) {
      expect(build).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
    }
  });

  it('REQ-TRK-003 run counter shards are N#00 to N#15', () => {
    const sks = Array.from({ length: 16 }, (_, i) => keys.runCounterShard(T, R, i).SK);
    expect(sks[0]).toBe('N#00');
    expect(sks[15]).toBe('N#15');
    expect(new Set(sks).size).toBe(16);
    expect(() => keys.runCounterShard(T, R, 16)).toThrow(/shard/);
    expect(() => keys.runCounterShard(T, R, 1.5)).toThrow(/shard/);
  });

  it('REQ-TRK-001 shard choice is a stable hash of the artifact id', () => {
    // FNV-1a 32-bit reference values: never change, or GSI2 and GSI3 items move shards.
    expect(stableHash('')).toBe(0x811c9dc5);
    expect(stableHash('a')).toBe(0xe40c292c);
    expect(stableHash(A)).toBe(stableHash(A));
    expect(ackDueShard(A)).toBe(stableHash(A) % 8);
    expect(leaseShard(A)).toBe(stableHash(A) % 16);
    // CR-035: GSI5 shards by the same hash as GSI3.
    expect(QUEUED_SHARDS).toBe(16);
    expect(queuedShard(A)).toBe(leaseShard(A));
    expect(ackDueBucket('2026-01-02T03:04:05.678Z')).toBe('2026010203');
    expect(() => ackDueBucket('2026-01-02 03:04')).toThrow(/ISO 8601/);
  });

  it('REQ-TRK-001 inputs containing # or empty inputs are rejected with SpurError', () => {
    const bad = [
      () => keys.artifact('a#b', A),
      () => keys.artifact(T, ''),
      () => keys.counter(T, 'x#y'),
      () => keys.childLink(T, A, 'c#1'),
      () => keys.run(T, 'r#1'),
      () => keys.mergeBatch(T, 'm#1', B),
      () => keys.mergeBatch(T, 'mk1', 'b#1'),
      () => keys.mergeMember(T, 'mk1', B, 'a#1'),
      () => keys.counterAllocation(T, A, 'k#1', 0),
      () => keys.inboundSeen('t#1', 'ch', SHA, 'a.edi'),
      () => keys.inboundSeen(T, 'c#h', SHA, 'a.edi'),
      () => keys.inboundSeen(T, 'ch', 'a#b', 'a.edi'),
      () => keys.inboundSeen(T, 'ch', SHA, ''),
      () => keys.inboundSeen(T, 'ch', SHA, undefined as unknown as string),
      () => keys.stateEntry(T, 'n#s', 'k'),
      () => keys.stateEntry(T, 'ns', ''),
      () => keys.stateEntry(T, 'ns', 1 as unknown as string),
      () => keys.controlNumber(T, { ...CN, partnerId: 'p#1' }),
      () => keys.controlNumber(T, { ...CN, standard: 'x#12' }),
      () => keys.controlNumber(T, { ...CN, level: 'g#1' }),
      () => keys.controlNumber(T, { ...CN, direction: 'i#n' }),
      () => keys.controlNumber(T, { ...CN, value: '' }),
      () => keys.controlNumber(T, { ...CN, value: null as unknown as string }),
      () => keys.event(T, A, '2026#', 0),
      () => indexKeys.gsi1(T, 'p1', 'c#1', '2026-12-21T12:00:00.000Z'),
      () => keys.event(T, A, '2026-12-21T12:00:00.000Z', -1),
      () => keys.counterAllocation(T, A, 'k', 0.5),
      () => indexKeys.gsi1(T, 'p#1', 'c', '2026-12-21T12:00:00.000Z'),
      () => indexPk.gsi2('20261221', 0),
      () => indexPk.gsi2('2026122112', 8),
      () => indexPk.gsi3(16),
      () => indexPk.gsi5(16),
      () => indexPk.gsi5(-1),
      () => indexKeys.gsi5(A, '2026#x'),
      () => queuedShard(''),
      () => prefixes.counterPartitions(T, 'a#'),
      () => tenantPrefix(undefined as unknown as string),
    ];
    for (const build of bad) {
      expect(build).toThrow(expect.objectContaining({ name: 'SpurError', code: 'CONFIG_INVALID' }));
    }
  });

  it.each(['a#b', '#a', 'a#', 'a##b', '#', 'META', 'C#x'])(
    'REQ-TRK-001 CR-029 %s is a whole sort key and parses back to its inputs',
    (value) => {
      const seen = keys.inboundSeen(T, 'ch1', SHA, value);
      expect(seen).toEqual({ PK: `T#${T}#SEEN#ch1#${SHA}`, SK: value });
      expect(parseItemKey(seen)).toEqual({
        type: 'inboundSeen',
        tenantId: T,
        channelId: 'ch1',
        sha256: SHA,
        filename: value,
      });
      const number = keys.controlNumber(T, { ...CN, value });
      expect(number).toEqual({ PK: `T#${T}#CN#p1#x12#interchange#in`, SK: value });
      expect(parseItemKey(number)).toEqual({ type: 'controlNumber', tenantId: T, ...CN, value });
      const state = keys.stateEntry(T, 'orders', value);
      expect(state).toEqual({ PK: `T#${T}#ST#orders`, SK: value });
      expect(parseItemKey(state)).toEqual({
        type: 'stateEntry',
        tenantId: T,
        namespace: 'orders',
        key: value,
      });
    },
  );

  it('REQ-TRK-001 query prefixes', () => {
    expect(prefixes.childLinks).toBe('C#');
    expect(prefixes.events).toBe('E#');
    expect(prefixes.runCounterShards).toBe('N#');
    expect(prefixes.mergeBatches).toBe('B#');
    expect(prefixes.mergeMembers(B)).toBe(`M#${B}#`);
    expect(prefixes.counterAllocations).toBe('CTR#');
    expect(prefixes.counterPartitions(T, '')).toBe(`T#${T}#CTR#`);
    expect(prefixes.counterPartitions(T, 'po-')).toBe(`T#${T}#CTR#po-`);
  });

  it('REQ-TRK-001 parsers return the inputs and reject foreign keys', () => {
    expect(parseItemKey(keys.event(T, A, '2026-12-21T12:00:00.000Z', 12))).toEqual({
      type: 'event',
      tenantId: T,
      artifactId: A,
      at: '2026-12-21T12:00:00.000Z',
      seq: 12,
    });
    expect(parseItemKey(keys.counterAllocation(T, A, 'k', 4))).toMatchObject({
      key: 'k',
      callIndex: 4,
    });
    expect(parseItemKey(keys.mergeMember(T, 'm', B, A))).toMatchObject({
      batchId: B,
      artifactId: A,
    });
    for (const k of [
      { PK: 'X#1', SK: 'META' },
      { PK: `T#${T}#A#${A}`, SK: 'Z#1' },
      { PK: `T#${T}#R#${R}`, SK: 'N#16' },
      { PK: `T#${T}#Q#1`, SK: 'META' },
      { PK: `T#${T}##`, SK: 'META' },
      { PK: `T#${T}#SEEN#ch1#${SHA}`, SK: '' },
      { PK: `T#${T}#SEEN#ch1`, SK: 'a#b' },
      { PK: `T#${T}#ST#a#b`, SK: 'k' },
    ]) {
      expect(() => parseItemKey(k)).toThrow(expect.objectContaining({ code: 'INTERNAL' }));
    }
    expect(parseIndexPk(`T#${T}#CTL#p1#42`)).toEqual({
      index: 'GSI1',
      tenantId: T,
      partnerId: 'p1',
      controlRef: '42',
    });
    expect(parseIndexPk('ACKDUE#2026122113#7')).toEqual({
      index: 'GSI2',
      bucket: '2026122113',
      shard: 7,
    });
    expect(parseIndexPk('PROC#12')).toEqual({ index: 'GSI3', shard: 12 });
    expect(parseIndexPk(`T#${T}#RUNS`)).toEqual({ index: 'GSI4', tenantId: T });
    expect(parseIndexPk('QUEUED#0')).toEqual({ index: 'GSI5', family: 'queued', shard: 0 });
    expect(parseIndexPk('MERGEQ#0')).toEqual({ index: 'GSI5', family: 'merge', shard: 0 });
    for (let shard = 0; shard < QUEUED_SHARDS; shard++) {
      expect(parseIndexPk(indexPk.gsi5(shard))).toEqual({ index: 'GSI5', family: 'queued', shard });
      // CR-036 REQ-TRK-001
      expect(parseIndexPk(indexPk.gsi5Merge(shard))).toEqual({
        index: 'GSI5',
        family: 'merge',
        shard,
      });
    }
    expect(() => indexKeys.gsi4(T, '2026#x', A)).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
    for (const pk of [
      'PROC#16',
      'QUEUED#16',
      'QUEUED#01',
      'QUEUED#',
      'MERGEQ#16',
      'MERGEQ#01',
      'MERGEQ#',
      'ACKDUE#2026122113#8',
      'ACKDUE#20261221#1',
      'X',
    ]) {
      expect(() => parseIndexPk(pk)).toThrow(expect.objectContaining({ code: 'INTERNAL' }));
    }
  });
});

const keyPart = fc.stringMatching(/^[A-Za-z0-9._:-]{1,24}$/);

describe('REQ-TRK-001 property: tenant prefix and sweep tenantId', () => {
  it('REQ-TRK-001 every tenant item key starts with T#<tenantId># and parses back', () => {
    fc.assert(
      fc.property(fc.uuid(), fc.uuid(), keyPart, keyPart, fc.nat({ max: 15 }), (t, id, a, b, n) => {
        const built = [
          keys.artifact(t, id),
          keys.childLink(t, id, a),
          keys.event(t, id, '2026-12-21T12:00:00.000Z', n),
          keys.run(t, id),
          keys.runCounterShard(t, id, n),
          keys.mergeBatch(t, a, b),
          keys.mergeMember(t, a, b, id),
          keys.counter(t, a),
          keys.counterAllocation(t, id, a, n),
          keys.inboundSeen(t, a, b, `${a}.edi`),
          keys.controlNumber(t, {
            partnerId: a,
            standard: 'x12',
            level: 'group',
            direction: 'out',
            value: b,
          }),
          keys.stateEntry(t, a, b),
          keys.configPointer(t),
        ];
        expect(built).toHaveLength(ITEM_TYPES.length);
        for (const k of built) {
          expect(k.PK.startsWith(`T#${t}#`)).toBe(true);
          expect(parseItemKey(k).tenantId).toBe(t);
        }
        expect(
          indexKeys.gsi1(t, a, b, '2026-12-21T12:00:00.000Z').GSI1PK.startsWith(`T#${t}#`),
        ).toBe(true);
      }),
    );
  });

  it('REQ-TRK-001 artifacts in GSI2 and GSI3 carry tenantId as an attribute', () => {
    const iso = fc
      .integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2040, 0, 1) })
      .map((ms) => new Date(ms).toISOString());
    fc.assert(
      fc.property(
        fc.uuid(),
        fc.uuid(),
        fc.uuid(),
        iso,
        iso,
        fc.boolean(),
        (t, id, run, due, lease, out) => {
          const item = encodeArtifact(
            {
              tenantId: t,
              id,
              kind: 'file',
              direction: out ? 'out' : 'in',
              stage: 'sent',
              status: 'processing',
              test: false,
              runId: run,
              parentIds: [],
              attempt: 0,
              leaseUntil: lease,
              ackState: 'expected',
              ackDueAt: due,
              toPartnerId: 'p1',
              controlRef: '42',
              version: 1,
              createdAt: due,
              updatedAt: due,
            },
            DEFAULT_RETENTION,
          );
          expect((item.PK as string).startsWith(`T#${t}#`)).toBe(true);
          expect(item.GSI2PK).toMatch(/^ACKDUE#\d{10}#[0-7]$/);
          expect(item.GSI3PK).toMatch(/^PROC#(\d|1[0-5])$/);
          expect(item.tenantId).toBe(t);
          if (out) expect((item.GSI1PK as string).startsWith(`T#${t}#CTL#`)).toBe(true);
          else expect(item.GSI1PK).toBeUndefined();
        },
      ),
    );
  });
});
