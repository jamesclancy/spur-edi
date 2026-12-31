import { readdir, readFile } from 'node:fs/promises';
import { registerLocaldirChannel } from '@spur/channels';
import { childId, SpurError } from '@spur/domain';
import { snapshotEdifactEnvelope, tokenizeEdifact, tokenizeX12 } from '@spur/edi-core';
import { describe, expect, it, vi } from 'vitest';
import { controlNumber } from '../../src/envelope/numbers.ts';
import { writeEdifact } from '../../src/envelope/write.ts';
import {
  ATTEMPT_LIMIT,
  createEngineHandlers,
  LEASE_SECONDS,
  selectOutboundLeg,
} from '../../src/index.ts';
import { channel, tempFolder } from '../deliver/support.ts';
import {
  crashAfter,
  events,
  readObject,
  sweepExpiredLeases,
  TENANT,
  type World,
} from '../framework/support.ts';
import {
  BUYER,
  compiled,
  documentsOf,
  issuesOf,
  ORDERS,
  ROUTE,
  receive,
  SUPPLIER,
} from '../parse/support.ts';
import { jsonOrder, publish } from '../translate/support.ts';
import {
  DEMO_850,
  deliverJobs,
  EDIFACT_SETTINGS,
  edifactOrder,
  edifactTree,
  OUT_CHANNEL,
  ordersFile,
  outboundWorld,
  outLeg,
  processJob,
  profile,
  readOutbound,
  send,
  X12_SETTINGS,
  x12Order,
} from './support.ts';

const counter = (world: World, key: string) => world.adapters.tracking.getCounter(TENANT, key);
const isa13 = (text: string | undefined) => text?.split('*')[13];

describe('merge none', () => {
  it('REQ-ENG-040 REQ-BLOB-001 AC1 a JSON document becomes one file, one artifact and one deliver job', async () => {
    const world = await outboundWorld();
    const { failed, documents, files, contents } = await send(world);
    expect(failed).toEqual([]);
    expect(documents).toMatchObject([{ status: 'ok', stage: 'translated' }]);
    const id = childId(documents[0]?.id ?? '', 'enveloped', 0);
    expect(files).toMatchObject([
      {
        id,
        kind: 'file',
        direction: 'out',
        stage: 'enveloped',
        status: 'queued',
        editype: 'json',
        messageType: 'acme_order_v1',
        channelId: OUT_CHANNEL,
        routeId: ROUTE,
        fromPartnerId: SUPPLIER,
        toPartnerId: BUYER,
        test: false,
        parentIds: [documents[0]?.id],
        blob: { key: `t/${TENANT}/out/2026/12/23/${id}`, offset: 0 },
      },
    ]);
    expect(files[0]?.controlRef).toBeUndefined();
    expect(files[0]?.blob?.length).toBe(Buffer.byteLength(contents[0] ?? ''));
    expect(JSON.parse(contents[0] ?? '')).toMatchObject({ header: { orderNumber: 'PO-1' } });
    expect(await deliverJobs(world)).toMatchObject([{ artifactId: id, stage: 'enveloped' }]);
  });

  it('REQ-ENG-015 AC1 the registered stages take a file from arrival to a localdir folder', async () => {
    const folder = await tempFolder();
    const world = await outboundWorld([x12Order()], {
      channels: [
        channel({
          id: OUT_CHANNEL,
          settings: { folder },
          filenameTemplate: '{controlRef}.x12',
        }),
      ],
    });
    registerLocaldirChannel(world.deps.channels);
    const { id } = await receive(world, ordersFile());
    expect(await processJob(world, id)).toEqual([]);
    while ((await world.adapters.queue.pump(createEngineHandlers(world.deps))) > 0);
    const { files, contents } = await readOutbound(world, id);
    expect(files).toMatchObject([{ stage: 'sent', status: 'ok', filename: '000000001.x12' }]);
    expect(await readdir(folder)).toEqual(['000000001.x12']);
    expect(await readFile(`${folder}/000000001.x12`, 'utf8')).toBe(contents[0]);
  });

  it('REQ-ENG-040 each output document gets a file and numbers of its own, in order', async () => {
    const world = await outboundWorld([x12Order('A'), x12Order('B')]);
    const { files, contents } = await send(world);
    expect(files).toHaveLength(2);
    const byNumber = contents.map((text) => `${isa13(text)} ${/ZHD\*(\w)/.exec(text)?.[1]}`);
    expect(byNumber.sort()).toEqual(['000000001 A', '000000002 B']);
  });

  it('REQ-ENG-040 WP-306b a document whose leg merges is ok and waits in its batch', async () => {
    const legs = [outLeg({ mergePolicy: { kind: 'per-run' } })];
    const world = await outboundWorld([x12Order()], { legs });
    const { id } = await receive(world, ordersFile());
    expect(await processJob(world, id)).toEqual([]);
    const [parsed] = await documentsOf(world, id);
    const documents = await documentsOf(world, parsed?.id ?? '');
    expect(documents).toMatchObject([{ stage: 'translated', status: 'ok' }]);
    expect(await documentsOf(world, documents[0]?.id ?? '')).toMatchObject([
      { kind: 'file', direction: 'out', stage: 'translated', status: 'queued' },
    ]);
    expect(await deliverJobs(world)).toEqual([]);
    expect(await counter(world, `ctl:x12:isa:${BUYER}`)).toBeNull();
  });

  it('section 8 a passthrough document goes from parse to its file', async () => {
    const world = await outboundWorld();
    const { routes } = await world.adapters.configSnapshots.current(TENANT);
    await publish(world, { routes: routes.map((r) => ({ ...r, mode: 'passthrough' })) });
    const { id } = await receive(world, ordersFile());
    await processJob(world, id);
    // Here the parsed document itself is the file's parent.
    const { documents: files } = await readOutbound(world, id);
    expect(files).toMatchObject([
      { kind: 'file', stage: 'enveloped', editype: 'edifact', toPartnerId: SUPPLIER },
    ]);
  });
});

