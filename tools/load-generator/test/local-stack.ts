import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { MemoryJobQueue } from '@spur/adapters-local';
import { startLocalServer } from '@spur/api/src/node-adapter.ts';
import { buildApi } from '@spur/api/src/wiring.ts';
import { parseGrammar } from '@spur/grammar';
import type { AdapterSet, CompiledChannel, CompiledConfig, SearchIndex } from '@spur/ports';
import { buildLocalRuntime, type LocalWorker, startLocalWorker } from '@spur/worker/local';
import { GenericContainer, Wait } from 'testcontainers';
import { parseK6Summary } from '../src/report/k6.ts';

// The local stack of the WP-608 integration tests: the WP-310 worker and the API with its
// `http-in` handler in this process on one `pnpm dev:lite` adapter set (as the holdout runner's
// stack.int.test.ts runs it), with a passthrough ORDERS route per tenant.

/** k6 from its pinned image (section 5): AGPL-3.0, run as a separate program, not an npm dependency. */
export const K6_IMAGE = 'docker.io/grafana/k6:1.8.3';
const K6_DIR = join(import.meta.dirname, '../k6');

export const id = (n: number) => `01940000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
export const HTTP_IN = id(0xc1);
export const DIR_IN = id(0xc2);
export const DIR_OUT = id(0xc3);
export const API_KEY = 'test-only-http-in-key';
/** Never a real database: the http-in path does not use one. */
export const NO_DATABASE = 'postgres://spur_app:test-only@127.0.0.1:1/spur';

/** Log lines with their event, tenant and error code only: never a path or payload. */
export interface LogLine {
  event: string;
  tenantId?: string;
  code?: string;
}
export function recordingLog() {
  const lines: LogLine[] = [];
  const record = (event: string, data?: Record<string, unknown>) => {
    const code = data?.errorCode ?? data?.code;
    const tenantId = data?.tenantId;
    lines.push({
      event,
      ...(typeof tenantId === 'string' ? { tenantId } : {}),
      ...(typeof code === 'string' ? { code } : {}),
    });
  };
  return { lines, info: record, warn: record, error: record };
}

/** Without code list references: these tenants have no code lists. */
const withoutCodes = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(withoutCodes)
    : typeof value === 'object' && value !== null
      ? Object.fromEntries(
          Object.entries(value)
            .filter(([k]) => k !== 'codes')
            .map(([k, v]) => [k, withoutCodes(v)]),
        )
      : value;
const grammar = withoutCodes(
  parseGrammar(
    readFileSync(
      new URL(
        '../../../packages/grammar-packs/samples/edifact/ORDERS_D96A.sample.yaml',
        import.meta.url,
      ),
      'utf8',
    ),
    'yaml',
  ),
) as ReturnType<typeof parseGrammar>;

const channel = (
  cid: string,
  direction: 'in' | 'out',
  type: string,
  settings: Record<string, unknown>,
): CompiledChannel => ({
  id: cid,
  code: `C${cid.slice(-2)}`,
  name: cid,
  direction,
  type,
  settings: settings as CompiledChannel['settings'],
  ...(direction === 'in' ? { secretRef: `channel/${cid}` } : {}),
  timezone: 'UTC',
  archive: false,
});
const partner = (pid: string, code: string, value: string) => ({
  id: pid,
  code,
  name: code,
  isSelf: false,
  ackSlaMinutes: 60,
  attributes: {},
  identifiers: [{ standard: 'edifact' as const, qualifier: 'ZZ', value }],
  groupIds: [],
});

/**
 * A passthrough route from `http-in` (and, with `inFolder`, a watched folder) to a folder:
 * merge `none`, as NFR-03 measures.
 */
export function passthroughConfig(
  tenantId: string,
  outFolder: string,
  inFolder?: string,
): CompiledConfig {
  const inbound = [{ id: 'in-http', channelId: HTTP_IN, unknownPartnerPolicy: 'accept', seq: 1 }];
  if (inFolder !== undefined) {
    inbound.push({ id: 'in-dir', channelId: DIR_IN, unknownPartnerPolicy: 'accept', seq: 2 });
  }
  return {
    tenantId,
    version: 1,
    checksum: '',
    builtAt: '2026-12-26T00:00:00.000Z',
    alertRules: [],
    routes: [
      {
        id: id(0xd1),
        code: 'ORDERS',
        name: 'Orders',
        mode: 'passthrough',
        settings: {},
        inbound: inbound as CompiledConfig['routes'][number]['inbound'],
        outbound: [{ id: 'out', channelId: DIR_OUT, mergePolicy: { kind: 'none' }, seq: 1 }],
      },
    ],
    translationRules: [],
    grammars: [
      {
        id: 'orders',
        editype: 'edifact',
        messageType: grammar.messageType,
        version: grammar.version,
        checksum: '',
        body: grammar as unknown as CompiledConfig['grammars'][number]['body'],
      },
    ],
    mappingBundles: [],
    codeLists: [],
    envelopeProfiles: [
      {
        id: 'p',
        editype: 'edifact',
        settings: {
          editype: 'edifact',
          unaEmission: 'when-non-default',
          syntaxIdentifier: 'UNOC',
          syntaxVersion: '3',
          sender: { id: 'SPUR', qualifier: 'ZZ' },
          recipient: { id: 'DEMOBUYER', qualifier: 'ZZ' },
          testIndicator: false,
        },
      },
    ],
    partners: [
      partner(id(0xe1), 'BUYER', 'SPURBUYER'),
      partner(id(0xe2), 'SUPPLIER', 'SPURSUPPLIER'),
    ],
    partnerGroups: [],
    channels: [
      channel(HTTP_IN, 'in', 'http-in', { auth: 'apiKey', duplicatePolicy: 'allow' }),
      ...(inFolder === undefined ? [] : [channel(DIR_IN, 'in', 'localdir', { folder: inFolder })]),
      channel(DIR_OUT, 'out', 'localdir', { folder: outFolder }),
    ],
  };
}

export interface LocalStack {
  adapters: AdapterSet;
  worker: LocalWorker;
  log: ReturnType<typeof recordingLog>;
  /** `http://127.0.0.1:<port>`: `/graphql` and `/inbound/{tenant}/{channel}`. */
  base: string;
  dlqCounts(): Record<string, number>;
  close(): Promise<void>;
}

