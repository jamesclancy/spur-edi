import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { cpus, totalmem } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { ArtifactIndexDoc, Run, SearchIndex, TrackingStore } from '@spur/ports';
import { z } from 'zod';
import { chaosCommand } from './chaos/command.ts';
import type { LoadCliIo } from './cli.ts';
import { parseLoadOptions } from './config.ts';
import { checkFileSize, type FileSizeResult } from './file-size.ts';
import { DEFAULT_OPERATIONS, documentIds, runQueries } from './queries.ts';
import { type Lineage, LineageBuilder } from './report/latency.ts';
import { parseMetricExport } from './report/metrics.ts';
import {
  evaluate,
  type ReportInput,
  type RunEvidence,
  renderReport,
  reportFileName,
} from './report/report.ts';
import { parseIntakeSummary, parseQuerySummary } from './report/summary.ts';
import { seedIndex, seedTenantIds } from './seed-index/index.ts';
import type { TargetChoice } from './stores.ts';
import * as stores from './stores.ts';

export const COMMANDS_USAGE = `The console query mix (NFR-04) against an API with an API key and persisted documents:
  spur-load queries --url <api>/graphql --api-key <key> --manifest <persisted-documents.json>
      [--rate 20] [--duration 600] [--days 90] [--end <iso>] [--seed <s>] [--summary <json>]
      [--list-op ArtifactList] [--search-op PaletteArtifacts] [--stats-op Dashboard]
Staging commands (Q-690); each takes --target local|aws (default local), and
--target aws needs --env test|staging and --confirm:
  spur-load seed-index [--tenants <n> | --tenant-ids <id,...>] [--days 90] [--docs <n>]
      [--seed <s>] [--end <iso>] [--batch 1000] [--concurrency 4]
  spur-load report --tenant <id> [--steady-run <from>/<to> --steady <json>]
      [--burst-run <from>/<to> --burst <json>] [--drain 900] [--queries <json>]
      [--index-lag <json>] [--cold-start <json>] [--dlq <json>] [--file-size <json>]
      [--machine <text>] [--out <dir>]
  spur-load file-size --tenant <id> --channel <folder|s3|http> [--cap <bytes>] [--timeout <s>]
      [--folder <dir>] [--url <url>] [--api-key <key>] [--out <json>] [--json]
`;

class UsageError extends Error {}

const REFUSAL =
  'Refused: --target aws needs --env test|staging and --confirm (Q-690: a person with credentials runs staging; never production)';

type Values = Record<string, string | boolean | undefined>;

/** Parses `--name value` options and the boolean flags; --target, --env and --confirm always. */
function argsOf(argv: string[], names: readonly string[], flags: readonly string[] = []): Values {
  const options: Record<string, { type: 'string' | 'boolean' }> = {};
  for (const name of ['target', 'env', ...names]) options[name] = { type: 'string' };
  for (const flag of ['confirm', ...flags]) options[flag] = { type: 'boolean' };
  return parseArgs({ args: argv, options }).values as Values;
}

/** The target of a staging command; AWS only with an environment and consent (AC6). */
export function targetChoice(values: { target?: unknown; env?: unknown; confirm?: unknown }) {
  const target = values.target ?? 'local';
  if (target === 'local') return { target: 'local' } satisfies TargetChoice;
  if (target !== 'aws') throw new UsageError('--target is local or aws');
  if ((values.env !== 'test' && values.env !== 'staging') || values.confirm !== true) {
    throw new UsageError(REFUSAL);
  }
  return { target: 'aws', env: values.env } satisfies TargetChoice;
}

function parsed<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const result = schema.safeParse(input);
  if (!result.success) {
    const paths = result.error.issues.map((i) => i.path.join('.') || '(options)');
    throw new UsageError(`Invalid options: ${[...new Set(paths)].join(', ')}`);
  }
  return result.data;
}

const count = (max: number) => z.coerce.number().int().min(1).max(max);
const uuidList = z
  .string()
  .transform((v) => v.split(',').map((t) => t.trim()))
  .pipe(z.array(z.uuid()).min(1));