describe('leg selection', () => {
  const doc = { editype: 'json', messageType: 'M', toPartnerId: BUYER, test: false } as const;
  const none = { partnerGroups: [] };

  it('REQ-ENG-040 AC2 the first leg by seq whose filters all match wins', () => {
    const outbound = [
      outLeg({ id: 'c', seq: 3 }),
      outLeg({ id: 'b', seq: 2, editype: 'json', messageType: 'M', toPartnerId: BUYER }),
      outLeg({ id: 'a', seq: 1, toPartnerId: SUPPLIER }),
    ];
    expect(selectOutboundLeg({ outbound }, doc, none)?.id).toBe('b');
    expect(selectOutboundLeg({ outbound }, { ...doc, messageType: 'N' }, none)?.id).toBe('c');
    expect(selectOutboundLeg({ outbound }, { ...doc, editype: 'xml' }, none)?.id).toBe('c');
    expect(selectOutboundLeg({ outbound: outbound.slice(2) }, doc, none)).toBeUndefined();
  });

  it('REQ-ENG-040 AC2 a group filter matches its members only', () => {
    const outbound = [outLeg({ toGroupId: 'g' })];
    const config = { partnerGroups: [{ id: 'g', code: 'G', name: 'G', partnerIds: [BUYER] }] };
    expect(selectOutboundLeg({ outbound }, doc, config)).toBeDefined();
    expect(selectOutboundLeg({ outbound }, { ...doc, toPartnerId: SUPPLIER }, config)).toBe(
      undefined,
    );
    const { toPartnerId: _, ...unknown } = doc;
    expect(selectOutboundLeg({ outbound }, unknown, config)).toBeUndefined();
  });

  it('REQ-ENG-040 Q-027 AC2 a test filter skips production documents, and the reverse', () => {
    const outbound = [
      outLeg({ id: 'test', seq: 1, testIndicator: true }),
      outLeg({ id: 'production', seq: 2, testIndicator: false }),
    ];
    expect(selectOutboundLeg({ outbound }, doc, none)?.id).toBe('production');
    expect(selectOutboundLeg({ outbound }, { ...doc, test: true }, none)?.id).toBe('test');
  });

  it('REQ-ENG-040 AC2 no match puts the document in error NO_OUTBOUND_LEG', async () => {
    const world = await outboundWorld(undefined, { legs: [outLeg({ toPartnerId: SUPPLIER })] });
    const { failed, documents, files } = await send(world);
    expect(failed).toEqual([]);
    expect(documents).toMatchObject([
      {
        stage: 'translated',
        status: 'error',
        error: { code: 'NO_OUTBOUND_LEG', details: { routeId: ROUTE, toPartnerId: BUYER } },
      },
    ]);
    expect(files).toEqual([]);
    expect(await deliverJobs(world)).toEqual([]);
  });
});

