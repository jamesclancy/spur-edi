import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createAdapters, type LocalAdapterSet } from '@spur/adapters-local';
import type { CompiledChannel, CompiledConfig } from '@spur/ports';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiChannelRegistry } from '../src/channel-registry.ts';
import { AWS_INBOUND_BODY_CAP, createInboundLambda } from '../src/inbound-lambda.ts';
import type { HttpApiEventV2 } from '../src/lambda-adapter.ts';
import { startLocalServer } from '../src/node-adapter.ts';
import { createInboundHandler } from '../src/wiring.ts';
import { captureLogger, offlineChannelClients } from './fakes.ts';

// WP-602b: the `inbound-http` Lambda entry (Q-693, REQ-ARC-005) over memory adapters that stand
// in for the `aws` set, so nothing reaches AWS.

const id = (n: number) => `01940000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const TENANT = id(0x60a);
const IN = id(0x6c1);
const OUT = id(0x6c2);
const API_KEY = 'api-key-for-the-wp-602b-test';
/** The CloudFront origin header's value in these tests (Q-694); a stand-in, not a secret. */
const ORIGIN = 'origin-header-stand-in-0123456789';

/** The `aws` variables the entry reads; placeholders, not secrets. */
const AWS_ENV: Record<string, string> = {
  SPUR_RUNTIME: 'aws',
  SPUR_AWS_REGION: 'us-east-1',
  SPUR_S3_BUCKET: 'spur-test-payloads',
  SPUR_SQS_INGEST_URL: 'https://sqs.us-east-1.amazonaws.com/111111111111/spur-test-ingest',
  SPUR_SQS_PROCESS_URL: 'https://sqs.us-east-1.amazonaws.com/111111111111/spur-test-process',
  SPUR_SQS_FLUSH_URL: 'https://sqs.us-east-1.amazonaws.com/111111111111/spur-test-flush',
  SPUR_SQS_DELIVER_URL: 'https://sqs.us-east-1.amazonaws.com/111111111111/spur-test-deliver',
  SPUR_SQS_INGEST_ARN: 'arn:aws:sqs:us-east-1:111111111111:spur-test-ingest',
  SPUR_DYNAMODB_TABLE: 'spur-test-tracking',
  SPUR_OPENSEARCH_URL: 'https://search.spur.invalid',
  SPUR_SECRETS_PREFIX: 'spur/test/channels/',
  SPUR_SECRETS_KMS_KEY_ID: 'arn:aws:kms:us-east-1:111111111111:key/stand-in',
  SPUR_SCHEDULE_GROUP: 'spur-test-polls',
  SPUR_SCHEDULER_ROLE_ARN: 'arn:aws:iam::111111111111:role/spur-test-poll-scheduler',
  SPUR_SES_SENDER: 'noreply@test.spur.invalid',
  SPUR_OIDC_ISSUER: 'https://auth.test.spur.invalid',
  SPUR_OIDC_AUDIENCE: 'spur-test',
};

const channel = (
  cid: string,
  direction: 'in' | 'out',
  type: string,
  settings: Record<string, unknown>,
): CompiledChannel => ({
  id: cid,
  code: direction.toUpperCase(),
  name: direction,
  direction,
  type,
  settings: settings as CompiledChannel['settings'],
  ...(direction === 'in' ? { secretRef: `channel/${cid}` } : {}),
  timezone: 'UTC',
  archive: false,
});

/** One passthrough route from an `http-in` channel. */
const config = (inSettings: Record<string, unknown>): CompiledConfig => ({
  tenantId: TENANT,
  version: 1,
  checksum: '',
  builtAt: '2026-12-26T00:00:00.000Z',
  alertRules: [],
  webhooks: [],
  routes: [
    {
      id: id(0x6d1),
      code: 'FILES',
      name: 'Files',
      mode: 'passthrough',
      settings: {},
      inbound: [{ id: 'in', channelId: IN, unknownPartnerPolicy: 'accept', seq: 1 }],
      outbound: [{ id: 'out', channelId: OUT, mergePolicy: { kind: 'none' }, seq: 1 }],
    },
  ],
  translationRules: [],
  grammars: [],
  mappingBundles: [],
  codeLists: [],
  envelopeProfiles: [],
  partners: [],
  partnerGroups: [],
  channels: [
    channel(IN, 'in', 'http-in', { auth: 'apiKey', ...inSettings }),
    channel(OUT, 'out', 'sftp', { host: 'partner.example', username: 'u', path: '/in' }),
  ],
});

/** Memory adapters with the tenant's snapshot and the channel's API key. */
async function adapters(inSettings: Record<string, unknown> = {}): Promise<LocalAdapterSet> {
  const set = createAdapters('memory', {}, { logger: captureLogger() });
  await set.configSnapshots.publish(TENANT, config(inSettings));
  await set.secrets.put(`channel/${IN}`, { apiKey: API_KEY });
  return set;
}

const PATH = `/inbound/${TENANT}/${IN}`;

/** An API Gateway HTTP API v2 event for a POST; the body is base64, as for binary types. */
function post(body: Buffer, headers: Record<string, string> = {}): HttpApiEventV2 {
  return {
    rawPath: PATH,
    rawQueryString: 'filename=orders.edi',
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(body.byteLength),
      'x-spur-api-key': API_KEY,
      'x-spur-origin-secret': ORIGIN,
      ...headers,
    },
    body: body.toString('base64'),
    isBase64Encoded: true,
    requestContext: { domainName: 'api.test.spur.invalid', http: { method: 'POST' } },
  };
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
  );
});

describe('WP-602b Q-693 NFR-06 AC6 the inbound-http body cap', () => {
  it('Q-693 the AWS cap is 4 MiB', () => {
    expect(AWS_INBOUND_BODY_CAP).toBe(4 * 1024 * 1024);
  });

  it('Q-693 REQ-CH-008 AC6 a Content-Length over the cap is 413 FILE_TOO_LARGE and the receive sink is not called', async () => {
    const set = await adapters();
    const put = vi.spyOn(set.blobs, 'put');
    const send = vi.spyOn(set.queue, 'send');
    const current = vi.spyOn(set.configSnapshots, 'current');
    const handler = createInboundLambda(AWS_ENV, {
      adapters: set,
      logger: captureLogger(),
      originSecret: async () => ORIGIN,
    });
    // The declared length is checked before the body is read; the body itself is small.
    const event = post(Buffer.from('UNA'), { 'content-length': String(AWS_INBOUND_BODY_CAP + 1) });
    const result = await handler(event);
    expect(result.statusCode).toBe(413);
    expect(JSON.parse(result.body)).toMatchObject({ error: { code: 'FILE_TOO_LARGE' } });
    expect(put).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(current).not.toHaveBeenCalled();
  });

  it('Q-693 AC6 a body over the cap without a Content-Length is 413 and not received', async () => {
    const set = await adapters();
    const put = vi.spyOn(set.blobs, 'put');
    const handler = createInboundLambda(AWS_ENV, {
      adapters: set,
      logger: captureLogger(),
      originSecret: async () => ORIGIN,
    });
    const event = post(Buffer.alloc(AWS_INBOUND_BODY_CAP + 1, 0x41));
    delete event.headers?.['content-length'];
    const result = await handler(event);
    expect(result.statusCode).toBe(413);
    expect(JSON.parse(result.body)).toMatchObject({ error: { code: 'FILE_TOO_LARGE' } });
    expect(put).not.toHaveBeenCalled();
  });

  it('Q-693 NFR-06 AC6 a body exactly at the cap is received with 202', async () => {
    const set = await adapters();
    const send = vi.spyOn(set.queue, 'send');
    const handler = createInboundLambda(AWS_ENV, {
      adapters: set,
      logger: captureLogger(),
      originSecret: async () => ORIGIN,
    });
    const result = await handler(post(Buffer.alloc(AWS_INBOUND_BODY_CAP, 0x41)));
    expect(result.statusCode).toBe(202);
    const { artifactId } = JSON.parse(result.body) as { artifactId: string };
    expect(await set.tracking.getArtifact(TENANT, artifactId)).toMatchObject({
      kind: 'file',
      direction: 'in',
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('Q-693 AC6 a channel maxBodyBytes below the cap stays the limit (the smaller one applies)', async () => {
    const set = await adapters({ maxBodyBytes: 1024 });
    const put = vi.spyOn(set.blobs, 'put');
    const handler = createInboundLambda(AWS_ENV, {
      adapters: set,
      logger: captureLogger(),
      originSecret: async () => ORIGIN,
    });
    const result = await handler(post(Buffer.alloc(1025, 0x41)));
    expect(result.statusCode).toBe(413);
    expect(JSON.parse(result.body)).toMatchObject({ error: { code: 'FILE_TOO_LARGE' } });
    expect(put).not.toHaveBeenCalled();
  });
});

describe('WP-715 NFR-06 SPUR_MAX_FILE_BYTES on the inbound-http entry', () => {
  const capped = async (cap: number) => {
    const set = await adapters();
    const put = vi.spyOn(set.blobs, 'put');
    const send = vi.spyOn(set.queue, 'send');
    const handler = createInboundLambda(
      { ...AWS_ENV, SPUR_MAX_FILE_BYTES: String(cap) },
      { adapters: set, logger: captureLogger(), originSecret: async () => ORIGIN },
    );
    return { handler, put, send };
  };

  it('NFR-06 AC5 a body just under the file cap is 202; one just over is 413 FILE_TOO_LARGE, not received', async () => {
    const { handler, put, send } = await capped(1000);
    expect((await handler(post(Buffer.alloc(999, 0x41)))).statusCode).toBe(202);
    expect(send).toHaveBeenCalledTimes(1);
    put.mockClear();
    const over = await handler(post(Buffer.alloc(1001, 0x41)));
    expect(over.statusCode).toBe(413);
    expect(JSON.parse(over.body)).toMatchObject({ error: { code: 'FILE_TOO_LARGE' } });
    expect(put).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('NFR-06 AC5 a body over the file cap without a Content-Length is 413 and not received', async () => {
    const { handler, put } = await capped(1000);
    const event = post(Buffer.alloc(1001, 0x41));
    delete event.headers?.['content-length'];
    const result = await handler(event);
    expect(result.statusCode).toBe(413);
    expect(JSON.parse(result.body)).toMatchObject({ error: { code: 'FILE_TOO_LARGE' } });
    expect(put).not.toHaveBeenCalled();
  });

  it('Q-693 NFR-06 AC5 a file cap above 4 MiB leaves the 4 MiB entry cap first', async () => {
    const { handler, put } = await capped(AWS_INBOUND_BODY_CAP * 2);
    const result = await handler(post(Buffer.alloc(AWS_INBOUND_BODY_CAP + 1, 0x41)));
    expect(result.statusCode).toBe(413);
    expect(put).not.toHaveBeenCalled();
  });

  it('NFR-06 AC5 a bad SPUR_MAX_FILE_BYTES fails the entry with CONFIG_INVALID', async () => {
    const set = await adapters();
    expect(() =>
      createInboundLambda(
        { ...AWS_ENV, SPUR_MAX_FILE_BYTES: '50MB' },
        { adapters: set, logger: captureLogger(), originSecret: async () => ORIGIN },
      ),
    ).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
  });
});

describe('WP-602b REQ-ARC-005 REQ-CH-008 AC7 the inbound-http entry and the local mount', () => {
  it('REQ-ARC-005 REQ-CH-008 AC7 the same request gets the same 202 with the artifact id from both', async () => {
    const body = Buffer.from("UNB+UNOC:3+A:ZZ+B:ZZ+261226:1200+1'UNZ+0+1'");
    const key = 'wp-602b-idempotency-key';

    // The local mount: the API server's http-in handler over its adapters (WP-405c).
    const local = await adapters();
    const inbound = createInboundHandler({
      adapters: local,
      channels: apiChannelRegistry({
        ...offlineChannelClients,
        clock: local.clock,
        localdir: false,
        destinations: { enforce: false, allowedNetworks: [] },
      }),
      log: captureLogger(),
      metrics: () => {},
    });
    const server = await startLocalServer({
      graphql: (_req, res) => res.end(),
      inbound,
      port: 0,
      host: '127.0.0.1',
    });
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const viaLocal = await fetch(`${base}${PATH}?filename=orders.edi`, {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'x-spur-api-key': API_KEY,
        'idempotency-key': key,
      },
      body,
    });

    // The Lambda entry, over its own adapters.
    const lambda = await adapters();
    const handler = createInboundLambda(AWS_ENV, {
      adapters: lambda,
      logger: captureLogger(),
      originSecret: async () => ORIGIN,
    });
    const viaLambda = await handler(post(body, { 'idempotency-key': key }));

    expect(viaLocal.status).toBe(202);
    expect(viaLambda.statusCode).toBe(202);
    const localBody = (await viaLocal.json()) as { artifactId: string };
    expect(JSON.parse(viaLambda.body)).toEqual(localBody);
    expect(await lambda.tracking.getArtifact(TENANT, localBody.artifactId)).not.toBeNull();
    expect(await local.tracking.getArtifact(TENANT, localBody.artifactId)).not.toBeNull();
  });

  it('REQ-API-010 the entry answers a path other than POST /inbound/{tenant}/{channel} with 404', async () => {
    const set = await adapters();
    const handler = createInboundLambda(AWS_ENV, {
      adapters: set,
      logger: captureLogger(),
      originSecret: async () => ORIGIN,
    });
    const result = await handler({ ...post(Buffer.from('x')), rawPath: '/graphql' });
    expect(result.statusCode).toBe(404);
  });

  it('Q-692 section 4 the entry refuses an AWS endpoint override at start', () => {
    expect(() =>
      createInboundLambda({ ...AWS_ENV, AWS_ENDPOINT_URL_SQS: 'http://127.0.0.1:9324' }),
    ).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
  });
});