const seedSchema = z.object({
  tenants: count(10_000).default(10),
  'tenant-ids': uuidList.optional(),
  days: count(3_650).default(90),
  docs: count(2_000_000_000).default(100_000),
  seed: z
    .string()
    .regex(/^[A-Za-z0-9._-]{1,64}$/)
    .default('1'),
  end: z.iso.datetime({ offset: true }).optional(),
  batch: count(10_000).default(1_000),
  concurrency: count(64).default(4),
});

async function seedCommand(argv: string[], io: LoadCliIo): Promise<number> {
  const values = argsOf(argv, Object.keys(seedSchema.shape));
  const choice = targetChoice(values);
  const o = parsed(seedSchema, values);
  const day = Math.floor(io.wallClock().getTime() / 86_400_000) * 86_400_000;
  const plan = {
    seed: o.seed,
    tenantIds: o['tenant-ids'] ?? seedTenantIds(o.seed, o.tenants),
    days: o.days,
    docs: o.docs,
    end: o.end === undefined ? new Date(day) : new Date(o.end),
  };
  const opened = await (io.openSearch ?? stores.openSearch)(choice, io.env);
  try {
    const result = await seedIndex(opened.search, plan, {
      batch: o.batch,
      concurrency: o.concurrency,
      onProgress: (n) => {
        if (n % 1_000_000 === 0) io.err(`written ${n} documents\n`);
      },
    });
    io.out(
      `seeded ${result.docs} documents for ${plan.tenantIds.length} tenants over ${plan.days} days ` +
        `(${result.batches} bulk writes, seed ${plan.seed})\n`,
    );
    return 0;
  } finally {
    await opened.close();
  }
}

// The `SENT` event of the deliver stage (`SENT_EVENT_CODE` in @spur/engine): the stage change to
// `sent` (SPEC-Q-840). A test checks the two stay equal.
export const SENT_EVENT = 'SENT';

export interface ReadRunOptions {
  /** The run's inbound files are those created in [from, to). */
  window: { from: string; to: string };
  /** How long after `to` its outbound files may still be created. Default 15 minutes. */
  drainMs?: number;
  /** How long an artifact is held for its children. Default 5 minutes. */
  horizonMs?: number;
  /** Width of one index read; the artifacts of a slice are sorted oldest first. Default 10 s. */
  sliceMs?: number;
}

/** The earliest `SENT` event of an artifact, paging through its events. */
async function sentEventAt(
  tracking: TrackingStore,
  tenantId: string,
  id: string,
): Promise<string | undefined> {
  let earliest: string | undefined;
  let cursor: string | undefined;
  do {
    const page = await tracking.listEvents(tenantId, id, {
      limit: 100,
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const e of page.items) {
      if (e.code === SENT_EVENT && (earliest === undefined || e.at < earliest)) earliest = e.at;
    }
    cursor = page.cursor;
  } while (cursor !== undefined);
  return earliest;
}

/**
 * Streams one run's window out of the index, a slice at a time and oldest first, into the lineage
 * (SPEC-Q-841): it holds a few minutes of compact records, never the whole window. Runs, events and
 * older parents come from the tracking store.
 */
export async function readRun(
  s: { search: SearchIndex; tracking: TrackingStore },
  tenantId: string,
  o: ReadRunOptions,
): Promise<Lineage> {
  const triggers = new Map<string, Run['trigger'] | undefined>();
  const builder = new LineageBuilder(
    {
      async trigger(runId) {
        if (triggers.has(runId)) return triggers.get(runId);
        const run = await s.tracking.getRun(tenantId, runId);
        // Bounded: a run per inbound file would otherwise grow with the window.
        if (triggers.size >= 50_000) triggers.clear();
        triggers.set(runId, run?.trigger);
        return run?.trigger;
      },
      sentAt: (id) => sentEventAt(s.tracking, tenantId, id),
      artifact: (id) => s.tracking.getArtifact(tenantId, id),
    },
    { window: o.window, horizonMs: o.horizonMs ?? 300_000 },
  );
  const sliceMs = o.sliceMs ?? 10_000;
  const end = Date.parse(o.window.to) + (o.drainMs ?? 900_000);
  for (let from = Date.parse(o.window.from); from < end; from += sliceMs) {
    const slice = {
      from: new Date(from).toISOString(),
      to: new Date(Math.min(end, from + sliceMs)).toISOString(),
      includeChunks: true,
    };
    const items: ArtifactIndexDoc[] = [];
    let after: string | undefined;
    do {
      const page = await s.search.query(tenantId, slice, {
        first: 500,
        ...(after === undefined ? {} : { after }),
      });
      items.push(...page.items);
      after = page.hasNextPage ? page.endCursor : undefined;
    } while (after !== undefined);
    // The index pages newest first; the lineage takes the oldest first.
    items.reverse();
    await builder.add(items);
  }
  return builder.finish();
}

// SPEC-Q-841: --steady-run and --burst-run are ISO 8601 intervals <from>/<to>, one per run.
const windowSchema = z
  .string()
  .transform((v) => v.split('/'))
  .pipe(z.tuple([z.iso.datetime({ offset: true }), z.iso.datetime({ offset: true })]));
const dlqSchema = z.record(z.string(), z.number().int().nonnegative());
const fileSizeSchema = z.array(
  z.object({
    channel: z.string(),
    size: z.enum(['cap', 'cap+1']),
    bytes: z.number(),
    outcome: z.string(),
  }),
);

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new UsageError(`Cannot read JSON from ${path}`);
  }
}

