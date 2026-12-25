// WP-321: envelope override hooks on generated acknowledgements (SPEC-Q-388 point 2, REQ-ACK-001).
import { describe, expect, it } from 'vitest';
import { overrideBundle, profile, withHookRuntime, X12_SETTINGS } from '../envelope/support.ts';
import { TENANT } from '../framework/support.ts';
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
});
