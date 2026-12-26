// WP-321: envelope override hooks on generated acknowledgements (SPEC-Q-388 point 2, REQ-ACK-001).
import { describe, expect, it } from 'vitest';
import {
  EDIFACT_SETTINGS,
  overrideBundle,
  profile,
  withHookRuntime,
  X12_SETTINGS,
} from '../envelope/support.ts';
import { TENANT } from '../framework/support.ts';
import { interchange, ordersMessage } from '../parse/support.ts';
import { publish } from '../translate/support.ts';
import { acknowledge, ackWorld, demoSet, x12File } from './support.ts';

const isa06 = (text: string | undefined) => text?.split('~')[0]?.split('*')[6];
const gs02 = (text: string | undefined) =>
  text
    ?.split('~')
    .find((s) => s.startsWith('GS*'))
    ?.split('*')[2];

describe('WP-321 override hooks on acknowledgements', () => {
  it('SPEC-Q-388 REQ-ACK-001 AC7 a generated 997 gets the overrides; a TA1 does not run the hook', async () => {
    const body = `return { ISA06: 'ACKDIVISION', GS02: doc.messageType === 'DEMO_997' ? 'ACK01' : 'OTHER' };`;
    const base = await ackWorld({ kind: 'x12-997', when: 'always', ta1: true });
    const { mappingBundles } = await base.adapters.configSnapshots.current(TENANT);
    await publish(base, {
      mappingBundles: [...mappingBundles, await overrideBundle('ENV', body)],
      envelopeProfiles: [
        profile('p-x12', {
          ...X12_SETTINGS,
          overrideHook: { mapping: 'ENV' },
          overridableFields: ['ISA06', 'GS02'],
        }),
      ],
    });
    const world = withHookRuntime(base);
    const acks = await acknowledge(world, x12File([[demoSet('0001')], [demoSet('0002')]]));
    expect(acks.documents.map((d) => [d.messageType, d.status])).toEqual([
      ['TA1', 'ok'],
      ['997', 'ok'],
      ['997', 'ok'],
    ]);
    const [ta1, ...fas] = acks.contents;
    expect(isa06(ta1)).toBe('SPUR           ');
    for (const fa of fas) {
      expect(isa06(fa)).toBe('ACKDIVISION    ');
      expect(gs02(fa)).toBe('ACK01');
    }
    expect(world.hookRuns()).toBe(2);
  });

  it('SPEC-Q-388 REQ-ACK-001 WP-714 AC5 a generated 999 gets the overrides', async () => {
    const body = `return { ISA06: 'ACKDIVISION', GS02: doc.messageType.startsWith('DEMO_') ? 'ACK01' : 'OTHER' };`;
    const base = await ackWorld({ kind: 'x12-999', when: 'always' });
    const { mappingBundles } = await base.adapters.configSnapshots.current(TENANT);
    await publish(base, {
      mappingBundles: [...mappingBundles, await overrideBundle('ENV', body)],
      envelopeProfiles: [
        profile('p-x12', {
          ...X12_SETTINGS,
          overrideHook: { mapping: 'ENV' },
          overridableFields: ['ISA06', 'GS02'],
        }),
      ],
    });
    const world = withHookRuntime(base);
    const acks = await acknowledge(world, x12File([[demoSet('0001')], [demoSet('0002')]]));
    expect(acks.documents.map((d) => [d.messageType, d.status])).toEqual([
      ['999', 'ok'],
      ['999', 'ok'],
    ]);
    for (const content of acks.contents) {
      expect(isa06(content)).toBe('ACKDIVISION    ');
      expect(gs02(content)).toBe('ACK01');
    }
    expect(world.hookRuns()).toBe(2);
    expect(world.hookSessions()).toEqual({ opened: 1, closed: 1 });
  });

  it('SPEC-Q-388 REQ-ACK-001 WP-714 AC5 a generated CONTRL gets the overrides', async () => {
    const body = `return { 'UNB.S002.0004': doc.messageType.startsWith('CONTRL') ? 'ACKDIVISION' : 'OTHER' };`;
    const base = await ackWorld({ kind: 'edifact-contrl', level: 'message', when: 'always' });
    const { mappingBundles } = await base.adapters.configSnapshots.current(TENANT);
    await publish(base, {
      mappingBundles: [...mappingBundles, await overrideBundle('ENV', body)],
      envelopeProfiles: [
        profile('p-edifact', {
          ...EDIFACT_SETTINGS,
          overrideHook: { mapping: 'ENV' },
          overridableFields: ['UNB.S002.0004'],
        }),
      ],
    });
    const world = withHookRuntime(base);
    const acks = await acknowledge(world, interchange([ordersMessage('1')]));
    expect(acks.documents.map((d) => [d.messageType, d.status])).toEqual([['CONTRL', 'ok']]);
    expect(acks.contents[0]).toMatch(
      /^UNB\+UNOC:3\+ACKDIVISION:ZZ\+DEMOBUYER:ZZ\+[^']+'UNH\+1\+CONTRL/,
    );
    expect(world.hookRuns()).toBe(1);
  });
});
