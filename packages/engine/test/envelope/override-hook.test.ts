// WP-321: envelope field override hooks (REQ-SCR-012, CR-030 decision 2, SPEC-Q-387, SPEC-Q-388).
import { tokenizeEdifact } from '@spur/edi-core';
import type { CompiledCodeList, CompiledEnvelopeProfile } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { LEASE_SECONDS } from '../../src/index.ts';
import { crashAfter, sweepExpiredLeases, TENANT, type World } from '../framework/support.ts';
import { outboundDocuments } from '../merge/support.ts';
import { BUYER, compiled, documentsOf, ORDERS, receive } from '../parse/support.ts';
import {
  deliverJobs,
  EDIFACT_SETTINGS,
  edifactOrder,
  hookWorld,
  ordersFile,
  outLeg,
  overrideBundle,
  processJob,
  profile,
  readOutbound,
  send,
  X12_SETTINGS,
  x12Order,
} from './support.ts';

const HOOK = { mapping: 'ENV' };
const counter = (world: World, key: string) => world.adapters.tracking.getCounter(TENANT, key);
const counters = (world: World) =>
  Promise.all(['isa', 'gs', 'st'].map((level) => counter(world, `ctl:x12:${level}:${BUYER}`)));

/** The X12 profile with the override hook, listing `fields`. */
const x12Hooked = (fields = ['ISA06', 'GS02']): CompiledEnvelopeProfile =>
  profile('p-x12', { ...X12_SETTINGS, overrideHook: HOOK, overridableFields: fields });

const REGIONS: CompiledCodeList = {
  id: 'cl-regions',
  code: 'REGIONS',
  name: 'Regions',
  columns: ['region'],
  entries: { 'EU-1': { region: 'EU' }, 'US-1': { region: 'US' } },
};

/** A segment of an X12 file, split into its elements. */
const segment = (text: string | undefined, id: string): string[] =>
  (text ?? '')
    .split('~')
    .find((s) => s.startsWith(`${id}*`))
    ?.split('*') ?? [];

/** A hook body that returns `value` as it is. */
const returns = (value: Record<string, string>) => `return ${JSON.stringify(value)};`;