describe('X12', () => {
  it.each([
    [true, 'T'],
    [false, 'P'],
  ])(
    'REQ-ENV-001 REQ-ENV-003 AC3 test %s gives ISA15 %s, counter numbers and right counts',
    async (test, usage) => {
      const world = await outboundWorld([x12Order()]);
      const { tracking } = world.adapters;
      await tracking.resetCounter(TENANT, `ctl:x12:isa:${BUYER}`, 41n);
      await tracking.resetCounter(TENANT, `ctl:x12:gs:${BUYER}`, 16n);
      await tracking.resetCounter(TENANT, `ctl:x12:st:${BUYER}`, 6n);
      const { files, contents } = await send(world, ordersFile(test));
      expect(contents[0]).toBe(
        [
          `ISA*00*NONE      *00*NONE      *ZZ*SPUR           *ZZ*DEMOBUYER      *261223*1000*^*00501*000000042*1*${usage}*:`,
          'GS*PO*SPURAPP*BUYERAPP*20261223*1000*17*X*005010',
          'ST*850*0007',
          'ZHD*PO-1*20261221',
          'ZTT*1',
          'SE*4*0007',
          'GE*1*17',
          'IEA*1*000000042',
          '',
        ].join('~'),
      );
      const parsed = tokenizeX12(Buffer.from(contents[0] ?? ''), DEMO_850);
      expect([...parsed.records].map((r) => r.id)).toEqual(['ST', 'ZHD', 'ZTT', 'SE']);
      expect(parsed.issues).toEqual([]);
      expect(files).toMatchObject([{ controlRef: '000000042', test }]);
    },
  );

  it('REQ-ENV-001 AC3 a transaction set without a known GS01 is CONFIG_INVALID', async () => {
    const world = await outboundWorld([x12Order('PO-1', '855')]);
    const { documents } = await send(world);
    expect(documents[0]?.error).toMatchObject({
      code: 'CONFIG_INVALID',
      details: { transactionSet: '855' },
    });
    expect(await counter(world, `ctl:x12:isa:${BUYER}`)).toBeNull();
  });

  it('REQ-ENV-003 numbers start again at 1 after the highest one', () => {
    expect(controlNumber('isa', 999_999_999n)).toBe('999999999');
    expect(controlNumber('isa', 1_000_000_000n)).toBe('000000001');
    expect(controlNumber('st', 1_000_000_001n)).toBe('0002');
    expect(controlNumber('unb', 100_000_000_000_000n)).toBe('1');
  });

  it('REQ-ENV-003 Q-274 Q-335 a profile limit wraps its level only, with the same width', () => {
    const limits = { isa: 99_999, st: 9_999 };
    expect(controlNumber('isa', 99_999n, limits)).toBe('000099999');
    expect(controlNumber('isa', 100_000n, limits)).toBe('000000001');
    expect(controlNumber('st', 10_000n, limits)).toBe('0001');
    expect(controlNumber('st', 29_997n, limits)).toBe('9999');
    expect(controlNumber('gs', 100_000n, limits)).toBe('100000');
    expect(controlNumber('unh', 3n, { unh: 2 })).toBe('1');
  });

  const x12Profiles = (over: Partial<typeof X12_SETTINGS>) => ({
    envelopeProfiles: [profile('p-x12', { ...X12_SETTINGS, ...over })],
  });

  it('REQ-ENV-003 REQ-CNT-001 Q-274 AC4 ST02 wraps at the profile limit and the counter goes on', async () => {
    const world = await outboundWorld(
      [x12Order()],
      x12Profiles({ controlNumberLimits: { st: 9999 } }),
    );
    const { tracking } = world.adapters;
    await tracking.resetCounter(TENANT, `ctl:x12:st:${BUYER}`, 9998n);
    const segment = (text: string | undefined, tag: string) =>
      text
        ?.split('~')
        .map((s) => s.split('*'))
        .find((s) => s[0] === tag);
    const first = (await send(world, ordersFile(false, '1'))).contents[0];
    expect(segment(first, 'ST')?.[2]).toBe('9999');
    expect(segment(first, 'SE')?.[2]).toBe('9999');
    const second = (await send(world, ordersFile(false, '2'))).contents[0];
    expect(segment(second, 'ST')?.[2]).toBe('0001');
    expect(segment(second, 'SE')?.[2]).toBe('0001');
    expect(await counter(world, `ctl:x12:st:${BUYER}`)).toBe(10000n);
    expect(isa13(first)).toBe('000000001');
    expect(isa13(second)).toBe('000000002');
  });

  it('REQ-ENV-001 Q-274 AC6 an 855 takes GS01 from the profile and parses back', async () => {
    const world = await outboundWorld(
      [x12Order('PO-1', '855'), x12Order('PO-2', '850')],
      x12Profiles({ functionalIds: { '855': 'PR', '860': 'PC' } }),
    );
    const { documents, contents } = await send(world);
    expect(documents.map((d) => d.status)).toEqual(['ok', 'ok']);
    const bySet = new Map(contents.map((text) => [text.split('~')[2]?.split('*')[1], text]));
    const gs01 = (set: string) => bySet.get(set)?.split('~')[1]?.split('*')[1];
    expect(gs01('855')).toBe('PR');
    expect(gs01('850')).toBe('PO');
    const demo855 = { ...DEMO_850, syntax: { ...DEMO_850.syntax, transactionSetId: '855' } };
    const parsed = tokenizeX12(Buffer.from(bySet.get('855') ?? ''), demo855);
    expect([...parsed.records].map((r) => r.id)).toEqual(['ST', 'ZHD', 'ZTT', 'SE']);
    expect(parsed.issues).toEqual([]);
  });

  it('REQ-ENV-001 Q-274 AC6 without the entry an 855 is still CONFIG_INVALID', async () => {
    const world = await outboundWorld(
      [x12Order('PO-1', '855')],
      x12Profiles({ functionalIds: { '860': 'PC' } }),
    );
    const { documents } = await send(world);
    expect(documents[0]).toMatchObject({
      status: 'error',
      error: {
        code: 'CONFIG_INVALID',
        message: 'No functional id (GS01) is known for the transaction set',
        details: { transactionSet: '855' },
      },
    });
    expect(await counter(world, `ctl:x12:isa:${BUYER}`)).toBeNull();
  });
  it('WP-909a AC4 REQ-ENV-001 Q-1181 an invented ZZ1 set takes GS01 from functionalIds', async () => {
    const world = await outboundWorld(
      [x12Order('PO-1', 'ZZ1')],
      x12Profiles({ functionalIds: { ZZ1: 'ZZ' } }),
    );
    const { documents, contents } = await send(world);
    expect(documents.map((d) => d.status)).toEqual(['ok']);
    const segments = (contents[0] ?? '').split('~').map((s) => s.split('*'));
    expect(segments.find((s) => s[0] === 'GS')?.[1]).toBe('ZZ');
    expect(segments.find((s) => s[0] === 'ST')?.[1]).toBe('ZZ1');
  });

  it('WP-909a AC5 REQ-ENV-001 without an entry an outbound ZZ1 is still CONFIG_INVALID', async () => {
    const world = await outboundWorld(
      [x12Order('PO-1', 'ZZ1')],
      x12Profiles({ functionalIds: { '855': 'PR' } }),
    );
    const { documents } = await send(world);
    expect(documents[0]).toMatchObject({
      status: 'error',
      error: {
        code: 'CONFIG_INVALID',
        message: 'No functional id (GS01) is known for the transaction set',
        details: { transactionSet: 'ZZ1' },
      },
    });
    expect(await counter(world, `ctl:x12:isa:${BUYER}`)).toBeNull();
  });
});

