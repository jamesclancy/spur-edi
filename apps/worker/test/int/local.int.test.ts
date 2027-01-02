import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEMO_SAMPLE_ORDERS } from '@spur/db';
import { asDocumentJob } from '@spur/domain';
import type { Artifact, CompiledConfig, JobQueue } from '@spur/ports';
import { describe, expect, inject, it, onTestFinished } from 'vitest';
// The containers' endpoints, provided by its global setup (vitest.int.config.ts).
import type {} from '../../../../packages/adapters-aws/test/global-setup.ts';
import { buildLocalRuntime, demoConfig } from '../../src/local/index.ts';
import {
  type DemoSetup,
  demoSetup,
  dropSample,
  finishedRun,
  indexedInboundFiles,
  lineage,
  outboundFiles,
  silentLog,
  startDemoWorker,
  TENANT,
  waitFor,
} from '../local/support.ts';

// WP-310 against the compose services (Testcontainers, random host ports): the `pnpm dev` flow.
// Each test has its own bucket, table and queues.

function stackEnv(): Record<string, string> {
  const id = randomUUID();
  const sqs = inject('sqsEndpoint');
  const credentials = inject('s3Credentials');
  const queue = (name: string) => `${sqs}/000000000000/q-${id}-${name}`;
  return {
    SPUR_RUNTIME: 'local',
    SPUR_AWS_ACCESS_KEY_ID: credentials.accessKeyId,
    SPUR_AWS_SECRET_ACCESS_KEY: credentials.secretAccessKey,
    SPUR_S3_ENDPOINT: inject('s3Endpoint'),
    SPUR_S3_BUCKET: `b-${id}`,
    SPUR_SQS_ENDPOINT: sqs,
    SPUR_SQS_INGEST_URL: queue('ingest'),
    SPUR_SQS_PROCESS_URL: queue('process'),
    SPUR_SQS_FLUSH_URL: queue('flush'),
    SPUR_SQS_DELIVER_URL: queue('deliver'),
    SPUR_SQS_LARGE_URL: queue('large'),
    SPUR_SQS_WEBHOOK_URL: queue('webhook'),
    SPUR_SQS_WAIT_SECONDS: '1',
    SPUR_DYNAMODB_ENDPOINT: inject('dynamoEndpoint'),
    SPUR_DYNAMODB_TABLE: `t-${id}`,
    SPUR_OPENSEARCH_URL: inject('opensearchUrl'),
    SPUR_SECRETS_FILE: join(tmpdir(), `spur-${id}.env`),
  };
}

const shape = ({ kind, direction, stage, status }: Artifact) => ({
  kind,
  direction,
  stage,
  status,
});

const DEMO_LINEAGE = [
  { kind: 'file', direction: 'in', stage: 'received', status: 'ok' },
  { kind: 'document', direction: 'in', stage: 'parsed', status: 'ok' },
  { kind: 'document', direction: 'out', stage: 'translated', status: 'ok' },
  { kind: 'file', direction: 'out', stage: 'sent', status: 'ok' },
];

async function stackSetup(over: Record<string, string> = {}): Promise<DemoSetup> {
  return demoSetup({ ...stackEnv(), SPUR_QUEUE_VISIBILITY_SECONDS: '2', ...over });
}

/** Publishes the demo snapshot to the stack, as the dev seed does. */
async function publishDemo(setup: DemoSetup, over: Partial<CompiledConfig> = {}): Promise<void> {
  const runtime = await buildLocalRuntime('local', setup.env, { logger: silentLog });
  try {
    await runtime.adapters.configSnapshots.publish(TENANT, {
      ...demoConfig(setup.input, runtime.adapters.clock),
      ...over,
    });
  } finally {
    await runtime.close();
  }
}

async function outboundFile(setup: DemoSetup): Promise<string> {
  const [name] = await waitFor(async () => {
    const files = await outboundFiles(setup);
    return files.length > 0 ? files : undefined;
  }, 60_000);
  return name ?? '';
}

