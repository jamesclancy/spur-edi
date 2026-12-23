// Shared by the translate tests: compiled mappings, a world whose snapshot has rules for them, and
// helpers to run a file through the process job and read what it left.
import { readFileSync } from 'node:fs';
import type { Editype } from '@spur/domain';
import type { Node } from '@spur/edi-core';
import type {
  Artifact,
  CompiledConfig,
  CompiledMappingBundle,
  CompiledTranslationRule,
  ScriptResult,
  ScriptRuntime,
} from '@spur/ports';
import { compileMapping } from '@spur/script-runtime';
import {
  createProcessStage,
  createQueueHandler,
  createTranslateStep,
  type EngineDeps,
  type TranslateOptions,
} from '../../src/index.ts';
import { jobFor, received, TENANT, type World } from '../framework/support.ts';
import { artifact, documentsOf, parseWorld, receive, type Setup } from '../parse/support.ts';

export const sampleSource = (name: string): string =>
  readFileSync(
    new URL(`../../../test-fixtures/mappings/samples/${name}/mapping.ts`, import.meta.url),
    'utf8',
  );

interface Type {
  editype: Editype;
  messageType: string;
}
const ORDERS: Type = { editype: 'edifact', messageType: 'ORDERS_D96A' };
const JSON_ORDER: Type = { editype: 'json', messageType: 'acme_order_v1' };

/** An ORDERS to JSON mapping with this body. `order(po)` makes a valid output document. */
export const mappingSource = (
  body: string,
): string => `import { defineMapping } from '@spur/mapping-sdk';
export default defineMapping({
  from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const po = inn.require('BGM', '1004');
    const order = (orderNumber: string) => {
      const out = ctx.newDoc();
      out.set('header', { orderNumber, orderDate: '2026-12-21' });
      return out;
    };
${body}
  },
});
`;

export async function bundle(
  source: string,
  { id = 'm1', from = ORDERS, to = JSON_ORDER } = {},
): Promise<CompiledMappingBundle> {
  const compiled = await compileMapping({ entry: { path: 'mapping.ts', source } });
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
  const { compiledJs, sourceMap, sdkVersion, sourceHash } = compiled;
  return {
    mappingId: id,
    mappingVersionId: `${id}-v3`,
    code: id,
    version: 3,
    fromEditype: from.editype,
    fromMessageType: from.messageType,
    toEditype: to.editype,
    toMessageType: to.messageType,
    compiledJs,
    sourceMap,
    sdkVersion,
    sourceHash,
  };
}

export const ruleFor = (
  b: CompiledMappingBundle,
  over: Partial<CompiledTranslationRule> = {},
): CompiledTranslationRule => ({
  id: `rule-${b.mappingId}`,
  fromEditype: b.fromEditype,
  fromMessageType: b.fromMessageType,
  alt: '',
  mappingId: b.mappingId,
  mappingVersionId: b.mappingVersionId,
  priority: 0,
  ...over,
});

export async function publish(world: World, over: Partial<CompiledConfig>): Promise<void> {
  const config = await world.adapters.configSnapshots.current(TENANT);
  await world.adapters.configSnapshots.publish(TENANT, { ...config, ...over });
}

/** A world where one rule sends every ORDERS (or `setup.leg` type) to `mapping`. */
export async function translateWorld(
  mapping: CompiledMappingBundle,
  setup: Setup = {},
  over: Partial<CompiledConfig> = {},
): Promise<World> {
  const world = await parseWorld(setup);
  await publish(world, {
    mappingBundles: [mapping],
    translationRules: [ruleFor(mapping)],
    ...over,
  });
  return world;
}

export const bodyWorld = async (body: string): Promise<World> =>
  translateWorld(await bundle(mappingSource(body)));

export interface RunOptions extends TranslateOptions {
  deps?: EngineDeps;
  receiveCount?: number;
}

export function runJob(world: World, id: string, options: RunOptions = {}): Promise<string[]> {
  const { deps = world.deps, receiveCount, ...translate } = options;
  const stage = createProcessStage([createTranslateStep(translate)]);
  return createQueueHandler('process', [stage], deps)([received(jobFor(id), receiveCount)]);
}

export interface Translated {
  failed: string[];
  file: Artifact;
  documents: Artifact[];
  /** Outputs of each document, in index order of its ids' creation. */
  outputs: Artifact[][];
}

export async function readJob(
  world: World,
  id: string,
  failed: string[] = [],
): Promise<Translated> {
  const documents = await documentsOf(world, id);
  const outputs = [];
  for (const d of documents) {
    const found = await documentsOf(world, d.id);
    outputs.push(found.sort((a, b) => (a.tree?.offset ?? 0) - (b.tree?.offset ?? 0)));
  }
  return { failed, file: await artifact(world, id), documents, outputs };
}

export async function translate(
  world: World,
  input: string,
  options?: RunOptions,
): Promise<Translated> {
  const { id } = await receive(world, input);
  return readJob(world, id, await runJob(world, id, options));
}

/** `orderNumber` of a JSON order tree. */
export const orderNumber = (tree: Node): unknown =>
  tree.c?.find((n) => n.rec === 'header')?.f.orderNumber;

/** A runtime without a sandbox, for tests of what surrounds the runs. Counts its sessions. */
export function stubRuntime(run: (artifactId: string) => Partial<ScriptResult>) {
  const sessions = { opened: 0, closed: 0 };
  const runtime: ScriptRuntime = {
    async open() {
      sessions.opened += 1;
      return {
        run: async (_bundle, { artifactId }) => ({
          outcome: { kind: 'ok' },
          outputs: [],
          emitted: [],
          chained: [],
          logs: [],
          sideEffects: { counters: [], state: [] },
          ...run(artifactId),
        }),
        close: async () => {
          sessions.closed += 1;
        },
      };
    },
  };
  return { runtime, sessions };
}

export const withScripts = (world: World, scripts: ScriptRuntime): EngineDeps => ({
  ...world.deps,
  adapters: { ...world.adapters, scripts },
});

export const jsonOrder = (orderNumber: string) => ({
  ...JSON_ORDER,
  tree: {
    rec: 'acme_order_v1',
    f: {},
    c: [{ rec: 'header', f: { orderNumber, orderDate: '2026-12-21' } }],
  },
});
