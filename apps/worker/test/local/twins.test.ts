import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AS2_MDN_EVENT_CODE,
  AS2_STUB_MANIFEST,
  type As2StubManifest,
  as2InboundSettingsSchema,
  type ChannelCtx,
  stubInboxFolder,
} from '@spur/channels';
import { DEMO_IDS, DEMO_SAMPLE_ORDERS } from '@spur/db';
import { createRunFunctions, type LogSink } from '@spur/engine';
import type { CompiledChannel, CompiledConfig } from '@spur/ports';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  buildLocalChannelRegistry,
  demoConfig,
  parseLocalWorkerEnv,
  prepareAs2StubRoot,
} from '../../src/local/index.ts';
import {
  demoSetup,
  dropSample,
  indexedInboundFiles,
  memoryRuntime,
  silentLog,
  startDemoWorker,
  TENANT,
  waitFor,
} from './support.ts';

// WP-310b: every channel type with a local twin, in the local worker (section 11 local twins).

const unusedS3 = () => {
  throw new Error('no S3 client in this test');
};

const CONNECTOR = 'c-0000000000000b1b0';
const PROFILES = { localProfileId: 'p-00000000000000001', partnerProfileId: 'p-00000000000000002' };
const AS2_OUT = { connectorId: CONNECTOR, ...PROFILES, mdnExpected: true };
const AS2_IN = as2InboundSettingsSchema.parse({
  agreementId: 'a-00000000000000001',
  serverId: 's-00000000000000001',
  ...PROFILES,
});

// `database` (WP-707) polls the compose `partnerdb` twin.
const IN_TYPES = ['as2', 'database', 'ftp', 'ftps', 'http-in', 'imap', 'localdir', 'pop3', 'sftp'];
const OUT_TYPES = ['as2', 'database', 'ftp', 'ftps', 'http-out', 'localdir', 'sftp', 'smtp'];

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** The demo snapshot with some channels changed. */
function demoWith(
  config: CompiledConfig,
  change: Partial<Record<string, Pick<CompiledChannel, 'type' | 'settings'>>>,
): CompiledConfig {
  return {
    ...config,
    channels: config.channels.map((c) => {
      const next = change[c.id];
      return next === undefined ? c : { ...c, ...next };
    }),
  };
}

function recordingLog(): LogSink & { warns: { message: string; data?: unknown }[] } {
  const warns: { message: string; data?: unknown }[] = [];
  return {
    warns,
    info() {},
    error() {},
    warn(message: string, data?: Record<string, unknown>) {
      warns.push({ message, data });
    },
  };
}

