import { isSpurError, type SpurError } from '@spur/domain';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createWebhookClient,
  type DestinationPolicy,
  type DestinationResolver,
  destinationRefusalOf,
  resolveChecked,
} from '../src/destination/index.ts';
import { HttpTwin } from './http-twin.ts';

const ON: DestinationPolicy = { enforce: true, allowedNetworks: [] };
const OFF: DestinationPolicy = { enforce: false, allowedNetworks: [] };

async function failure(promise: Promise<unknown>): Promise<SpurError> {
  try {
    await promise;
  } catch (error) {
    if (isSpurError(error)) return error;
    throw error;
  }
  throw new Error('expected a failure');
}

describe('WP-713 the alert webhook client (CR-042, REQ-SEC-012)', () => {
  let twin: HttpTwin;
  beforeEach(async () => {
    twin = await new HttpTwin().start();
  });
  afterEach(async () => {
    await twin.close();
  });

  it('WP-713 AC5 posts the JSON body and resolves on a 2xx answer (policy off)', async () => {
    const client = createWebhookClient(OFF);
    await client.postJson(`${twin.url}/partner`, { text: 'hello', spur: { rule: 'r' } }, 5_000);
    await client.close();
    expect(twin.seen).toHaveLength(1);
    expect(twin.seen[0]?.headers['content-type']).toBe('application/json');
    expect(JSON.parse(twin.seen[0]?.body.toString() ?? '')).toEqual({
      text: 'hello',
      spur: { rule: 'r' },
    });
  });

  it('WP-713 AC6 a 500 or a 3xx is CHANNEL_REJECTED and a redirect is not followed', async () => {
    const client = createWebhookClient(OFF);
    twin.replies = [
      { status: 500, body: 'secret text from the remote' },
      { status: 302, headers: { location: `${twin.url}/elsewhere` } },
    ];
    const rejected = await failure(client.postJson(`${twin.url}/partner`, {}, 5_000));
    expect(rejected).toMatchObject({ code: 'CHANNEL_REJECTED', details: { status: 500 } });
    expect(JSON.stringify(rejected)).not.toContain('secret text');
    const moved = await failure(client.postJson(`${twin.url}/partner`, {}, 5_000));
    expect(moved).toMatchObject({ code: 'CHANNEL_REJECTED', details: { status: 302 } });
    expect(twin.seen.map((s) => s.path)).toEqual(['/partner', '/partner']);
    await client.close();
  });

  it('WP-713 AC6 a remote that does not answer in time is CHANNEL_UNREACHABLE', async () => {
    const client = createWebhookClient(OFF);
    twin.replies = [{ status: 200, delayMs: 1_000 }];
    const error = await failure(client.postJson(`${twin.url}/partner`, {}, 100));
    expect(error.code).toBe('CHANNEL_UNREACHABLE');
    await client.close();
  });

  it('WP-713 AC6 an aborted signal ends the request early as CHANNEL_UNREACHABLE', async () => {
    const client = createWebhookClient(OFF);
    twin.replies = [{ status: 200, delayMs: 2_000 }];
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const started = performance.now();
    const error = await failure(
      client.postJson(`${twin.url}/partner`, {}, 5_000, controller.signal),
    );
    expect(error.code).toBe('CHANNEL_UNREACHABLE');
    expect(performance.now() - started).toBeLessThan(1_000);
    await client.close();
  });

  it('WP-713 AC5 REQ-SEC-012 under an enforced policy http:// is refused before any connection', async () => {
    const client = createWebhookClient(ON);
    const error = await failure(client.postJson(`${twin.url}/partner`, {}, 5_000));
    expect(error.code).toBe('CONFIG_INVALID');
    expect(error.message).not.toContain(twin.url);
    expect(twin.seen).toHaveLength(0);
    await client.close();
  });

  it('WP-713 AC5 REQ-SEC-012 a host that resolves to a private address is refused, not sent', async () => {
    const reasons: string[] = [];
    const resolve: DestinationResolver = async () => [{ address: '10.0.0.5', family: 4 }];
    const client = createWebhookClient(ON, { resolve, onRefused: (r) => reasons.push(r) });
    const error = await failure(client.postJson('https://hooks.partner.test/x', {}, 5_000));
    expect(error.code).toBe('CHANNEL_UNREACHABLE');
    expect(destinationRefusalOf(error)).toBeDefined();
    expect(reasons).toEqual(['private-use']);
    await client.close();
  });

  it('WP-713 AC13 REQ-SEC-012 DNS rebinding: public at check time, private at connect time, is refused', async () => {
    let lookups = 0;
    const resolve: DestinationResolver = async () => {
      lookups += 1;
      return [{ address: lookups === 1 ? '93.184.216.34' : '127.0.0.1', family: 4 }];
    };
    // An earlier check (as at save time) sees the public address and passes.
    await expect(resolveChecked(ON, 'hooks.partner.test', { resolve })).resolves.toHaveLength(1);
    const client = createWebhookClient(ON, { resolve });
    const error = await failure(client.postJson('https://hooks.partner.test/x', {}, 5_000));
    expect(destinationRefusalOf(error)?.reason).toBe('loopback');
    expect(lookups).toBe(2);
    await client.close();
  });
});
