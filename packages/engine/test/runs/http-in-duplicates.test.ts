// WP-405b: an `http-in` channel honours `duplicatePolicy` and `duplicateWindowDays` (Q-269 point 4),
// through the http-in handler and the engine's receive sink on the memory adapters.
import type { Artifact } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { TENANT } from '../framework/support.ts';
import { artifact, CHANNEL } from '../parse/support.ts';
import { SMALL } from '../receive/support.ts';
import { publish } from '../translate/support.ts';
import { type FlowWorld, flowWorld, work } from './support.ts';

const API_KEY = 'test-key';
const DAY = 86_400;

/** A flow world whose inbound channel is `http-in` with these extra settings. */
async function httpInWorld(settings: Record<string, unknown>): Promise<FlowWorld> {
  const world = await flowWorld();
  const { channels } = await world.adapters.configSnapshots.current(TENANT);
  await publish(world, {
    channels: channels.map((c) =>
      c.id === CHANNEL
        ? {
            ...c,
            type: 'http-in',
            settings: { auth: 'apiKey', ...settings },
            secretRef: 'channel/http',
          }
        : c,
    ),
  });
  await world.adapters.secrets.put('channel/http', { apiKey: API_KEY });
  return world;
}

/** Posts the same file under a new Idempotency-Key; expects 202 and returns the file artifact. */
async function post(world: FlowWorld, key: string): Promise<Artifact> {
  const response = await world.runs.httpInHandler()(
    new Request(`http://localhost/inbound/${TENANT}/${CHANNEL}?filename=orders.edi`, {
      method: 'POST',
      headers: {
        'x-spur-api-key': API_KEY,
        'content-type': 'application/edifact',
        'idempotency-key': key,
      },
      body: SMALL,
    }),
  );
  expect(response.status).toBe(202);
  const { artifactId } = (await response.json()) as { artifactId: string };
  return artifact(world, artifactId);
}

/** A first file, processed, then the same name and bytes under a new key. */
async function twice(world: FlowWorld): Promise<{ first: Artifact; second: Artifact }> {
  const first = await post(world, 'order-1');
  await work(world);
  const second = await post(world, 'order-2');
  await work(world);
  return { first, second: await artifact(world, second.id) };
}

describe('http-in duplicates', () => {
  it('REQ-CH-003 REQ-CH-008 Q-269 AC3 skip: the repeated file ends discarded', async () => {
    const { first, second } = await twice(await httpInWorld({ duplicatePolicy: 'skip' }));
    expect(second.id).not.toBe(first.id);
    expect(second).toMatchObject({ status: 'discarded', stage: 'received' });
  });

  it('REQ-CH-003 REQ-CH-008 Q-269 AC3 error: the repeated file ends error DUPLICATE_FILE', async () => {
    const { first, second } = await twice(await httpInWorld({ duplicatePolicy: 'error' }));
    expect(second).toMatchObject({
      status: 'error',
      error: { code: 'DUPLICATE_FILE', details: { firstArtifactId: first.id } },
    });
  });

  it('REQ-CH-003 REQ-CH-008 Q-269 AC3 allow: the repeated file is processed', async () => {
    const world = await httpInWorld({ duplicatePolicy: 'allow' });
    const { first, second } = await twice(world);
    expect(second.id).not.toBe(first.id);
    expect((await artifact(world, first.id)).status).toBe('ok');
    expect(second.status).toBe('ok');
  });

  it('REQ-CH-003 Q-269 AC4 with duplicateWindowDays 1 the same file two days later is no duplicate', async () => {
    const world = await httpInWorld({ duplicateWindowDays: 1 });
    const first = await post(world, 'order-1');
    await work(world);
    world.adapters.clock.advanceSeconds(2 * DAY);
    const second = await post(world, 'order-2');
    await work(world);
    expect((await artifact(world, first.id)).status).toBe('ok');
    expect((await artifact(world, second.id)).status).toBe('ok');
  });
});