describe('EDIFACT', () => {
  it('REQ-ENV-002 REQ-ENV-003 AC4 UNB, UNH and UNZ carry the parties, counter numbers and counts', async () => {
    const world = await outboundWorld([edifactOrder()]);
    await world.adapters.tracking.resetCounter(TENANT, `ctl:edifact:unb:${BUYER}`, 99n);
    const { files, contents } = await send(world);
    expect(contents[0]).toBe(
      "UNB+UNOC:3+SPUR:ZZ+DEMOBUYER:ZZ+261223:1000+100'UNH+1+ORDERS:D:96A:UN'BGM+220+PO-1+9'UNT+3+1'UNZ+1+100'",
    );
    expect(tokenizeEdifact(Buffer.from(contents[0] ?? ''), compiled(ORDERS)).issues).toEqual([]);
    expect(files).toMatchObject([{ controlRef: '100', test: false }]);
  });

  it.each([
    ['always', undefined, true],
    ['when-non-default', undefined, false],
    ['when-non-default', '|', true],
    ['never', undefined, false],
  ] as const)(
    'REQ-ENV-002 AC4 UNA emission %s with element separator %s',
    async (unaEmission, element, una) => {
      const separators = element && {
        separators: { component: ':', element, decimal: '.' as const, release: '?', segment: "'" },
      };
      const settings = { ...EDIFACT_SETTINGS, unaEmission, ...separators };
      const world = await outboundWorld([edifactOrder()], {
        envelopeProfiles: [profile('p', settings)],
      });
      const { contents } = await send(world);
      expect(contents[0]?.startsWith(`UNA:${element ?? '+'}.? '`)).toBe(una);
    },
  );

  it('REQ-ENV-002 AC4 syntax version 4 has a date with its century', async () => {
    const world = await outboundWorld([edifactOrder()], {
      envelopeProfiles: [profile('p', { ...EDIFACT_SETTINGS, syntaxVersion: '4' })],
    });
    expect((await send(world)).contents[0]).toContain('+20261223:1000+');
  });

  it.each([
    [true, false],
    [false, true],
  ])(
    'REQ-ENV-002 AC4 test document %s or profile %s sets the test indicator',
    async (test, testIndicator) => {
      const world = await outboundWorld([edifactOrder()], {
        envelopeProfiles: [profile('p', { ...EDIFACT_SETTINGS, testIndicator })],
      });
      const { files, contents } = await send(world, ordersFile(test));
      expect(contents[0]).toContain("+1++++++1'UNH");
      expect(files[0]?.test).toBe(true);
    },
  );

  it('REQ-ENV-002 Q-173 AC4 with groups a message is in UNG..UNE, and a run of one type shares it', async () => {
    const groups = { sender: { id: 'GS' }, recipient: { id: 'GR' } };
    const settings = { ...EDIFACT_SETTINGS, groups };
    const world = await outboundWorld([edifactOrder()], {
      envelopeProfiles: [profile('p', settings)],
    });
    expect((await send(world)).contents[0]).toMatch(
      /'UNG\+ORDERS\+GS\+GR\+.*'UNE\+1\+1'UNZ\+1\+1'$/,
    );

    const grammar = compiled(ORDERS);
    const types = ['ORDERS', 'ORDERS', 'ORDCHG'];
    const { bytes } = writeEdifact(
      types.map((type, i) => ({ tree: edifactTree(type), grammar, reference: `${i + 1}` })),
      settings,
      '7',
      { at: new Date(0), passwords: {} },
    );
    const [found] = snapshotEdifactEnvelope(tokenizeEdifact(bytes, grammar).interchanges ?? []);
    expect(found?.documents.map((d) => [d.reference, d.group])).toEqual([
      ['1', 0],
      ['2', 0],
      ['3', 1],
    ]);
  });
});

