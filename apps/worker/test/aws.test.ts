import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { Readable } from 'node:stream';
import { CHANNEL_TEST_EVENT, parseAwsAdapterEnv } from '@spur/adapters-aws';
import { parseApiEnv } from '@spur/api/config';
import {
  AS2_WITHOUT_TRANSFER_MESSAGE,
  type ChannelCtx,
  checkAddress,
  DESTINATION_REFUSED_MESSAGE,
  type DestinationResolver,
  destinationPolicyFor,
  type OutgoingFile,
  S3_NEEDS_CREDENTIALS,
  type S3ClientFactory,
  toChannelError,
} from '@spur/channels';
import type { CompiledChannel } from '@spur/ports';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type AwsLambdaContainer,
  awsDestinationPolicy,
  awsFileLimits,
  buildLambdaContainer,
} from '../src/aws.ts';
import { buildHousekeeping, buildWorker } from '../src/worker.ts';

// WP-604b deliverable 4 and P6 note 6: the worker Lambda container under `aws` registers every v1
// channel type with the API's destination policy. Building the set constructs SDK clients but
// sends nothing; every partner host below resolves through a fake resolver.

const ACCOUNT = '123456789012';
const QUEUE = `https://sqs.eu-west-1.amazonaws.com/${ACCOUNT}/spur-test`;
/** A complete `aws` environment; the values are placeholders, not secrets. */
const AWS_ENV: Record<string, string> = {
  SPUR_RUNTIME: 'aws',
  SPUR_AWS_REGION: 'eu-west-1',
  SPUR_S3_BUCKET: 'spur-test-payloads',
  SPUR_SQS_INGEST_URL: `${QUEUE}-ingest`,
  SPUR_SQS_PROCESS_URL: `${QUEUE}-process`,
  SPUR_SQS_FLUSH_URL: `${QUEUE}-flush`,
  SPUR_SQS_DELIVER_URL: `${QUEUE}-deliver`,
  SPUR_SQS_INGEST_ARN: `arn:aws:sqs:eu-west-1:${ACCOUNT}:spur-test-ingest`,
  SPUR_DYNAMODB_TABLE: 'spur-test-tracking',
  SPUR_OPENSEARCH_URL: 'https://search-spur-test.eu-west-1.es.amazonaws.com',
  SPUR_SECRETS_PREFIX: 'spur/test/channels/',
  SPUR_SECRETS_KMS_KEY_ID: 'alias/spur-test',
  SPUR_SCHEDULE_GROUP: 'spur-test-polls',
  SPUR_SCHEDULER_ROLE_ARN: `arn:aws:iam::${ACCOUNT}:role/spur-test-scheduler`,
  SPUR_SES_SENDER: 'no-reply@spur.example',
  SPUR_OIDC_ISSUER: 'https://cognito-idp.eu-west-1.amazonaws.com/eu-west-1_test',
  SPUR_OIDC_AUDIENCE: 'spur-api-client',
};

const open: AwsLambdaContainer[] = [];
afterEach(() => {
  for (const container of open.splice(0)) container.close();
});

function container(env: Record<string, string> = AWS_ENV, resolve?: DestinationResolver) {
  const built = buildLambdaContainer(env, {
    log: { info() {}, warn() {}, error() {} },
    ...(resolve === undefined ? {} : { resolve }),
  });
  if ('close' in built) open.push(built as AwsLambdaContainer);
  return built;
}

const channel: CompiledChannel = {
  id: '0190a8f0-0000-7000-8000-000000000604',
  code: 'PARTNER-HTTP',
  name: 'Partner',
  direction: 'out',
  type: 'http-out',
  settings: {} as CompiledChannel['settings'],
  timezone: 'UTC',
  archive: false,
};

const file: OutgoingFile = {
  artifactId: '0190a8f0-0000-7000-8000-0000000000a1',
  filename: 'order.edi',
  size: 1,
  sha256: createHash('sha256').update('x').digest('hex'),
  open: async () => Readable.from([Buffer.from('x')]),
};

/** Sends one file through the container's `http-out` and returns the catalogue error. */
async function deliver(built: ReturnType<typeof container>, url: string) {
  const adapter = built.channels.get('http-out', 'out');
  const settings = built.channels.parseSettings('http-out', 'out', { url });
  const ctx: ChannelCtx = {
    tenantId: '0190a8f0-0000-7000-8000-000000000001',
    channel: { ...channel, settings: settings as CompiledChannel['settings'] },
    runId: '0190a8f0-0000-7000-8000-0000000000f0',
    clock: { now: () => new Date() },
    logger: { info() {}, warn() {}, error() {} },
    signal: AbortSignal.timeout(5_000),
  };
  const outcome = await (adapter as { send: (...a: unknown[]) => Promise<unknown> })
    .send(ctx, file, settings, {})
    .then(
      () => undefined,
      (e: unknown) => e,
    );
  return outcome === undefined ? undefined : toChannelError(outcome);
}