/** CPU, cores and memory of this machine; no host name. */
const thisMachine = () =>
  `${cpus()[0]?.model ?? 'unknown CPU'}, ${cpus().length} cores, ${Math.round(totalmem() / 2 ** 30)} GB`;

async function reportCommand(argv: string[], io: LoadCliIo): Promise<number> {
  const files = ['steady', 'burst', 'queries', 'index-lag', 'cold-start', 'dlq', 'file-size'];
  const values = argsOf(argv, [
    ...files,
    'steady-run',
    'burst-run',
    'drain',
    'tenant',
    'machine',
    'out',
  ]);
  const choice = targetChoice(values);
  const tenantId = parsed(z.uuid(), values.tenant);
  const windows = {
    steady:
      values['steady-run'] === undefined ? undefined : parsed(windowSchema, values['steady-run']),
    burst:
      values['burst-run'] === undefined ? undefined : parsed(windowSchema, values['burst-run']),
  };
  if (windows.steady === undefined && windows.burst === undefined) {
    throw new UsageError('report needs --steady-run <from>/<to>, --burst-run <from>/<to> or both');
  }
  const drainMs = parsed(count(86_400).default(900), values.drain) * 1000;
  const read = async <T>(flag: string, parse: (json: unknown, source: string) => T) => {
    const path = values[flag];
    if (typeof path !== 'string') return undefined;
    const json = await readJson(path);
    try {
      return parse(json, path);
    } catch (error) {
      if (error instanceof UsageError) throw error;
      throw new UsageError((error as Error).message);
    }
  };
  const load = {
    steady: await read('steady', parseIntakeSummary),
    burst: await read('burst', parseIntakeSummary),
    queries: await read('queries', parseQuerySummary),
  };
  const input: ReportInput = {
    target: choice.target,
    ...(choice.target === 'aws' ? { env: choice.env } : {}),
    machine: typeof values.machine === 'string' ? values.machine : thisMachine(),
    generatedAt: io.wallClock().toISOString(),
    load: Object.fromEntries(Object.entries(load).filter(([, v]) => v !== undefined)),
  };
  const lag = await read('index-lag', parseMetricExport);
  if (lag !== undefined) input.indexLagP99Seconds = lag;
  const cold = await read('cold-start', parseMetricExport);
  if (cold !== undefined) input.coldStartP95Ms = cold;
  const dlq = await read('dlq', (json) => parsed(dlqSchema, json));
  if (dlq !== undefined) input.dlq = dlq;
  const sizes = await read('file-size', (json) => parsed(fileSizeSchema, json));
  if (sizes !== undefined) input.fileSize = sizes;

  const opened = await (io.openStores ?? stores.openStores)(choice, io.env);
  try {
    const runs: { steady?: RunEvidence; burst?: RunEvidence } = {};
    for (const name of ['steady', 'burst'] as const) {
      const w = windows[name];
      if (w === undefined) continue;
      const window = { from: w[0], to: w[1] };
      runs[name] = { window, lineage: await readRun(opened, tenantId, { window, drainMs }) };
    }
    input.runs = runs;
  } finally {
    await opened.close();
  }
  const results = evaluate(input);
  const dir = typeof values.out === 'string' ? values.out : 'docs/benchmarks';
  await mkdir(dir, { recursive: true });
  const path = join(dir, reportFileName(input));
  await writeFile(path, renderReport(input, results));
  io.out(`${results.map((r) => `${r.id} ${r.verdict}`).join(', ')}\nwrote ${path}\n`);
  return results.some((r) => r.verdict === 'fail') ? 1 : 0;
}

