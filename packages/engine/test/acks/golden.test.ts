import { fixturesRoot, runGoldenCases } from '@spur/test-fixtures';
import { expect } from 'vitest';
import { profile, X12_SETTINGS } from '../envelope/support.ts';
import type { World } from '../framework/support.ts';
import { ACK_997, ACK_999_ST03, acknowledge, ackWorld } from './support.ts';

// WP-308d: whole X12 acknowledgement files as golden cases in packages/test-fixtures/x12-acks. The
// case name picks the settings; the output holds every acknowledgement file, one per line.
const worlds: Record<string, () => Promise<World>> = {
  // AC2, AC4: a 997 and a TA1, as written before WP-308d.
  '997-with-ta1': () => ackWorld({ kind: 'x12-997', when: 'always', ta1: true }),
  // AC2: a 999 grammar whose ST record has two elements.
  '999-two-element-st': () => ackWorld({ kind: 'x12-999', when: 'always' }),
  // AC1: a 999 grammar whose ST record declares ST03, and a profile with a convention in GS08.
  '999-st03': () =>
    ackWorld(
      { kind: 'x12-999', when: 'always' },
      { envelopeProfiles: [profile('p-x12', { ...X12_SETTINGS, gsVersion: '005010X231A1' })] },
      [ACK_997, ACK_999_ST03],
    ),
};

runGoldenCases(
  'x12-acks',
  async (input, { name }) => {
    const make = worlds[name];
    expect(make, `no settings for golden case ${name}`).toBeDefined();
    const world = await (make as () => Promise<World>)();
    const { contents } = await acknowledge(world, input.toString('latin1'));
    return { output: `${contents.join('\n')}\n` };
  },
  { root: fixturesRoot() },
);