describe('local worker on the compose stack (WP-310)', () => {
  it('AC1 AC4 pnpm dev processes a dropped file end to end and indexes it in OpenSearch within 5 s', async () => {
    const setup = await stackSetup();
    await publishDemo(setup);
    const worker = await startDemoWorker(setup, { publishSnapshots: async () => {} });
    const { tracking, search } = worker.runtime.adapters;

    await dropSample(setup);
    const name = await outboundFile(setup);
    const done = Date.now();
    const written = JSON.parse(await readFile(join(setup.folders.outbound, name), 'utf8'));
    expect(written).toMatchObject({ header: { orderNumber: 'PO-DEMO-1' } });

    // AC4: every artifact is in OpenSearch, in its current state, within 5 seconds.
    const [indexed] = await waitFor(async () => {
      const found = await indexedInboundFiles(search);
      return found.some((f) => f.status === 'ok') ? found : undefined;
    }, 5_000);
    expect(Date.now() - done).toBeLessThan(5_000);
    const file = await tracking.getArtifact(TENANT, indexed?.id ?? '');
    if (file === null) throw new Error('no inbound file');
    const all = [file, ...(await lineage(tracking, file.id))];
    expect(all.map(shape)).toEqual(DEMO_LINEAGE);
    await waitFor(async () => {
      const page = await search.query(
        TENANT,
        { from: '2000-01-01T00:00:00.000Z', to: '2100-01-01T00:00:00.000Z' },
        { first: 50 },
      );
      const byId = new Map(page.items.map((d) => [d.id, d]));
      return all.every((a) => byId.get(a.id)?.status === a.status) ? true : undefined;
    }, 5_000);

    const run = await finishedRun(tracking, file.runId);
    expect(run).toMatchObject({ status: 'ok', counts: { pending: 0, ok: 4, error: 0 } });
  });

  it('REQ-CH-002 WP-858 AC1 a cron another process publishes while the worker runs polls the channel', async () => {
    const setup = await stackSetup({
      SPUR_SCHEDULE_SYNC_MS: '200',
      // The folder watch does not see the file during the test, so only the schedule can.
      SPUR_WATCH_STABLE_MS: '600000',
      SPUR_WATCH_RESCAN_MS: '600000',
    });
    await publishDemo(setup);
    const worker = await startDemoWorker(setup, { publishSnapshots: async () => {} });
    await dropSample(setup);
    const { channels } = demoConfig(setup.input, worker.runtime.adapters.clock);
    // `publishDemo` has a runtime of its own, as the API process does.
    await publishDemo(setup, {
      channels: channels.map((c) =>
        c.direction === 'in'
          ? { ...c, scheduleCron: '* * * * * *', settings: { ...c.settings, minAgeSeconds: 0 } }
          : c,
      ),
    });
    const { tracking } = worker.runtime.adapters;
    const run = await waitFor(async () => {
      const page = await tracking.listRuns(TENANT, { trigger: ['schedule'] });
      return page.items.find((r) => r.status !== 'running');
    });
    expect(run).toMatchObject({ trigger: 'schedule', status: 'ok' });
    expect(await outboundFiles(setup)).toHaveLength(1);
  });

  it('AC5 REQ-ENG-003 a worker stopped mid-run and started again completes the run with no duplicates', async () => {
    const setup = await stackSetup();
    await publishDemo(setup);
    const first = await buildLocalRuntime('local', setup.env, { logger: silentLog });
    onTestFinished(() => first.close());
    const queue = first.adapters.queue;
    const send = queue.send.bind(queue);
    let stopped: Promise<void> | undefined;
    let stop: (() => Promise<void>) | undefined;
    // The deliver jobs reach the queue only once the first worker has stopped: sent at once, one
    // could be received before the stop and finished by it, since stopping waits for jobs in flight.
    const held: Parameters<JobQueue['send']>[] = [];
    queue.send = (async (name, jobs, opts) => {
      if (name !== 'deliver') return send(name, jobs, opts);
      held.push([name, jobs, opts]);
      stopped ??= stop?.();
    }) as JobQueue['send'];
    const worker = await startDemoWorker(setup, {
      runtime: first,
      publishSnapshots: async () => {},
    });
    stop = worker.stop;
    await dropSample(setup);
    await waitFor(async () => (stopped === undefined ? undefined : true), 60_000);
    await stopped;
    expect(await outboundFiles(setup)).toEqual([]);
    expect(held.length).toBeGreaterThan(0);
    for (const args of held) await send(...args);

    // A new process: new clients on the same table, bucket and queues.
    const again = await startDemoWorker(setup, { publishSnapshots: async () => {} });
    await outboundFile(setup);
    const { tracking, search } = again.runtime.adapters;
    const [indexed] = await waitFor(async () => {
      const found = await indexedInboundFiles(search);
      return found.length > 0 ? found : undefined;
    });
    const run = await finishedRun(tracking, indexed?.runId ?? '');
    expect(run).toMatchObject({ status: 'ok', counts: { pending: 0, ok: 4, error: 0 } });
    const all = await lineage(tracking, indexed?.id ?? '');
    expect(all.map(shape)).toEqual(DEMO_LINEAGE.slice(1));
    expect(await outboundFiles(setup)).toHaveLength(1);
  });
});