describe('WP-844 AC8 the aws worker without Transfer Family refuses as2', () => {
  const OUT = {
    connectorId: 'c-0123456789abcdef0',
    localProfileId: 'p-0123456789abcdef3',
    partnerProfileId: 'p-0123456789abcdef4',
  };
  const as2Channel: CompiledChannel = {
    ...channel,
    code: 'PARTNER-AS2',
    type: 'as2',
    settings: OUT as CompiledChannel['settings'],
  };

  it('WP-844 AC8 unset SPUR_TRANSFER_ENABLED: an as2 send fails CONFIG_INVALID with the reason', async () => {
    const built = container();
    const adapter = built.channels.get('as2', 'out');
    expect(adapter.unavailable).toBe(AS2_WITHOUT_TRANSFER_MESSAGE);
    expect(built.channels.get('as2', 'in').unavailable).toBe(AS2_WITHOUT_TRANSFER_MESSAGE);
    const settings = built.channels.parseSettings('as2', 'out', OUT);
    const ctx: ChannelCtx = {
      tenantId: '0190a8f0-0000-7000-8000-000000000001',
      channel: as2Channel,
      runId: '0190a8f0-0000-7000-8000-0000000000f0',
      clock: { now: () => new Date() },
      logger: { info() {}, warn() {}, error() {} },
      signal: AbortSignal.timeout(5_000),
    };
    await expect(
      (adapter as { send: (...a: unknown[]) => Promise<unknown> }).send(ctx, file, settings, {}),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID', message: AS2_WITHOUT_TRANSFER_MESSAGE });
  });

  it('WP-844 AC8 unset SPUR_TRANSFER_ENABLED: the channel test answers CONFIG_INVALID with the reason', async () => {
    const built = container() as AwsLambdaContainer;
    const result = await built.channelTest({
      kind: CHANNEL_TEST_EVENT,
      channel: { ...as2Channel, settings: OUT },
    });
    expect(result).toMatchObject({
      ok: false,
      errorCode: 'CONFIG_INVALID',
      message: AS2_WITHOUT_TRANSFER_MESSAGE,
    });
  });

  it('WP-844 AC8 SPUR_TRANSFER_ENABLED=true keeps as2 on Transfer Family', () => {
    const built = container({ ...AWS_ENV, SPUR_TRANSFER_ENABLED: 'true' });
    expect(built.channels.get('as2', 'out').unavailable).toBeUndefined();
    expect(built.channels.get('as2', 'in').unavailable).toBeUndefined();
  });
});

describe('WP-604b AC4 the worker Lambda container under aws', () => {
  it('REQ-SEC-012 P6 note 6 AC4 registers every listed type and not localdir', () => {
    const built = container();
    const types = Object.fromEntries(built.channels.types().map((t) => [t.type, t.directions]));
    for (const type of ['s3', 'sftp', 'ftp', 'ftps', 'as2', 'database']) {
      expect(types[type], type).toEqual(expect.arrayContaining(['in', 'out']));
    }
    for (const type of ['http-out', 'smtp']) expect(types[type], type).toContain('out');
    for (const type of ['imap', 'pop3', 'ses-in']) expect(types[type], type).toContain('in');
    expect(types.localdir).toBeUndefined();
    expect('channelTest' in built && typeof built.channelTest).toBe('function');
  });

  it('Q-691 WP-602c AC4 the aws container serves job-ingest and drops an unknown event', async () => {
    const built = container() as AwsLambdaContainer;
    await expect(built.receiveEvent({ source: 'x' })).resolves.toEqual({
      outcome: 'ignored',
      reason: 'shape',
    });
  });

  it('REQ-SEC-012 P6 note 6 AC4 a delivery to a host that resolves to a private address is CHANNEL_UNREACHABLE', async () => {
    const resolve: DestinationResolver = async () => [{ address: '10.0.0.5', family: 4 }];
    const error = await deliver(container(AWS_ENV, resolve), 'https://partner.example.test/in');
    expect(error?.code).toBe('CHANNEL_UNREACHABLE');
    expect(error?.message).toBe(DESTINATION_REFUSED_MESSAGE);
  });

  it('REQ-SEC-004 REQ-SEC-012 WP-707 AC6 AC7 aws database needs TLS and refuses a private address', async () => {
    const resolve: DestinationResolver = async () => [{ address: '10.0.0.5', family: 4 }];
    const built = container(AWS_ENV, resolve);
    const db = { host: 'db.partner.example.test', database: 'erp', user: 'spur', table: 'orders' };
    expect(() => built.channels.parseSettings('database', 'out', { ...db, tls: false })).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
    const settings = built.channels.parseSettings('database', 'out', db);
    const error = await built.channels
      .get('database', 'out')
      .test(settings, { password: 'pw' })
      .then(
        () => undefined,
        (e: unknown) => toChannelError(e),
      );
    expect(error?.code).toBe('CHANNEL_UNREACHABLE');
    expect(error?.message).toBe(DESTINATION_REFUSED_MESSAGE);
  });

  it('Q-704 AC6 s3 under the aws container needs credentials, builds no client and refuses the payload bucket', async () => {
    // A recording factory: no SDK client exists, so nothing can reach AWS whatever credentials
    // this machine has.
    const configs: unknown[] = [];
    const s3ClientFactory: S3ClientFactory = (config) => {
      configs.push(config);
      return { headBucket: async () => undefined } as unknown as ReturnType<S3ClientFactory>;
    };
    const built = buildLambdaContainer(AWS_ENV, {
      log: { info() {}, warn() {}, error() {} },
      s3ClientFactory,
    }) as AwsLambdaContainer;
    open.push(built);
    expect(() =>
      built.channels.parseSettings('s3', 'out', { bucket: 'spur-test-payloads' }),
    ).toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
    const adapter = built.channels.get('s3', 'out');
    const settings = built.channels.parseSettings('s3', 'out', { bucket: 'partner-drop' });
    const error = await adapter.test(settings, {}).then(
      () => undefined,
      (e: unknown) => toChannelError(e),
    );
    expect(error?.code).toBe('CHANNEL_AUTH');
    expect(error?.message).toBe(S3_NEEDS_CREDENTIALS);
    expect(configs).toEqual([]);
    // With the channel's own keys the factory gets exactly those, never the role.
    const keys = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'channel-key-704' };
    expect((await adapter.test(settings, keys)).ok).toBe(true);
    expect(configs).toEqual([{ region: 'us-east-1', forcePathStyle: false, credentials: keys }]);
  });
});

