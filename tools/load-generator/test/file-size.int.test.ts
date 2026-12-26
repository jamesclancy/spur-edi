import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  bootstrapBucket,
  createAwsS3ClientFactory,
  createLocalS3Client,
  parseLocalStackEnv,
} from '@spur/adapters-aws';
import { DEFAULT_MAX_FILE_BYTES } from '@spur/engine';
import { startEventSources } from '@spur/worker/local';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { composeS3 } from '../../../packages/adapters-aws/test/global-setup.ts';
import { observeFile } from '../src/commands.ts';
import { checkFileSize } from '../src/file-size.ts';
import { folderTarget } from '../src/targets/folder.ts';
import { s3Target } from '../src/targets/s3.ts';
import type { LoadTarget } from '../src/targets/types.ts';
import { HTTP_IN, id, type LocalStack, startLocalStack } from './local-stack.ts';

// WP-608 AC5 (NFR-06): a file at the 50 MB cap is processed and one byte more ends FILE_TOO_LARGE,
// on the folder path (a watched localdir channel) and the S3 path (the payload bucket's inbox
// prefix, polled as the `local` worker polls it) of the local stack.
// CR-044 (WP-709) sends a file above SPUR_MAX_FILE_BYTES to the `large` queue, up to
// SPUR_LARGE_FILE_MAX_BYTES (2 GiB by default), so one byte over 50 MB is now processed. The stack
// runs with equal caps, the large path off, as the `aws` worker runs until WP-709b deploys the
// `large` queue (Q-800); the cap that refuses is then the 50 MB one. SPEC-Q-843

// Placeholders for a throwaway container, not secrets.
const S3 = { accessKeyId: 'testaccesskey', secretAccessKey: 'test-secret-key-1234' };
const BUCKET = 'spur-load-payloads';
const cleanups: (() => Promise<unknown>)[] = [];
let s3: StartedTestContainer | undefined;
afterAll(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
  await s3?.stop();
});

/** Sent, or FILE_TOO_LARGE once the receive of this tenant logged it (no artifact is written). */
const observer = (stack: LocalStack, tenantId: string, io: Parameters<typeof observeFile>[3]) =>
  function observe(name: string): Promise<string> {
    const stores = { search: stack.adapters.search, tracking: stack.adapters.tracking };
    return vi.waitFor(
      async () => {
        const outcome = await observeFile(stores, tenantId, name, io, 0.5);
        if (outcome === 'sent') return outcome;
        // Events and codes only, shown if the wait times out.
        const page = await stack.adapters.search.query(
          tenantId,
          { from: '2026-01-01T00:00:00Z', to: '2030-01-01T00:00:00Z', includeChunks: true },
          { first: 20 },
        );
        const states = page.items.map((a) => [
          a.kind,
          a.direction,
          a.stage,
          a.status,
          a.error?.code,
        ]);
        const recent = JSON.stringify([stack.log.lines.slice(-8), states]);
        if (outcome !== 'refused') throw new Error(`${outcome} ${recent}`);
        const refused = stack.log.lines.find(
          (l) => l.tenantId === tenantId && l.code === 'FILE_TOO_LARGE',
        );
        if (refused === undefined) throw new Error(`pending ${recent}`);
        return 'FILE_TOO_LARGE';
      },
      { timeout: 120_000, interval: 500 },
    );
  };

describe('NFR-06 file size at the cap and one byte over (AC5)', () => {
  it('AC5 NFR-06 at the cap is sent and cap plus one byte ends FILE_TOO_LARGE on the folder and S3 paths', async () => {
    const { image, command } = composeS3();
    s3 = await new GenericContainer(image)
      .withEnvironment({
        ROOT_ACCESS_KEY_ID: S3.accessKeyId,
        ROOT_SECRET_ACCESS_KEY: S3.secretAccessKey,
        VGW_REGION: 'us-east-1',
        VGW_PORT: ':7070',
        VGW_HEALTH: '/health',
        VGW_QUIET: 'true',
      })
      .withCommand(command)
      .withTmpFs({ '/data': 'rw' })
      .withExposedPorts(7070)
      .withWaitStrategy(Wait.forHttp('/health', 7070).forStatusCode(200))
      .start();
    const endpoint = `http://${s3.getHost()}:${s3.getMappedPort(7070)}`;
    const client = createLocalS3Client(
      parseLocalStackEnv({
        SPUR_S3_ENDPOINT: endpoint,
        SPUR_AWS_ACCESS_KEY_ID: S3.accessKeyId,
        SPUR_AWS_SECRET_ACCESS_KEY: S3.secretAccessKey,
      }),
    );
    await bootstrapBucket(client, BUCKET);
    client.destroy();

    const root = await mkdtemp(join(tmpdir(), 'spur-nfr06-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const folderTenant = id(0xa5);
    const s3Tenant = id(0xa6);
    const inFolder = join(root, 'in');
    const stack = await startLocalStack({
      root,
      tenants: [
        { tenantId: folderTenant, outFolder: join(root, 'out-folder'), inFolder },
        { tenantId: s3Tenant, outFolder: join(root, 'out-s3') },
      ],
      watched: [folderTenant],
      // The large path off: both caps at 50 MB (CR-044).
      env: { SPUR_LARGE_FILE_MAX_BYTES: String(DEFAULT_MAX_FILE_BYTES) },
    });
    cleanups.push(() => stack.close());
    // The `local` worker's inbox poll (Q-012), on the S3 server: every inbound channel's prefix.
    const factory = createAwsS3ClientFactory();
    const inbox = await startEventSources({
      runs: stack.worker.runs,
      configSnapshots: stack.adapters.configSnapshots,
      tenants: [s3Tenant],
      log: stack.log,
      stableMs: 100,
      rescanMs: 500,
      inbox: {
        bucket: BUCKET,
        client: factory({ region: 'us-east-1', endpoint, forcePathStyle: true, credentials: S3 }),
      },
      inboxPollMs: 300,
    });
    cleanups.push(async () => {
      await inbox.close();
      factory.destroy();
    });

    const io = {
      env: {},
      out: () => undefined,
      err: () => undefined,
      now: () => performance.now(),
      wallClock: () => new Date(Date.now()),
      sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
    };
    const paths: [string, string, LoadTarget][] = [
      ['folder', folderTenant, await folderTarget(inFolder)],
      [
        's3',
        s3Tenant,
        s3Target({
          endpoint,
          bucket: BUCKET,
          prefix: `t/${s3Tenant}/inbox/${HTTP_IN}/`,
          region: 'us-east-1',
          ...S3,
          now: io.wallClock,
        }),
      ],
    ];
    for (const [channel, tenantId, target] of paths) {
      const results = await checkFileSize({
        channel,
        cap: DEFAULT_MAX_FILE_BYTES,
        seed: channel,
        target,
        observe: observer(stack, tenantId, io),
      });
      await target.close();
      expect(results).toEqual([
        { channel, size: 'cap', bytes: 52_428_800, outcome: 'sent' },
        { channel, size: 'cap+1', bytes: 52_428_801, outcome: 'FILE_TOO_LARGE' },
      ]);
    }
  });
});