export interface StackOptions {
  root: string;
  /** Tenant id and its route's folders. */
  tenants: { tenantId: string; outFolder: string; inFolder?: string }[];
  /** The tenants whose event sources the worker starts; default all. */
  watched?: string[];
  /** A real database for the API (GraphQL); default none. */
  databaseUrl?: string;
  /** The API's search index; default the runtime's. */
  search?: SearchIndex;
  env?: Record<string, string>;
}

export async function startLocalStack(o: StackOptions): Promise<LocalStack> {
  const log = recordingLog();
  const env: Record<string, string> = {
    SPUR_RUNTIME: 'memory',
    SPUR_BLOB_DIR: join(o.root, 'blobs'),
    SPUR_AS2_STUB_DIR: join(o.root, 'as2'),
    SPUR_WATCH_STABLE_MS: '100',
    SPUR_WATCH_RESCAN_MS: '500',
    SPUR_QUEUE_POLL_MS: '5',
    SPUR_WORKER_TENANTS: (o.watched ?? o.tenants.map((t) => t.tenantId)).join(','),
    SPUR_DATABASE_URL: o.databaseUrl ?? NO_DATABASE,
    ...o.env,
  };
  const runtime = await buildLocalRuntime('memory', env, { logger: log });
  const { adapters } = runtime;
  for (const t of o.tenants) {
    await adapters.configSnapshots.publish(
      t.tenantId,
      passthroughConfig(t.tenantId, t.outFolder, t.inFolder),
    );
  }
  await adapters.secrets.put(`channel/${HTTP_IN}`, { apiKey: API_KEY });
  const worker = await startLocalWorker(env, {
    runtime,
    publishSnapshots: async () => undefined,
    housekeeping: false,
    log,
    metrics: () => undefined,
  });
  const api = buildApi({ ...env, PORT: '0' }, log, {
    ...adapters,
    ...(o.search === undefined ? {} : { search: o.search }),
  });
  const server: Server = await startLocalServer({
    graphql: api.yoga,
    inbound: api.inbound,
    port: 0,
    host: '127.0.0.1',
  });
  return {
    adapters,
    worker,
    log,
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    dlqCounts() {
      const queue = adapters.queue as MemoryJobQueue;
      if (!(queue instanceof MemoryJobQueue)) throw new Error('not the memory queue');
      return Object.fromEntries(
        (['ingest', 'process', 'flush', 'deliver'] as const).map((q) => [
          q,
          queue.deadLetters(q).length,
        ]),
      );
    },
    async close() {
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
      await worker.stop();
      await api.close();
      await runtime.close();
    },
  };
}

/**
 * Runs a k6 script of k6/ in the pinned container on the host network (so it reaches the API on
 * 127.0.0.1) and returns its summary, which the script prints as one log line.
 */
export async function runK6(
  script: string,
  env: Record<string, string>,
  files: { content: string; target: string }[] = [],
) {
  const chunks: string[] = [];
  const container = await new GenericContainer(K6_IMAGE)
    .withNetworkMode('host')
    .withCopyDirectoriesToContainer([{ source: K6_DIR, target: '/scripts' }])
    .withCopyContentToContainer(files)
    .withEnvironment(env)
    .withCommand(['run', '--quiet', '--no-color', `/scripts/${script}`])
    .withLogConsumer((stream) => stream.on('data', (d: Buffer | string) => chunks.push(String(d))))
    .withWaitStrategy(Wait.forLogMessage(/SPUR_K6_SUMMARY /))
    .withStartupTimeout(240_000)
    .start();
  try {
    // The summary line can arrive in more than one chunk.
    for (let i = 0; i < 50 && !/SPUR_K6_SUMMARY \{.*\}\s*$/m.test(chunks.join('')); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
  } finally {
    await container.stop();
  }
  const line = /SPUR_K6_SUMMARY (\{.*\})\s*$/m.exec(chunks.join(''))?.[1];
  if (line === undefined) throw new Error('k6 printed no summary');
  return { json: JSON.parse(line) as unknown, summary: parseK6Summary(JSON.parse(line), script) };
}