describe('profiles', () => {
  const receiverOf = async (world: World) =>
    (await send(world)).contents[0]
      ?.split('*')
      .slice(6, 9)
      .map((s) => s.trim());

  it('REQ-ENV-005 AC5 partner beats editype default beats tenant default, field by field', async () => {
    const tenant = profile('p1', X12_SETTINGS);
    const forEditype = profile('p2', { editype: 'x12', senderId: 'LEG', receiverId: 'LEG' });
    const partner = profile('p3', { editype: 'x12', receiverId: 'PARTNER' }, BUYER);
    const other = profile('p0', { editype: 'x12', receiverId: 'OTHER' }, SUPPLIER);
    const legs = [outLeg({ envelopeProfileId: 'p2' })];
    const run = async (envelopeProfiles: (typeof tenant)[], leg = legs) =>
      receiverOf(await outboundWorld([x12Order()], { legs: leg, envelopeProfiles }));
    expect(await run([partner, forEditype, tenant, other])).toEqual(['LEG', 'ZZ', 'PARTNER']);
    expect(await run([forEditype, tenant, other])).toEqual(['LEG', 'ZZ', 'LEG']);
    expect(await run([tenant, other], [outLeg()])).toEqual(['SPUR', 'ZZ', 'DEMOBUYER']);
    // A leg may also name the receiver's own profile.
    const named = [outLeg({ envelopeProfileId: 'p3' })];
    expect(await run([partner, tenant], named)).toEqual(['SPUR', 'ZZ', 'PARTNER']);
  });

  it.each([
    ['no profile', [], undefined],
    ['an incomplete profile', [profile('p', { editype: 'x12', senderId: 'A' })], undefined],
    ['a named profile of another partner', [profile('p', X12_SETTINGS, SUPPLIER)], 'p'],
    ['a named profile of another editype', [profile('p', EDIFACT_SETTINGS)], 'p'],
  ])('REQ-ENV-005 %s is CONFIG_INVALID and uses no number', async (_, envelopeProfiles, id) => {
    const legs = [outLeg(id === undefined ? {} : { envelopeProfileId: id })];
    const world = await outboundWorld([x12Order()], { legs, envelopeProfiles });
    const { documents, files } = await send(world);
    expect(documents).toMatchObject([{ status: 'error', error: { code: 'CONFIG_INVALID' } }]);
    expect(files).toEqual([]);
    expect(await counter(world, `ctl:x12:isa:${BUYER}`)).toBeNull();
  });
});