describe('WP-310b local worker twin channels', () => {
  it('section 11 WP-310b AC1 the local registry serves every twinned type, memory all but s3', () => {
    const typesOf = (runtime: 'local' | 'memory') => {
      const registry = buildLocalChannelRegistry(runtime, unusedS3);
      const all = registry.types();
      return {
        in: all.filter((t) => t.directions.includes('in')).map((t) => t.type),
        out: all.filter((t) => t.directions.includes('out')).map((t) => t.type),
      };
    };
    const sorted = (types: string[]) => [...types].sort();
    expect(typesOf('local')).toEqual({
      in: sorted([...IN_TYPES, 's3']),
      out: sorted([...OUT_TYPES, 's3']),
    });
    expect(typesOf('memory')).toEqual({ in: IN_TYPES, out: OUT_TYPES });
    // Polled by the worker's schedules; http-in is pushed through the API, and ses-in has no twin.
    const memory = buildLocalChannelRegistry('memory', unusedS3);
    for (const type of ['sftp', 'ftp', 'ftps', 'imap', 'pop3', 'database']) {
      expect(memory.inbound(type)?.poll, type).toBeDefined();
    }
    expect(memory.inbound('http-in')?.poll).toBeUndefined();
    expect(memory.inbound('ses-in')).toBeUndefined();
  });

  it('REQ-CH-010 REQ-ACK-005 WP-310b AC2 an as2 delivery lands in the stub outbox and its positive MDN is recorded', async () => {
    const stubRoot = await tempDir('spur-as2-stub-');
    const setup = await demoSetup({ SPUR_AS2_STUB_DIR: stubRoot });
    const worker = await startDemoWorker(setup, {
      publishSnapshots: async (adapters) => {
        const config = demoConfig(setup.input, adapters.clock);
        await adapters.configSnapshots.publish(
          TENANT,
          demoWith(config, {
            [DEMO_IDS.channels.out]: { type: 'as2', settings: AS2_OUT },
          }),
        );
      },
    });
    const { tracking } = worker.runtime.adapters;
    await dropSample(setup);

    const outbox = join(stubRoot, 'outbox', CONNECTOR);
    const [transfer] = await waitFor(async () => {
      const found = await readdir(outbox).catch(() => []);
      const sent = [];
      for (const t of found) {
        const files = await readdir(join(outbox, t));
        if (files.includes(AS2_STUB_MANIFEST)) sent.push(t);
      }
      return sent.length > 0 ? sent : undefined;
    });
    const manifest = JSON.parse(
      await readFile(join(outbox, transfer ?? '', AS2_STUB_MANIFEST), 'utf8'),
    ) as As2StubManifest;
    expect(manifest).toMatchObject({ tenantId: TENANT, connectorId: CONNECTOR, mdn: 'positive' });
    const sentBody = await readFile(join(outbox, transfer ?? '', manifest.filename), 'utf8');
    expect(JSON.parse(sentBody)).toMatchObject({ header: { orderNumber: 'PO-DEMO-1' } });

    const mdns = await waitFor(async () => {
      const page = await tracking.listEvents(TENANT, manifest.artifactId, { limit: 100 });
      const found = page.items.filter((e) => e.code === AS2_MDN_EVENT_CODE);
      return found.length > 0 ? found : undefined;
    });
    expect(mdns).toHaveLength(1);
    expect(mdns[0]).toMatchObject({ level: 'info', data: { mdnStatus: 'positive' } });
    expect(await tracking.getArtifact(TENANT, manifest.artifactId)).toMatchObject({
      kind: 'file',
      direction: 'out',
      stage: 'sent',
    });
  });

  it('REQ-ACK-005 Q-590 WP-717 AC2 the as2MdnMode option sets the stub MDN of each connector', async () => {
    const stubRoot = await tempDir('spur-as2-stub-');
    const setup = await demoSetup({ SPUR_AS2_STUB_DIR: stubRoot });
    const asked: string[] = [];
    const worker = await startDemoWorker(setup, {
      as2MdnMode: (connectorId) => {
        asked.push(connectorId);
        return 'negative';
      },
      publishSnapshots: async (adapters) => {
        const config = demoConfig(setup.input, adapters.clock);
        await adapters.configSnapshots.publish(
          TENANT,
          demoWith(config, {
            [DEMO_IDS.channels.out]: { type: 'as2', settings: AS2_OUT },
          }),
        );
      },
    });
    const { tracking } = worker.runtime.adapters;
    await dropSample(setup);

    const outbox = join(stubRoot, 'outbox', CONNECTOR);
    const [transfer] = await waitFor(async () => {
      const found = await readdir(outbox).catch(() => []);
      const sent = [];
      for (const t of found) {
        if ((await readdir(join(outbox, t))).includes(AS2_STUB_MANIFEST)) sent.push(t);
      }
      return sent.length > 0 ? sent : undefined;
    });
    const manifest = JSON.parse(
      await readFile(join(outbox, transfer ?? '', AS2_STUB_MANIFEST), 'utf8'),
    ) as As2StubManifest;
    expect(manifest).toMatchObject({ connectorId: CONNECTOR, mdn: 'negative' });
    expect(asked).toEqual([CONNECTOR]);
    const mdns = await waitFor(async () => {
      const page = await tracking.listEvents(TENANT, manifest.artifactId, { limit: 100 });
      const found = page.items.filter((e) => e.code === 'CHANNEL_REJECTED');
      return found.length > 0 ? found : undefined;
    });
    expect(mdns).toHaveLength(1);
    expect(mdns[0]).toMatchObject({ level: 'error', data: { mdnStatus: 'negative' } });
  });

  it('section 8 WP-310b AC3 a file in the stub inbox of an as2 channel is received once under an event run', async () => {
    const stubRoot = await tempDir('spur-as2-stub-');
    const setup = await demoSetup({ SPUR_AS2_STUB_DIR: stubRoot });
    const worker = await startDemoWorker(setup, {
      publishSnapshots: async (adapters) => {
        const config = demoConfig(setup.input, adapters.clock);
        await adapters.configSnapshots.publish(
          TENANT,
          demoWith(config, { [DEMO_IDS.channels.in]: { type: 'as2', settings: AS2_IN } }),
        );
      },
    });
    const { tracking, search } = worker.runtime.adapters;
    expect(worker.sources.channels).toEqual([`${TENANT}/${DEMO_IDS.channels.in}`]);

    const inbox = stubInboxFolder(stubRoot, DEMO_IDS.channels.in);
    await mkdir(inbox, { recursive: true });
    const temp = join(stubRoot, 'orders.edi.part');
    await writeFile(temp, DEMO_SAMPLE_ORDERS);
    await rename(temp, join(inbox, 'orders.edi'));

    const [indexed] = await waitFor(async () => {
      const found = await indexedInboundFiles(search);
      return found.length > 0 ? found : undefined;
    });
    const artifact = await tracking.getArtifact(TENANT, indexed?.id ?? '');
    expect(artifact).toMatchObject({ kind: 'file', direction: 'in', stage: 'received' });
    expect(artifact).toMatchObject({ channelId: DEMO_IDS.channels.in, filename: 'orders.edi' });
    expect(await tracking.getRun(TENANT, artifact?.runId ?? '')).toMatchObject({
      trigger: 'event',
    });
    // Further watch rounds see the same file as handled.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await indexedInboundFiles(search)).toHaveLength(1);
  });

  it('REQ-API-009 Q-302 WP-310b AC5 runRoute accepts an imap route and refuses an http-in only route', async () => {
    const setup = await demoSetup();
    const { adapters } = await memoryRuntime(setup);
    const config = demoConfig(setup.input, adapters.clock);
    const runs = createRunFunctions({
      adapters,
      channels: buildLocalChannelRegistry('memory', unusedS3),
      log: silentLog,
      metrics: () => {},
    });
    const imap = {
      host: '127.0.0.1',
      port: 1143,
      username: 'spur',
      security: 'none',
      mailbox: 'INBOX',
    };
    await adapters.configSnapshots.publish(
      TENANT,
      demoWith(config, { [DEMO_IDS.channels.in]: { type: 'imap', settings: imap } }),
    );
    expect(await runs.runRoute(TENANT, DEMO_IDS.route, 'user-1')).toMatchObject({
      trigger: 'manual',
      routeId: DEMO_IDS.route,
    });

    await adapters.configSnapshots.publish(
      TENANT,
      demoWith(config, {
        [DEMO_IDS.channels.in]: { type: 'http-in', settings: { auth: 'apiKey' } },
      }),
    );
    await expect(runs.runRoute(TENANT, DEMO_IDS.route, 'user-1')).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      details: { mode: 'poll' },
    });
  });

  it('WP-310b AC6 a missing stub root does not stop the worker, warns once by variable name, and as2 sends fail', async () => {
    const setup = await demoSetup();
    const blocker = join(setup.root, 'not-a-folder');
    await writeFile(blocker, 'x');
    const missing = join(blocker, 'as2-stub');
    setup.env.SPUR_AS2_STUB_DIR = missing;
    const log = recordingLog();
    const worker = await startDemoWorker(setup, {
      log,
      publishSnapshots: async (adapters) => {
        const config = demoConfig(setup.input, adapters.clock);
        await adapters.configSnapshots.publish(
          TENANT,
          demoWith(config, { [DEMO_IDS.channels.in]: { type: 'as2', settings: AS2_IN } }),
        );
      },
    });
    const warned = log.warns.filter((w) => w.message === 'worker.as2_stub_unavailable');
    expect(warned).toEqual([
      {
        message: 'worker.as2_stub_unavailable',
        data: { variable: 'SPUR_AS2_STUB_DIR', code: 'ENOTDIR' },
      },
    ]);
    expect(JSON.stringify(log.warns)).not.toContain(setup.root);
    // No stub, so no stub-inbox watch.
    expect(worker.sources.channels).toEqual([]);

    const registry = buildLocalChannelRegistry('memory', unusedS3, {
      adapters: worker.runtime.adapters,
      as2StubRoot: undefined,
    });
    const ctx = {
      tenantId: TENANT,
      clock: worker.runtime.adapters.clock,
      signal: new AbortController().signal,
    } as unknown as ChannelCtx;
    await expect(
      registry.outbound('as2')?.send(
        ctx,
        {
          artifactId: 'a',
          filename: 'f.x12',
          size: 1,
          sha256: '0'.repeat(64),
          open: () => Promise.reject(new Error('not read')),
        },
        AS2_OUT,
        {},
      ),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
  });

  it.skipIf(process.getuid?.() === 0)(
    'WP-310b AC6 a read-only stub root is reported as unusable',
    async () => {
      const root = await tempDir('spur-as2-ro-');
      const { chmod } = await import('node:fs/promises');
      await chmod(root, 0o555);
      onTestFinished(() => chmod(root, 0o755));
      const log = recordingLog();
      expect(await prepareAs2StubRoot(root, log)).toBeUndefined();
      expect(log.warns).toEqual([
        {
          message: 'worker.as2_stub_unavailable',
          data: { variable: 'SPUR_AS2_STUB_DIR', code: 'EACCES' },
        },
      ]);
      const writable = await tempDir('spur-as2-rw-');
      expect(await prepareAs2StubRoot(writable, log)).toBe(writable);
    },
  );

  it('WP-310b SPUR_AS2_STUB_DIR defaults to docker/as2-stub under the working directory', () => {
    const env = parseLocalWorkerEnv({ SPUR_RUNTIME: 'memory' });
    expect(env.SPUR_AS2_STUB_DIR).toBe(join(process.cwd(), 'docker', 'as2-stub'));
    expect(
      parseLocalWorkerEnv({ SPUR_RUNTIME: 'memory', SPUR_AS2_STUB_DIR: '/srv/stub' })
        .SPUR_AS2_STUB_DIR,
    ).toBe('/srv/stub');
  });
});