/** Whether an outbound file sent after `inbound` came from it, following `parentIds` up. */
async function sentFrom(
  s: { search: SearchIndex; tracking: TrackingStore },
  tenantId: string,
  inbound: ArtifactIndexDoc,
  to: string,
): Promise<boolean> {
  const filter = {
    kind: 'file' as const,
    direction: 'out' as const,
    from: inbound.createdAt,
    to,
    stage: ['sent' as const],
    status: ['ok' as const],
  };
  // Every sent file since the inbound one, a page at a time: a busy tenant has more than a page.
  let after: string | undefined;
  do {
    const sent = await s.search.query(tenantId, filter, {
      first: 500,
      ...(after === undefined ? {} : { after }),
    });
    for (const out of sent.items) {
      let level = out.parentIds;
      for (let depth = 0; depth < 6 && level.length > 0; depth += 1) {
        if (level.includes(inbound.id)) return true;
        const parents = await Promise.all(level.map((id) => s.tracking.getArtifact(tenantId, id)));
        level = parents.flatMap((p) => p?.parentIds ?? []);
      }
    }
    after = sent.hasNextPage ? sent.endCursor : undefined;
  } while (after !== undefined);
  return false;
}

// SPEC-Q-843: a file over the cap leaves no artifact, so it is `refused` here.
/** What became of an inbound file: sent, its error code, refused (no artifact) or timeout. */
export async function observeFile(
  s: { search: SearchIndex; tracking: TrackingStore },
  tenantId: string,
  name: string,
  io: LoadCliIo,
  timeoutSeconds: number,
): Promise<string> {
  const now = io.wallClock().getTime();
  const window = {
    from: new Date(now - 86_400_000).toISOString(),
    to: new Date(now + 86_400_000).toISOString(),
  };
  const filter = { ...window, kind: 'file' as const, direction: 'in' as const, filename: name };
  let seen = false;
  for (let tries = Math.max(1, Math.ceil(timeoutSeconds * 2)); tries > 0; tries -= 1) {
    const page = await s.search.query(tenantId, filter, { first: 10 });
    const inbound = page.items.find((a) => a.filename === name);
    if (inbound !== undefined) {
      seen = true;
      if (inbound.status === 'error') return inbound.error?.code ?? 'error';
      if (await sentFrom(s, tenantId, inbound, window.to)) return 'sent';
    }
    await io.sleep(500);
  }
  return seen ? 'timeout' : 'refused';
}

const fileSizeOptions = z.object({
  tenant: z.uuid(),
  channel: z.enum(['folder', 's3', 'http']),
  cap: count(2 ** 31).default(50 * 1024 * 1024),
  timeout: count(3_600).default(120),
  seed: z
    .string()
    .regex(/^[A-Za-z0-9._-]{1,64}$/)
    .default('1'),
});