describe('re-runs and concurrency', () => {
  it.each([
    ['tracking.allocateCounter', 2],
    // The chunk object is put first, then the outbound file.
    ['blobs.put', 2],
    ['tracking.writeChildGroups', 1],
    ['queue.send', 1],
  ] as const)(
    'REQ-ENV-003 REQ-BLOB-001 REQ-ENG-004 AC6 a crash after %s keeps the numbers and the object',
    async (step, nth) => {
      const world = await outboundWorld([x12Order()]);
      const { id } = await receive(world, ordersFile());
      const { deps, calls } = crashAfter(world, step, nth);
      await processJob(world, id, deps);
      expect(calls.filter((c) => c === step).length).toBeGreaterThanOrEqual(nth);
      world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
      expect(await sweepExpiredLeases(world)).toEqual([id]);
      const put = vi.spyOn(world.adapters.blobs, 'put');
      expect(await processJob(world, id)).toEqual([]);
      const { documents, files, contents } = await readOutbound(world, id);
      expect(documents).toMatchObject([{ status: 'ok' }]);
      expect(files).toHaveLength(1);
      expect(isa13(contents[0])).toBe(files[0]?.controlRef);
      const stored = await Promise.allSettled(put.mock.results.map((r) => r.value));
      const written = put.mock.calls.filter(
        ([key], i) => key.includes('/out/') && stored[i]?.status === 'fulfilled',
      );
      expect(written).toHaveLength(step.startsWith('tracking.allocate') ? 1 : 0);
      expect(files[0]?.controlRef).toBe('000000001');
      expect(await counter(world, `ctl:x12:isa:${BUYER}`)).toBe(1n);
      const jobs = await deliverJobs(world);
      expect(new Set(jobs.map((j) => j.artifactId))).toEqual(new Set([files[0]?.id]));
    },
  );

  it('REQ-ENV-003 REQ-ENG-004 Q-274 AC8 with a limit a re-run after a crash writes the same bytes', async () => {
    const world = await outboundWorld([x12Order()], {
      envelopeProfiles: [profile('p-x12', { ...X12_SETTINGS, controlNumberLimits: { st: 9999 } })],
    });
    await world.adapters.tracking.resetCounter(TENANT, `ctl:x12:st:${BUYER}`, 9999n);
    const { id } = await receive(world, ordersFile());
    const { deps } = crashAfter(world, 'tracking.writeChildGroups', 1);
    await processJob(world, id, deps);
    const before = (await readOutbound(world, id)).contents;
    expect(before).toHaveLength(1);
    world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
    expect(await sweepExpiredLeases(world)).toEqual([id]);
    expect(await processJob(world, id)).toEqual([]);
    const { documents, contents } = await readOutbound(world, id);
    expect(documents).toMatchObject([{ status: 'ok' }]);
    expect(contents).toEqual(before);
    expect(contents[0]?.split('~')[2]).toBe('ST*850*0001');
    expect(await counter(world, `ctl:x12:st:${BUYER}`)).toBe(10000n);
  });

  it('REQ-CNT-001 REQ-ENV-003 AC7 100 concurrent steps get 100 distinct ISA13 without gaps', async () => {
    const world = await outboundWorld([x12Order()]);
    const ids: string[] = [];
    for (let i = 0; i < 100; i++) ids.push((await receive(world, ordersFile(false, `${i}`))).id);
    const failed = await Promise.all(ids.map((id) => processJob(world, id)));
    expect(failed.flat()).toEqual([]);
    const all = await Promise.all(ids.map((id) => readOutbound(world, id)));
    expect(all.map(({ contents }) => Number(isa13(contents[0]))).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 100 }, (_, i) => i + 1),
    );
  });

  it('REQ-ENG-005 Q-270 a failing counter retries the job, then fails only its document', async () => {
    const world = await outboundWorld([jsonOrder('PO-1'), x12Order()]);
    vi.spyOn(world.adapters.tracking, 'allocateCounter').mockRejectedValue(new Error('down'));
    const { id } = await receive(world, ordersFile());
    expect(await processJob(world, id)).toEqual(['m1']);
    expect((await readOutbound(world, id)).documents).toEqual([]);
    expect(await processJob(world, id, world.deps, ATTEMPT_LIMIT)).toEqual([]);
    const { documents, files } = await readOutbound(world, id);
    expect(documents.map((d) => d.error?.code ?? d.status).sort()).toEqual(['INTERNAL', 'ok']);
    expect(files).toMatchObject([{ editype: 'json' }]);
  });
});