/** The demo interchange with `count` copies of its ORDERS message, numbered 1 to `count`. */
function demoInterchange(count: number): string {
  const start = DEMO_SAMPLE_ORDERS.indexOf('UNH+');
  const end = DEMO_SAMPLE_ORDERS.indexOf('UNZ+');
  const message = DEMO_SAMPLE_ORDERS.slice(start, end);
  const messages = Array.from({ length: count }, (_, i) =>
    message.replace('UNH+1+', `UNH+${i + 1}+`).replace("UNT+11+1'", `UNT+11+${i + 1}'`),
  );
  return `${DEMO_SAMPLE_ORDERS.slice(0, start)}${messages.join('')}UNZ+${count}+DEMO0001'\n`;
}

describe('the large-file path on the compose stack (CR-044)', () => {
  it('REQ-ENG-008 CR-044 AC3 a file above the lowered Lambda cap is scanned on large, split into chunks on process, and each document is processed once', async () => {
    // 501 documents make two chunks (REQ-ENG-008: at most 500 per chunk).
    const count = 501;
    const setup = await stackSetup({ SPUR_MAX_FILE_BYTES: '1000' });
    // Without translation rules each document ends in NO_TRANSLATION, which keeps this fast.
    await publishDemo(setup, { translationRules: [] });
    const worker = await startDemoWorker(setup, { publishSnapshots: async () => {} });
    const { tracking, queue } = worker.runtime.adapters;
    const sent: { name: string; chunk: number | undefined; artifactId: string }[] = [];
    const send = queue.send.bind(queue);
    queue.send = (async (name, jobs, opts) => {
      await send(name, jobs, opts);
      sent.push(
        ...jobs
          .map(asDocumentJob)
          .map((j) => ({ name, chunk: j.chunk?.index, artifactId: j.artifactId })),
      );
    }) as JobQueue['send'];

    await dropSample(setup, 'many.edi', demoInterchange(count));
    // The search index is shared with the other tests, so the file is found by its large job.
    const file = await waitFor(async () => {
      const [first] = sent;
      if (first === undefined) return undefined;
      return (await tracking.getArtifact(TENANT, first.artifactId)) ?? undefined;
    }, 60_000);
    // Over 1,500 tracking writes on DynamoDB Local: slow on a loaded machine, so poll gently.
    const run = await waitFor(async () => {
      const at = await tracking.getRun(TENANT, file.runId);
      if (at !== null && at.status !== 'running') return at;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      return undefined;
    }, 300_000);
    expect(run.status).toBe('error');
    expect(await tracking.getRunCounts(TENANT, run.id)).toMatchObject({
      pending: 0,
      ok: 1 + 2,
      error: count,
    });
    expect(sent[0]).toMatchObject({ name: 'large', chunk: undefined });
    expect(
      sent.filter((s) => s.chunk !== undefined).map(({ name, chunk }) => ({ name, chunk })),
    ).toEqual([
      { name: 'process', chunk: 0 },
      { name: 'process', chunk: 1 },
    ]);
    const documents = (await lineage(tracking, file.id)).filter((a) => a.kind === 'document');
    expect(documents).toHaveLength(count);
    expect(new Set(documents.map((d) => d.id)).size).toBe(count);
  }, 420_000);
});
