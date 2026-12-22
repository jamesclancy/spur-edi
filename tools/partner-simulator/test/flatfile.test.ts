import {
  createMemoryTrackingStore,
  MemoryBlobStore,
  MemoryConfigSnapshots,
  TestClock,
} from '@spur/adapters-local';
import { createHttpInHandler, startLocalHttpInServer } from '@spur/channels';
import { createReferenceSink, createStaticSecretStore } from '@spur/channels/testing';
import type { CompiledChannel, CompiledConfig } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import {
  checkConfirmations,
  flatfileDocument,
  postOrder,
  runFlatfile,
} from '../src/personas/flatfile.ts';
import { startSimulatorService } from '../src/service.ts';
import { flatfile, onCleanup, tempDir, testContext } from './helpers.ts';

const TENANT = '0190a8f0-0000-7000-8000-000000000001';
const CHANNEL = '0190a8f0-0000-7000-8000-0000000000f1';
const API_KEY = 'test-only-flatfile-api-key';

const channel: CompiledChannel = {
  id: CHANNEL,
  code: 'flatfile-in',
  name: 'FlatFile Inc http-in',
  direction: 'in',
  type: 'http-in',
  settings: { auth: 'apiKey', allowedContentTypes: ['text/csv'] } as CompiledChannel['settings'],
  secretRef: `channel/${CHANNEL}`,
  timezone: 'UTC',
  archive: false,
};

const config: CompiledConfig = {
  tenantId: TENANT,
  version: 0,
  checksum: 'x',
  builtAt: '2026-12-21T00:00:00.000Z',
  routes: [],
  translationRules: [],
  grammars: [],
  mappingBundles: [],
  codeLists: [],
  envelopeProfiles: [],
  partners: [],
  partnerGroups: [],
  channels: [channel],
};

/** The WP-405 http-in handler served by `local-server.ts` on a random port. */
async function httpIn() {
  const clock = new TestClock('2026-12-21T10:00:00.000Z');
  const tracking = createMemoryTrackingStore({ clock });
  const blobs = new MemoryBlobStore({ clock });
  const snapshots = new MemoryConfigSnapshots();
  await snapshots.publish(TENANT, config);
  const secrets = createStaticSecretStore({ [`channel/${CHANNEL}`]: { apiKey: API_KEY } });
  const sink = createReferenceSink({ blobs, tracking, clock });
  const handler = createHttpInHandler({ config: snapshots, secrets, sink, tracking, blobs, clock });
  const server = await startLocalHttpInServer(handler);
  onCleanup(() => server.close());
  return { url: `${server.url}/inbound/${TENANT}/${CHANNEL}`, tracking };
}

describe('FlatFile Inc (AC4)', () => {
  const p = flatfile();

  it('AC4 posts a CSV order to http-in served by local-server.ts and receives 202 with an artifact id', async () => {
    const { url, tracking } = await httpIn();
    const doc = flatfileDocument(p, 'seed-1', 0);
    const outcome = await postOrder(p, { httpIn: { url, apiKey: API_KEY }, fetch }, doc);
    expect(outcome).toEqual({ artifactId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    // The same order again maps to the same artifact (Idempotency-Key).
    expect(await postOrder(p, { httpIn: { url, apiKey: API_KEY }, fetch }, doc)).toEqual(outcome);
    // http-in stored the order as an artifact under that id.
    if (!('artifactId' in outcome)) throw new Error('not accepted');
    expect(await tracking.getArtifact(TENANT, outcome.artifactId)).not.toBeNull();
  });

  it('AC4 reports a refused, unreachable or unconfigured http-in by symptom', async () => {
    const { url } = await httpIn();
    const doc = flatfileDocument(p, 'seed-1', 0);
    expect(await postOrder(p, { httpIn: { url, apiKey: 'wrong-key' }, fetch }, doc)).toEqual({
      mismatch: 'http-in did not accept the order',
    });
    expect(await postOrder(p, { httpIn: { url: 'http://127.0.0.1:1/x' }, fetch }, doc)).toEqual({
      mismatch: 'http-in unreachable',
    });
    expect(await postOrder(p, { fetch }, doc)).toEqual({ mismatch: 'http-in unreachable' });
    const noId = async () => new Response('{}', { status: 202 });
    expect(await postOrder(p, { httpIn: { url }, fetch: noId }, doc)).toEqual({
      mismatch: 'http-in reply has no artifact id',
    });
  });

  it('AC4 the webhook accepts a matching JSON confirmation and reports an unmatched one', () => {
    const json = (o: unknown) => Buffer.from(JSON.stringify(o));
    expect(checkConfirmations('orderNumber', ['FF1'], [json({ orderNumber: 'FF1' })])).toEqual({
      received: 1,
      mismatches: [],
    });
    expect(
      checkConfirmations(
        'orderNumber',
        ['FF1'],
        [json({ orderNumber: 'FF1' }), json({ orderNumber: 'FF2' })],
      ),
    ).toEqual({ received: 1, mismatches: ['unmatched confirmation'] });
    expect(
      checkConfirmations('orderNumber', ['FF1'], [Buffer.from('not json'), json(['FF1'])]),
    ).toEqual({
      received: 0,
      mismatches: ['confirmation is not JSON', 'unmatched confirmation', 'missing confirmation'],
    });
  });

  it('AC4 a full run: CSV to http-in, then a confirmation from http-out on the webhook receiver', async () => {
    const { url } = await httpIn();
    const root = await tempDir();
    const ctx = testContext(root, { httpIn: { url, apiKey: API_KEY } });
    const persona = flatfile({ timing: { responseTimeoutSeconds: 5, pollIntervalMs: 20 } });
    const service = await startSimulatorService({
      host: '127.0.0.1',
      port: 0,
      personas: [persona],
      webhooks: ctx.webhooks,
      context: () => ctx,
    });
    onCleanup(() => service.close());
    const order = flatfileDocument(persona, ctx.seed, 0).ref;
    // A stand-in for Spur's http-out: posts a confirmation and one for an order never sent.
    const confirm = setTimeout(async () => {
      for (const orderNumber of [order, 'FF00000000']) {
        await fetch(`${service.url}${persona.channel.webhookPath}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ orderNumber, status: 'accepted' }),
        });
      }
    }, 50);
    onCleanup(async () => clearTimeout(confirm));
    const [result] = await runFlatfile(persona, ctx);
    expect(result).toMatchObject({
      sent: 1,
      expected: 1,
      received: 1,
      mismatches: ['unmatched confirmation'],
    });
  });

  it('AC4 a run stops at the first refused order', async () => {
    const ctx = testContext(await tempDir(), {
      httpIn: { url: 'http://simulator.test/x' },
      fetch: async () => new Response('{}', { status: 401 }),
    });
    const [result] = await runFlatfile(p, ctx);
    expect(result?.mismatches).toEqual(['http-in did not accept the order']);
  });
});