describe('passwords', () => {
  const settings = {
    ...EDIFACT_SETTINGS,
    recipientReferenceRef: 'partner/unb',
    recipientReferenceQualifier: 'AA',
    groups: {
      sender: { id: 'GS' },
      recipient: { id: 'GR' },
      applicationPasswordRef: 'partner/ung',
    },
  };
  const secretWorld = () =>
    outboundWorld([edifactOrder()], { envelopeProfiles: [profile('p', settings)] });

  /** Everything the run left outside the outbound object. */
  async function traces(world: World) {
    const { files, documents } = await send(world);
    const all = [...files, ...documents];
    const logged = await Promise.all(all.map((a) => events(world, a.id)));
    return { files, documents, text: JSON.stringify([world.lines, world.metrics, all, logged]) };
  }

  it('REQ-ENV-002 Q-199 AC8 S005 and UNG 0058 are resolved, written, and in no log or event', async () => {
    const world = await secretWorld();
    await world.adapters.secrets.put('partner/unb', { password: 'S3CRETUNB' });
    await world.adapters.secrets.put('partner/ung', { password: 'S3CRETUNG' });
    const { files, text } = await traces(world);
    const written = await readObject(world, files[0]?.blob?.key ?? '');
    expect(written).toContain("+1+S3CRETUNB:AA'UNG+");
    expect(written).toContain("+S3CRETUNG'UNH");
    expect(text).not.toContain('S3CRET');
  });

  it.each([
    ['is unknown', undefined],
    ['has no password field', { other: 'S3CRET' }],
    ['is longer than the element', { password: 'S3CRETS3CRETS3CRET' }],
  ])('REQ-ENV-002 Q-199 AC8 a reference that %s is CONFIG_INVALID', async (_, secret) => {
    const world = await secretWorld();
    await world.adapters.secrets.put('partner/ung', { password: 'S3CRETUNG' });
    if (secret !== undefined) {
      await world.adapters.secrets.put('partner/unb', secret as Record<string, string>);
    }
    const { files, documents, text } = await traces(world);
    expect(documents).toMatchObject([{ status: 'error', error: { code: 'CONFIG_INVALID' } }]);
    expect(files).toEqual([]);
    expect(text).not.toContain('S3CRET');
  });

  it('Q-199 AC8 a store that is down retries the job', async () => {
    const world = await secretWorld();
    vi.spyOn(world.adapters.secrets, 'get').mockRejectedValue(new SpurError('INTERNAL', 'down'));
    expect((await send(world)).failed).toEqual(['m1']);
  });
});

