import { readdir, readFile } from 'node:fs/promises';
import { registerLocaldirChannel } from '@spur/channels';
import type { CompiledChannel, CompiledConfig } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { createEngineHandlers } from '../../src/index.ts';
import { channel, tempFolder } from '../deliver/support.ts';
import {
  EDIFACT_SETTINGS,
  OUT_CHANNEL,
  outboundWorld,
  outLeg,
  processJob,
  profile,
} from '../envelope/support.ts';
import { TENANT, type World } from '../framework/support.ts';
import { publish } from '../translate/support.ts';
import {
  artifact,
  CHANNEL,
  documentsOf,
  interchange,
  leg,
  ordersMessage,
  receive,
  SUPPLIER,
} from './support.ts';

interface Options {
  mode?: 'passthrough' | 'translate';
  inbound?: Parameters<typeof leg>[0];
  channel?: Partial<CompiledChannel>;
}

/** A route without translation rules, from the inbound channel to a local folder. */
async function routeWorld({ mode = 'passthrough', inbound, channel: over }: Options = {}) {
  const folder = await tempFolder();
  const world = await outboundWorld(undefined, {
    envelopeProfiles: [profile('p', EDIFACT_SETTINGS)],
    channels: [channel({ id: OUT_CHANNEL, settings: { folder }, ...over })],
  });
  const { routes }: CompiledConfig = await world.adapters.configSnapshots.current(TENANT);
  const legs = { inbound: [leg({ channelId: CHANNEL, ...inbound })], outbound: [outLeg()] };
  await publish(world, {
    routes: routes.map((r) => ({ ...r, mode, ...legs })),
    ...(mode === 'passthrough' ? { translationRules: [], mappingBundles: [] } : {}),
  });
  registerLocaldirChannel(world.deps.channels);
  return { world, folder };
}

async function run(world: World, input: string, filename?: string): Promise<string> {
  const { id } = await receive(world, input, filename);
  expect(await processJob(world, id)).toEqual([]);
  while ((await world.adapters.queue.pump(createEngineHandlers(world.deps))) > 0);
  return id;
}

describe('passthrough routes', () => {
  it('section 8 AC4 an EDIFACT file goes through parse and envelope without a translation rule', async () => {
    const { world, folder } = await routeWorld();
    const id = await run(world, interchange([ordersMessage('1')]), 'orders.edi');
    const [document] = await documentsOf(world, id);
    expect(document).toMatchObject({
      status: 'ok',
      stage: 'parsed',
      editype: 'edifact',
      messageType: 'ORDERS_D96A',
    });
    expect(document?.error).toBeUndefined();
    const files = await documentsOf(world, document?.id ?? '');
    expect(files).toMatchObject([
      {
        kind: 'file',
        direction: 'out',
        stage: 'sent',
        editype: 'edifact',
        messageType: 'ORDERS_D96A',
        toPartnerId: SUPPLIER,
      },
    ]);
    const sent = await readFile(`${folder}/orders.edi`, 'utf8');
    // The profile's envelope around the document's own content.
    expect(sent).toContain('UNB+UNOC:3+SPUR:ZZ+DEMOBUYER:ZZ');
    expect(sent).toContain('BGM+220+PO-1+9');
  });
});

describe('names without a template', () => {
  const csv = { editype: 'csv', messageType: 'acme_order_v1' } as const;

  it('REQ-CH-001 Q-267 AC5 one passthrough file keeps its original name', async () => {
    const { world, folder } = await routeWorld({ inbound: csv });
    const id = await run(world, await csvSample(), 'orders_1223.csv');
    expect((await documentsOf(world, id)).map((d) => d.error)).toEqual([undefined]);
    expect(await readdir(folder)).toEqual(['orders_1223.csv']);
  });

  it('REQ-CH-001 Q-267 AC5 a passthrough file that becomes two is named by artifact id', async () => {
    const { world, folder } = await routeWorld();
    const id = await run(world, interchange([ordersMessage('1'), ordersMessage('2')]), 'two.edi');
    const files = [];
    for (const d of await documentsOf(world, id)) files.push(...(await documentsOf(world, d.id)));
    expect(files).toHaveLength(2);
    expect((await readdir(folder)).sort()).toEqual(files.map((f) => f.id).sort());
  });

  it('REQ-CH-001 Q-267 AC5 a file of two documents keeps no name when one of them fails', async () => {
    const { world, folder } = await routeWorld();
    const bad = ordersMessage('2').replace('UNS+S', 'XXX+S');
    // The failed one can be retried, and would then replace the first.
    await run(world, interchange([ordersMessage('1'), bad]), 'two.edi');
    const names = await readdir(folder);
    expect(names).toHaveLength(1);
    expect(names).not.toContain('two.edi');
  });

  it('REQ-CH-001 Q-267 AC5 a translated file is named by artifact id', async () => {
    const { world, folder } = await routeWorld({ mode: 'translate' });
    const id = await run(world, interchange([ordersMessage('1')]), 'orders.edi');
    const [parsed] = await documentsOf(world, id);
    const [output] = await documentsOf(world, parsed?.id ?? '');
    const [file] = await documentsOf(world, output?.id ?? '');
    expect(await readdir(folder)).toEqual([file?.id]);
  });

  it('REQ-CH-001 Q-267 AC5 a template wins over the original name', async () => {
    const { world, folder } = await routeWorld({
      inbound: csv,
      channel: { filenameTemplate: 'po_{date:YYYYMMDD}.csv' },
    });
    await run(world, await csvSample(), 'orders_1223.csv');
    expect(await readdir(folder)).toEqual(['po_20261223.csv']);
  });

  it('REQ-ENG-006 REQ-CH-001 AC6 two files of one name and size are both sent', async () => {
    const { world, folder } = await routeWorld({ inbound: csv });
    const first = await csvSample();
    await run(world, first, 'orders.csv');
    const before = await readFile(`${folder}/orders.csv`, 'utf8');
    const digit = first.search(/\d(?=\D*$)/);
    const second = `${first.slice(0, digit)}${first[digit] === '1' ? '2' : '1'}${first.slice(digit + 1)}`;
    const id = await run(world, second, 'orders.csv');
    expect((await artifact(world, id)).status).toBe('ok');
    const after = await readFile(`${folder}/orders.csv`, 'utf8');
    expect(after).toHaveLength(before.length);
    expect(after).not.toBe(before);
  });
});

const csvSample = (): Promise<string> =>
  readFile(
    new URL('../../../test-fixtures/csv/order-canonical/input.csv', import.meta.url),
    'utf8',
  );