describe('WP-321 envelope override hooks', () => {
  it('CR-030 REQ-ENV-001 AC1 an X12 hook sets ISA06 and GS02 for EU orders; others keep the profile', async () => {
    const body = `
    const region = ctx.codes.lookup('REGIONS', doc.value('ZHD', 'ZHD01') ?? '', 'region');
    return region === 'EU' ? { ISA06: 'EUDIVISION', GS02: 'EU01' } : {};`;
    const world = await hookWorld(
      [x12Order('EU-1'), x12Order('US-1')],
      [await overrideBundle('ENV', body)],
      { envelopeProfiles: [x12Hooked()], codeLists: [REGIONS] },
    );
    const { failed, documents, contents } = await send(world);
    expect(failed).toEqual([]);
    expect(documents.map((d) => d.status)).toEqual(['ok', 'ok']);
    const byOrder = new Map(contents.map((text) => [segment(text, 'ZHD')[1], text]));
    const eu = byOrder.get('EU-1');
    const us = byOrder.get('US-1');
    expect(segment(eu, 'ISA')[6]).toBe('EUDIVISION     ');
    expect(segment(eu, 'GS')[2]).toBe('EU01');
    expect(segment(us, 'ISA')[6]).toBe('SPUR           ');
    expect(segment(us, 'GS')[2]).toBe('SPURAPP');
    // Everything else still comes from the profile.
    expect(segment(eu, 'ISA')[8]).toBe('DEMOBUYER      ');
    expect(segment(eu, 'GS')[3]).toBe('BUYERAPP');
    expect(world.hookRuns()).toBe(2);
  });

  it('CR-030 REQ-ENV-002 AC2 an EDIFACT hook sets UNB S002 0004 and the file parses back', async () => {
    const world = await hookWorld(
      [edifactOrder()],
      [await overrideBundle('ENV', returns({ 'UNB.S002.0004': '5412345000013' }))],
      {
        envelopeProfiles: [
          profile('p-edifact', {
            ...EDIFACT_SETTINGS,
            overrideHook: HOOK,
            overridableFields: ['UNB.S002.0004'],
          }),
        ],
      },
    );
    const { documents, contents } = await send(world);
    expect(documents).toMatchObject([{ status: 'ok' }]);
    expect(contents[0]).toMatch(/^UNB\+UNOC:3\+5412345000013:ZZ\+DEMOBUYER:ZZ\+/);
    const parsed = tokenizeEdifact(Buffer.from(contents[0] ?? ''), compiled(ORDERS));
    expect(parsed.issues).toEqual([]);
    expect(parsed.interchanges).toHaveLength(1);
  });

  it.each([
    ['an address the profile does not list', 'ISA08'],
    ['the engine-owned ISA13', 'ISA13'],
    ['the engine-owned GS06', 'GS06'],
    ['the engine-owned ST02', 'ST02'],
  ])(
    'CR-030 decision 2 AC3 a hook that sets %s fails with MAPPING_ERROR naming it',
    async (_, address) => {
      const world = await hookWorld(
        [x12Order()],
        [await overrideBundle('ENV', returns({ ISA06: 'OK', [address]: '000000777' }))],
        { envelopeProfiles: [x12Hooked()] },
      );
      const { documents, files } = await send(world);
      expect(documents).toMatchObject([
        {
          status: 'error',
          error: {
            code: 'MAPPING_ERROR',
            message: expect.stringContaining(address),
            details: {
              hookKind: 'envelopeOverride',
              mappingId: 'ENV',
              versionId: 'ENV-v3',
              address,
            },
          },
        },
      ]);
      expect(files).toEqual([]);
      expect(await counters(world)).toEqual([null, null, null]);
    },
  );

  it('CR-030 decision 2 AC3 ISA13, GS06 and ST02 come from the counters, not from the hook or the tree', async () => {
    const world = await hookWorld(
      [x12Order()],
      [await overrideBundle('ENV', returns({ ISA06: 'EUDIVISION' }))],
      { envelopeProfiles: [x12Hooked()] },
    );
    const { contents, files } = await send(world);
    expect(segment(contents[0], 'ISA')[13]).toBe('000000001');
    expect(segment(contents[0], 'GS')[6]).toBe('1');
    expect(segment(contents[0], 'ST')[2]).toBe('0001');
    expect(segment(contents[0], 'SE')[2]).toBe('0001');
    expect(files[0]?.controlRef).toBe('000000001');
  });

  it('SPEC-Q-387 AC4 an ISA06 of 16 characters fails with MAPPING_ERROR naming ISA06', async () => {
    const world = await hookWorld(
      [x12Order()],
      [await overrideBundle('ENV', returns({ GS02: 'EU01', ISA06: 'A'.repeat(16) }))],
      { envelopeProfiles: [x12Hooked()] },
    );
    const { documents, files } = await send(world);
    expect(documents).toMatchObject([
      {
        status: 'error',
        error: {
          code: 'MAPPING_ERROR',
          message: expect.stringContaining('ISA06'),
          details: { hookKind: 'envelopeOverride', address: 'ISA06', issues: ['senderId'] },
        },
      },
    ]);
    expect(files).toEqual([]);
    expect(await counters(world)).toEqual([null, null, null]);
  });

  it('REQ-ENV-003 CR-030 decision 3 AC5 a failing hook uses no control number', async () => {
    const world = await hookWorld(
      [x12Order()],
      [await overrideBundle('ENV', `throw new Error('no region');`)],
      { envelopeProfiles: [x12Hooked()] },
    );
    for (const level of ['isa', 'gs', 'st']) {
      await world.adapters.tracking.resetCounter(TENANT, `ctl:x12:${level}:${BUYER}`, 41n);
    }
    const { documents, files } = await send(world);
    expect(documents).toMatchObject([
      {
        status: 'error',
        error: {
          code: 'MAPPING_ERROR',
          message: expect.stringContaining('no region'),
          details: {
            hookKind: 'envelopeOverride',
            mappingId: 'ENV',
            versionId: 'ENV-v3',
            line: expect.any(Number),
            column: expect.any(Number),
          },
        },
      },
    ]);
    expect(files).toEqual([]);
    expect(await counters(world)).toEqual([41n, 41n, 41n]);
    expect(await deliverJobs(world)).toEqual([]);
  });

  it('SPEC-Q-390 AC5 ctx.fail in a hook is MAPPING_FAILED with the tenant code', async () => {
    const world = await hookWorld(
      [x12Order()],
      [await overrideBundle('ENV', `return ctx.fail('NO_DIVISION', 'No division for the buyer');`)],
      { envelopeProfiles: [x12Hooked()] },
    );
    const { documents } = await send(world);
    expect(documents).toMatchObject([
      {
        status: 'error',
        error: {
          code: 'MAPPING_FAILED',
          tenantCode: 'NO_DIVISION',
          details: { hookKind: 'envelopeOverride', mappingId: 'ENV' },
        },
      },
    ]);
    expect(await counters(world)).toEqual([null, null, null]);
  });

  it('Q-748 WP-714 AC1 a per-run leg whose profile has an override hook joins its batch; the hook waits for the flush', async () => {
    const world = await hookWorld(
      [x12Order()],
      [await overrideBundle('ENV', returns({ ISA06: 'EUDIVISION' }))],
      {
        envelopeProfiles: [x12Hooked()],
        legs: [outLeg({ mergePolicy: { kind: 'per-run' } })],
      },
    );
    const { id } = await receive(world, ordersFile());
    expect(await processJob(world, id)).toEqual([]);
    const documents = await outboundDocuments(world, id);
    expect(documents).toMatchObject([{ status: 'ok' }]);
    // The document waits in its batch: its child is the batch file, not an enveloped file.
    expect(await documentsOf(world, documents[0]?.id ?? '')).toMatchObject([
      { kind: 'file', stage: 'translated' },
    ]);
    expect(world.hookRuns()).toBe(0);
    expect(world.hookSessions()).toEqual({ opened: 0, closed: 0 });
    expect(await counters(world)).toEqual([null, null, null]);
  });

  it('REQ-SCR-009 REQ-ENG-004 AC8 a re-run after a crash writes the same bytes and numbers', async () => {
    const body = `return { ISA06: 'R' + String(Math.floor(Math.random() * 1e6)), GS02: ctx.now().slice(0, 10) };`;
    const world = await hookWorld([x12Order()], [await overrideBundle('ENV', body)], {
      envelopeProfiles: [x12Hooked()],
    });
    const { id } = await receive(world, ordersFile());
    const { deps } = crashAfter(world, 'tracking.writeChildGroups', 1);
    await processJob(world, id, deps);
    const before = (await readOutbound(world, id)).contents;
    expect(before).toHaveLength(1);
    world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);
    expect(await sweepExpiredLeases(world)).toEqual([id]);
    expect(await processJob(world, id)).toEqual([]);
    const { documents, files, contents } = await readOutbound(world, id);
    expect(documents).toMatchObject([{ status: 'ok' }]);
    expect(contents).toEqual(before);
    expect(segment(contents[0], 'GS')[2]).toBe('2026-12-23');
    expect(files[0]?.controlRef).toBe('000000001');
    expect(await counter(world, `ctl:x12:isa:${BUYER}`)).toBe(1n);
  });

  it('REQ-SCR-012 AC9 the hook gets the document, the partners, envelope.test and ctx.codes.lookup', async () => {
    const body = `return {
      ISA02: ctx.codes.lookup('REGIONS', 'EU-1', 'region') ?? 'none',
      ISA04: doc.messageType.slice(0, 10),
      ISA06: doc.value('ZHD', 'ZHD01') ?? 'none',
      ISA08: ctx.partners.to.code,
      GS02: ctx.partners.from.code,
      GS03: String(ctx.envelope.test) + '-' + ctx.route.code,
    };`;
    const world = await hookWorld([x12Order('PO-9')], [await overrideBundle('ENV', body)], {
      envelopeProfiles: [x12Hooked(['ISA02', 'ISA04', 'ISA06', 'ISA08', 'GS02', 'GS03'])],
      codeLists: [REGIONS],
    });
    const { documents, contents } = await send(world, ordersFile(true));
    expect(documents).toMatchObject([{ status: 'ok', test: true }]);
    const isa = segment(contents[0], 'ISA');
    expect([isa[2], isa[4], isa[6], isa[8], isa[15]]).toEqual([
      'EU        ',
      'DEMO_850  ',
      'PO-9           ',
      'BUYER          ',
      'T',
    ]);
    expect(segment(contents[0], 'GS').slice(2, 4)).toEqual(['SUPPLIER', 'true-R']);
  });

  it('REQ-ENV-005 AC10 a profile without overrideHook never runs a hook', async () => {
    const world = await hookWorld([x12Order()], [await overrideBundle('ENV', returns({}))], {
      envelopeProfiles: [profile('p-x12', { ...X12_SETTINGS, overridableFields: ['ISA06'] })],
    });
    const { documents, contents } = await send(world);
    expect(documents).toMatchObject([{ status: 'ok' }]);
    expect(segment(contents[0], 'ISA')[6]).toBe('SPUR           ');
    expect(world.hookRuns()).toBe(0);
  });
});

