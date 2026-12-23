// One measured process (WP-207, Q-229): compiles the scenario mappings once, opens one session,
// and for each scenario runs `warmup` documents and then measures `iterations` warm `session.run`
// calls, with the parsed input tree passed in and the outputs returned. It also times the host
// work around a run (parsing the EDIFACT input, serialising the JSON output). The runner starts it
// in a child process under the memory cap; the resident set is checked after every run.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { getHeapStatistics } from 'node:v8';
import { createCodecRegistry, type Node, serializeDocument } from '@spur/edi-core';
import { grammarSource, loadGrammar, parseGrammar } from '@spur/grammar';
import type {
  ScriptBundle,
  ScriptHost,
  ScriptInput,
  ScriptLimits,
  ScriptRuntime,
} from '@spur/ports';
import { compileMapping, createQuickJsRuntime } from '@spur/script-runtime';
import { parseDocuments } from '@spur/script-runtime/test-bench';
import { generateOrders } from './generate.ts';
import { type ScenarioName, scenarioSources } from './mappings.ts';
import { type BenchConfig, type ChildResult, SCENARIOS } from './schema.ts';
import { stats } from './stats.ts';

const MIB = 1024 * 1024;
const require = createRequire(import.meta.url);
const pack = (path: string) => readFileSync(require.resolve(`@spur/grammar-packs/${path}`), 'utf8');

/** REQ-SCR-003 defaults: the limits a translate job runs with. */
export const BENCH_LIMITS: ScriptLimits = {
  memoryBytes: 64 * MIB,
  cpuMillis: 5_000,
  stackBytes: MIB,
  maxOutputDocuments: 10_000,
  maxChainDepth: 5,
  maxStateWrites: 1_000,
};

/** A script host with no data: the example reads no code lists, counters or state. */
const HOST: ScriptHost = {
  codes: { lookup: () => null, reverse: () => null },
  counters: { read: async () => null, allocation: async () => null },
  state: { get: async () => null },
  now: () => '2026-12-22T10:30:00.000Z',
  log: () => {},
};

const grammars = grammarSource([
  parseGrammar(pack('samples/edifact/ORDERS_D96A.sample.yaml'), 'yaml'),
  parseGrammar(pack('samples/json/acme_order_v1.sample.json'), 'json'),
]);

async function bundle(source: string): Promise<ScriptBundle> {
  const compiled = await compileMapping({ entry: { path: 'mapping.ts', source } });
  if (!compiled.ok)
    throw new Error(`The benchmark mapping does not compile: ${compiled.diagnostics[0]?.message}`);
  return {
    kind: 'mapping',
    mappingVersionId: '0190a000-0000-7000-8000-000000000207',
    compiledJs: compiled.compiledJs,
    sourceMap: compiled.sourceMap,
    sdkVersion: compiled.sdkVersion,
    sourceHash: compiled.sourceHash,
  };
}

const input = (tree: Node): ScriptInput => ({
  artifactId: '0190a000-0000-7000-8000-0000000002a7',
  document: { editype: 'edifact', messageType: 'ORDERS_D96A', tree },
  context: {
    route: { code: 'BENCH' },
    partners: {
      from: { code: 'BUYER', name: 'Buyer', attributes: {} },
      to: { code: 'SUPPLIER', name: 'Supplier', attributes: {} },
    },
    envelope: { test: false },
  },
  chainDepth: 0,
  randomSeed: 'script-bench',
});

/** Measures `config` in this process. */
export async function measure(
  config: BenchConfig,
  runtime: ScriptRuntime = createQuickJsRuntime(),
): Promise<ChildResult> {
  const capBytes = config.memoryCapMiB * MIB;
  let peakRssBytes = 0;
  const sample = () => {
    const rss = process.memoryUsage().rss;
    peakRssBytes = Math.max(peakRssBytes, rss);
    if (rss > capBytes) {
      throw new Error(`The benchmark passed its memory cap of ${config.memoryCapMiB} MiB`);
    }
  };

  const registry = createCodecRegistry();
  const orders = loadGrammar({ editype: 'edifact', messageType: 'ORDERS_D96A' }, grammars).compiled;
  const acme = loadGrammar({ editype: 'json', messageType: 'acme_order_v1' }, grammars).compiled;
  const parse = (text: string): Node => {
    const parsed = parseDocuments(new TextEncoder().encode(text), orders, { registry });
    const errors = parsed.issues.filter((i) => i.severity === 'error');
    if (errors.length > 0 || parsed.trees.length !== 1) {
      throw new Error(`The generated order does not parse: ${errors[0]?.message}`);
    }
    return parsed.trees[0] as Node;
  };
  const text = generateOrders(config.seed, config.lines);
  const full = parse(text);
  const small = parse(generateOrders(config.seed, 1));

  const sources = scenarioSources(config.lines);
  const compileStarted = performance.now();
  const section10 = await bundle(sources.section10);
  const compileMs = performance.now() - compileStarted;
  const bundles: Record<ScenarioName, ScriptBundle> = {
    fixed: await bundle(sources.fixed),
    input: await bundle(sources.input),
    reads: await bundle(sources.reads),
    writes: await bundle(sources.writes),
    section10,
  };

  const openStarted = performance.now();
  const session = await runtime.open(BENCH_LIMITS);
  const openMs = performance.now() - openStarted;
  const scenarios = {} as ChildResult['scenarios'];
  let output: Node | undefined;
  try {
    for (const name of SCENARIOS) {
      const doc = input(name === 'fixed' ? small : full);
      const times: number[] = [];
      for (let i = 0; i < config.warmup + config.iterations; i++) {
        const started = performance.now();
        const result = await session.run(bundles[name], doc, HOST);
        const ms = performance.now() - started;
        if (result.outcome.kind !== 'ok') {
          throw new Error(`Scenario ${name} did not map: ${JSON.stringify(result.outcome)}`);
        }
        if (i >= config.warmup) times.push(ms);
        if (name === 'section10') output = result.outputs[0]?.tree as Node;
        sample();
      }
      scenarios[name] = stats(times);
    }
  } finally {
    await session.close();
  }

  const parseTimes: number[] = [];
  const serialiseTimes: number[] = [];
  let outputBytes = 0;
  for (let i = 0; i < config.warmup + config.iterations; i++) {
    let started = performance.now();
    parse(text);
    const parseMs = performance.now() - started;
    started = performance.now();
    outputBytes = serializeDocument(output as Node, acme, { registry }).bytes.length;
    const serialiseMs = performance.now() - started;
    if (i >= config.warmup) {
      parseTimes.push(parseMs);
      serialiseTimes.push(serialiseMs);
    }
    sample();
  }

  return {
    openMs: Math.round(openMs * 100) / 100,
    compileMs: Math.round(compileMs * 100) / 100,
    scenarios,
    host: { parse: stats(parseTimes), serialise: stats(serialiseTimes) },
    inputBytes: Buffer.byteLength(text),
    outputBytes,
    peakRssBytes,
    heapLimitMiB: Math.round(getHeapStatistics().heap_size_limit / MIB),
  };
}