describe('rejected trees', () => {
  it("REQ-ENG-040 AC9 a value X12 cannot carry gives SERIALIZE_INVALID with the writer's issues", async () => {
    const world = await outboundWorld([x12Order('PO*1')]);
    const { documents, files } = await send(world);
    expect(documents).toMatchObject([{ status: 'error', error: { code: 'SERIALIZE_INVALID' } }]);
    expect(issuesOf(documents[0])).toMatchObject([
      { code: 'FIELD_INVALID', recordId: 'ZHD', field: 'ZHD01' },
    ]);
    expect(files).toEqual([]);
    expect(await counter(world, `ctl:x12:isa:${BUYER}`)).toBeNull();
  });

  it('REQ-ENG-040 AC9 a document that does not start with its header gives SERIALIZE_INVALID', async () => {
    const edifact = { ...edifactOrder(), tree: { ...edifactTree(), c: edifactTree().c?.slice(1) } };
    const x12 = x12Order();
    const bare = { ...x12, tree: { rec: 'X', f: {}, c: [{ rec: 'ZTT', f: { ZTT01: '1' } }] } };
    const world = await outboundWorld([edifact as typeof x12, bare]);
    const { documents } = await send(world);
    expect(documents.map((d) => d.error?.code)).toEqual(['SERIALIZE_INVALID', 'SERIALIZE_INVALID']);
  });
});