const UNG_IDS = ['UNG.S006.0040', 'UNG.S007.0044'];
const GROUPS = { sender: { id: 'GRPSPUR' }, recipient: { id: 'GRPBUYER' } };

/** An EDIFACT profile with the override hook, listing the UNG ids, with or without groups. */
const edifactHooked = (groups?: typeof GROUPS): CompiledEnvelopeProfile =>
  profile('p-edifact', {
    ...EDIFACT_SETTINGS,
    overrideHook: HOOK,
    overridableFields: UNG_IDS,
    ...(groups === undefined ? {} : { groups }),
  });

const setsUngIds = returns({ 'UNG.S006.0040': 'HOOKSENDER', 'UNG.S007.0044': 'HOOKRECIP' });

describe('WP-714 override hooks and UNG groups', () => {
  it('REQ-ENV-002 WP-714 AC3 a hook setting both UNG ids in a profile without groups writes no UNG/UNE and warns', async () => {
    const world = await hookWorld([edifactOrder()], [await overrideBundle('ENV', setsUngIds)], {
      envelopeProfiles: [edifactHooked()],
    });
    const { documents, contents } = await send(world);
    expect(documents).toMatchObject([{ status: 'ok' }]);
    expect(contents[0]).not.toMatch(/'UNG\+/);
    expect(contents[0]).not.toMatch(/'UNE\+/);
    expect(contents[0]).not.toContain('HOOK');
    const ignored = world.lines.filter((l) => l.message === 'envelope.override_ignored');
    expect(ignored).toMatchObject([
      { level: 'warn', field: 'UNG.S006.0040' },
      { level: 'warn', field: 'UNG.S007.0044' },
    ]);
    expect(JSON.stringify(ignored)).not.toContain('HOOK');
  });

  it('REQ-ENV-002 WP-714 AC3 with groups the hook UNG ids are written in UNG', async () => {
    const world = await hookWorld([edifactOrder()], [await overrideBundle('ENV', setsUngIds)], {
      envelopeProfiles: [edifactHooked(GROUPS)],
    });
    const { documents, contents } = await send(world);
    expect(documents).toMatchObject([{ status: 'ok' }]);
    expect(contents[0]).toMatch(/'UNG\+ORDERS\+HOOKSENDER\+HOOKRECIP\+/);
    expect(contents[0]).toMatch(/'UNE\+1\+/);
    expect(world.lines.filter((l) => l.message === 'envelope.override_ignored')).toEqual([]);
  });
});

describe('WP-714 hook sessions of the process job', () => {
  it('REQ-SCR-012 WP-714 AC4 two documents run the hook in one session, closed after the job', async () => {
    const world = await hookWorld(
      [x12Order('PO-1'), x12Order('PO-2')],
      [await overrideBundle('ENV', returns({ ISA06: 'EUDIVISION' }))],
      { envelopeProfiles: [x12Hooked()] },
    );
    const { documents } = await send(world);
    expect(documents.map((d) => d.status)).toEqual(['ok', 'ok']);
    expect(world.hookRuns()).toBe(2);
    expect(world.hookSessions()).toEqual({ opened: 1, closed: 1 });
  });

  it('REQ-SCR-012 WP-714 AC4 a failing hook still closes its one session', async () => {
    const world = await hookWorld(
      [x12Order('PO-1'), x12Order('PO-2')],
      [await overrideBundle('ENV', `throw new Error('no region');`)],
      { envelopeProfiles: [x12Hooked()] },
    );
    const { documents } = await send(world);
    expect(documents.map((d) => d.error?.code)).toEqual(['MAPPING_ERROR', 'MAPPING_ERROR']);
    expect(world.hookSessions()).toEqual({ opened: 1, closed: 1 });
  });

  it('REQ-SCR-012 WP-714 AC4 a job that fails after the hook ran still closes its one session', async () => {
    const world = await hookWorld(
      [x12Order()],
      [await overrideBundle('ENV', returns({ ISA06: 'EUDIVISION' }))],
      { envelopeProfiles: [x12Hooked()] },
    );
    const { tracking } = world.adapters;
    tracking.allocateCounter = async () => {
      throw new Error('store down');
    };
    tracking.allocateCounterRange = async () => {
      throw new Error('store down');
    };
    const { id } = await receive(world, ordersFile());
    await processJob(world, id);
    expect(world.hookRuns()).toBe(1);
    expect(world.hookSessions()).toEqual({ opened: 1, closed: 1 });
  });

  it('REQ-ENV-005 WP-714 AC4 a job whose profile names no hook opens no hook session', async () => {
    const world = await hookWorld([x12Order()], [], {});
    const { documents } = await send(world);
    expect(documents).toMatchObject([{ status: 'ok' }]);
    expect(world.hookSessions()).toEqual({ opened: 0, closed: 0 });
  });
});