describe('WP-604b AC5 the API and the worker share SPUR_CHANNEL_ALLOWED_NETWORKS', () => {
  const NETWORKS = '10.20.0.0/16,127.0.0.0/8';

  it('REQ-SEC-012 CR-038 open point 2 AC5 both build the same policy, and a listed address passes both', () => {
    const source = { ...AWS_ENV, SPUR_CHANNEL_ALLOWED_NETWORKS: NETWORKS };
    const api = parseApiEnv({ ...source, SPUR_DATABASE_URL: 'postgres://u:p@db.example/spur' });
    const apiPolicy = destinationPolicyFor(api.SPUR_RUNTIME, api.SPUR_CHANNEL_ALLOWED_NETWORKS);
    const workerPolicy = awsDestinationPolicy(source);
    expect(workerPolicy).toEqual(apiPolicy);
    expect(workerPolicy).toEqual({
      enforce: true,
      allowedNetworks: ['10.20.0.0/16', '127.0.0.0/8'],
    });
    for (const policy of [apiPolicy, workerPolicy]) {
      expect(checkAddress(policy, '10.20.3.4')).toEqual({ allowed: true });
      expect(checkAddress(policy, '10.21.0.1').allowed).toBe(false);
    }
  });

  it('REQ-SEC-012 AC5 the worker registry lets a delivery to an allowed network past the policy', async () => {
    // A port nothing listens on: the delivery gets past the policy and fails to connect.
    const server = createServer();
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as { port: number };
    await new Promise((done) => server.close(done));
    const resolve: DestinationResolver = async () => [{ address: '127.0.0.1', family: 4 }];
    const url = `https://partner.vpc.test:${port}/in`;
    const refused = await deliver(container(AWS_ENV, resolve), url);
    expect(refused?.message).toBe(DESTINATION_REFUSED_MESSAGE);
    const allowed = await deliver(
      container({ ...AWS_ENV, SPUR_CHANNEL_ALLOWED_NETWORKS: NETWORKS }, resolve),
      url,
    );
    expect(allowed?.code).toBe('CHANNEL_UNREACHABLE');
    expect(allowed?.message).not.toBe(DESTINATION_REFUSED_MESSAGE);
  });
});

describe('WP-604b deliverable 3 runtime selection', () => {
  it('REQ-ARC-002 buildWorker and buildHousekeeping build the aws set under SPUR_RUNTIME=aws', () => {
    const built = container();
    expect(() => buildWorker(AWS_ENV, { channels: built.channels })).not.toThrow();
    expect(typeof buildHousekeeping(AWS_ENV)).toBe('function');
    expect(() => buildHousekeeping({ ...AWS_ENV, SPUR_DYNAMODB_TABLE: '' })).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
  });

  it('REQ-ARC-002 AC10 under memory the container is the existing one', () => {
    const built = container({ SPUR_RUNTIME: 'memory' });
    expect(built.channels.types()).toEqual([]);
  });
});

describe('the large-file path under aws (CR-044)', () => {
  it('CR-044 Q-800 is on with the large queue URL and off without it', () => {
    const caps = { SPUR_MAX_FILE_BYTES: '1000', SPUR_LARGE_FILE_MAX_BYTES: '5000' };
    const withLarge = { ...AWS_ENV, ...caps, SPUR_SQS_LARGE_URL: `${QUEUE}-large` };
    expect(awsFileLimits(withLarge, parseAwsAdapterEnv(withLarge))).toEqual({
      maxFileBytes: 1000,
      largeFileMaxBytes: 5000,
    });
    const without = { ...AWS_ENV, ...caps };
    expect(awsFileLimits(without, parseAwsAdapterEnv(without))).toEqual({
      maxFileBytes: 1000,
      largeFileMaxBytes: 1000,
    });
    expect(Object.keys(container(withLarge).worker)).toContain('large');
  });
});