async function fileSizeCommand(argv: string[], io: LoadCliIo): Promise<number> {
  const names = [...Object.keys(fileSizeOptions.shape), 'folder', 'url', 'api-key', 'out'];
  const values = argsOf(argv, names, ['json']);
  const choice = targetChoice(values);
  const o = parsed(fileSizeOptions, values);
  let load: ReturnType<typeof parseLoadOptions>;
  try {
    load = parseLoadOptions({
      channel: o.channel,
      ...(values.folder === undefined ? {} : { folder: values.folder }),
      ...(values.url === undefined ? {} : { url: values.url }),
      ...(values['api-key'] === undefined ? {} : { apiKey: values['api-key'] }),
    });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  // main() always passes one.
  const target = await (io.openTarget as NonNullable<LoadCliIo['openTarget']>)(load);
  let results: FileSizeResult[];
  try {
    const opened = await (io.openStores ?? stores.openStores)(choice, io.env);
    try {
      results = await checkFileSize({
        channel: o.channel,
        cap: o.cap,
        seed: o.seed,
        target,
        observe: (name) => observeFile(opened, o.tenant, name, io, o.timeout),
      });
    } finally {
      await opened.close();
    }
  } finally {
    await target.close();
  }
  if (typeof values.out === 'string') await writeFile(values.out, JSON.stringify(results, null, 2));
  io.out(
    values.json === true
      ? `${JSON.stringify(results)}\n`
      : results.map((r) => `${r.channel} ${r.size} (${r.bytes} bytes): ${r.outcome}\n`).join(''),
  );
  const nfr06 = evaluate({
    target: choice.target,
    machine: '',
    generatedAt: '',
    fileSize: results,
  }).find((r) => r.id === 'NFR-06');
  return nfr06?.verdict === 'pass' ? 0 : 1;
}

const queryOptions = z.object({
  url: z.url(),
  'api-key': z.string().min(1),
  manifest: z.string().min(1),
  rate: z.coerce.number().positive().max(10_000).default(20),
  duration: z.coerce.number().positive().max(86_400).default(600),
  days: count(3_650).default(90),
  end: z.iso.datetime({ offset: true }).optional(),
  seed: z
    .string()
    .regex(/^[A-Za-z0-9._-]{1,64}$/)
    .default('1'),
  'max-in-flight': count(10_000).default(256),
  'list-op': z.string().regex(/^\w+$/).default(DEFAULT_OPERATIONS.list),
  'search-op': z.string().regex(/^\w+$/).default(DEFAULT_OPERATIONS.search),
  'stats-op': z.string().regex(/^\w+$/).default(DEFAULT_OPERATIONS.stats),
});
const manifestSchema = z.record(z.string(), z.string());

async function queriesCommand(argv: string[], io: LoadCliIo): Promise<number> {
  const values = argsOf(argv, [...Object.keys(queryOptions.shape), 'summary'], ['json']);
  const o = parsed(queryOptions, values);
  let documents: ReturnType<typeof documentIds>;
  try {
    documents = documentIds(parsed(manifestSchema, await readJson(o.manifest)), {
      list: o['list-op'],
      search: o['search-op'],
      stats: o['stats-op'],
    });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const end = o.end === undefined ? io.wallClock().getTime() : Date.parse(o.end);
  const window = {
    from: new Date(end - o.days * 86_400_000).toISOString(),
    to: new Date(end).toISOString(),
  };
  const summary = await runQueries(
    {
      url: o.url,
      apiKey: o['api-key'],
      documents,
      rate: o.rate,
      durationSeconds: o.duration,
      window,
      seed: o.seed,
      maxInFlight: o['max-in-flight'],
    },
    { fetch: io.fetch ?? fetch, now: io.now, sleep: io.sleep },
  );
  if (typeof values.summary === 'string') {
    await writeFile(values.summary, JSON.stringify(summary, null, 2));
  }
  const lines = Object.entries(summary.latencyMs).map(
    ([kind, l]) => `${kind}: ${l.count} queries, p50 ${l.p50} ms, p95 ${l.p95} ms, p99 ${l.p99} ms`,
  );
  io.out(
    values.json === true
      ? `${JSON.stringify(summary)}\n`
      : `${summary.requests} queries in ${summary.elapsedSeconds} s, ${summary.errors} failed\n${lines.join('\n')}\n`,
  );
  return summary.errors === 0 ? 0 : 1;
}

export const COMMANDS: Record<string, (argv: string[], io: LoadCliIo) => Promise<number>> = {
  'seed-index': seedCommand,
  report: reportCommand,
  'file-size': fileSizeCommand,
  queries: queriesCommand,
  chaos: chaosCommand,
};

/** Runs a staging command; 2 for a usage error or a refusal. */
export async function runCommand(name: string, argv: string[], io: LoadCliIo): Promise<number> {
  const command = COMMANDS[name] as (argv: string[], io: LoadCliIo) => Promise<number>;
  try {
    return await command(argv, io);
  } catch (error) {
    const code = String((error as { code?: unknown }).code);
    if (
      error instanceof UsageError ||
      error instanceof stores.RefusedTarget ||
      code.startsWith('ERR_PARSE_ARGS')
    ) {
      io.err(`${(error as Error).message}\n${COMMANDS_USAGE}`);
      return 2;
    }
    throw error;
  }
}
