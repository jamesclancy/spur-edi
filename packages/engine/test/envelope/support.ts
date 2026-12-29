// Shared by the envelope tests: a world with outbound legs and envelope profiles, a mapping whose
// output each test chooses, and helpers to run the process job and read the outbound files.
import {
  asDocumentJob,
  type CompleteEnvelopeSettings,
  type DocumentJob,
  type JobMessage,
} from '@spur/domain';
import type { Node } from '@spur/edi-core';
import type {
  Artifact,
  CompiledConfig,
  CompiledEnvelopeProfile,
  CompiledMappingBundle,
  CompiledOutboundLeg,
  ScriptOutputDocument,
  ScriptRuntime,
  ScriptSession,
} from '@spur/ports';
import { compileMapping, createQuickJsRuntime } from '@spur/script-runtime';
import {
  createEnvelopeStep,
  createProcessStage,
  createQueueHandler,
  createTranslateStep,
  type EngineDeps,
} from '../../src/index.ts';
import {
  jobFor,
  onProcess,
  readObject,
  received,
  TENANT,
  type World,
} from '../framework/support.ts';
import {
  ALL_GRAMMARS,
  documentsOf,
  grammarRow,
  interchange,
  ordersMessage,
  receive,
  X12_SET,
} from '../parse/support.ts';
import {
  bundle,
  jsonOrder,
  mappingSource,
  publish,
  stubRuntime,
  translateWorld,
  withScripts,
} from '../translate/support.ts';

export const OUT_CHANNEL = '01900000-0000-7000-8000-0000000000c2';

/** The invented transaction set under a set id whose GS01 the spec names. */
export const DEMO_850: typeof X12_SET = {
  ...X12_SET,
  messageType: 'DEMO_850',
  syntax: { ...X12_SET.syntax, transactionSetId: '850' },
};

export const outLeg = (over: Partial<CompiledOutboundLeg> = {}): CompiledOutboundLeg => ({
  id: 'out',
  channelId: OUT_CHANNEL,
  mergePolicy: { kind: 'none' },
  seq: 1,
  ...over,
});

type X12Settings = Extract<CompleteEnvelopeSettings, { editype: 'x12' }>;
type EdifactSettings = Extract<CompleteEnvelopeSettings, { editype: 'edifact' }>;

export const X12_SETTINGS: X12Settings = {
  editype: 'x12',
  authorizationQualifier: '00',
  authorizationInformation: 'NONE',
  securityQualifier: '00',
  securityInformation: 'NONE',
  senderQualifier: 'ZZ',
  senderId: 'SPUR',
  receiverQualifier: 'ZZ',
  receiverId: 'DEMOBUYER',
  repetitionSeparator: '^',
  version: '00501',
  acknowledgementRequested: true,
  separators: { element: '*', component: ':', segment: '~' },
  applicationSenderCode: 'SPURAPP',
  applicationReceiverCode: 'BUYERAPP',
  gsVersion: '005010',
};

export const EDIFACT_SETTINGS: EdifactSettings = {
  editype: 'edifact',
  unaEmission: 'when-non-default',
  syntaxIdentifier: 'UNOC',
  syntaxVersion: '3',
  sender: { id: 'SPUR', qualifier: 'ZZ' },
  recipient: { id: 'DEMOBUYER', qualifier: 'ZZ' },
  testIndicator: false,
};

export const profile = (
  id: string,
  settings: CompiledEnvelopeProfile['settings'],
  partnerId?: string,
): CompiledEnvelopeProfile => ({
  id,
  editype: settings.editype,
  settings,
  ...(partnerId === undefined ? {} : { partnerId }),
});

/** A `DEMO_850` document, with numbers the envelope step must replace. */
export const x12Order = (orderNumber = 'PO-1', set = '850'): ScriptOutputDocument => ({
  editype: 'x12',
  messageType: DEMO_850.messageType,
  tree: {
    rec: DEMO_850.messageType,
    f: {},
    c: [
      { rec: 'ST', f: { ST01: set, ST02: '9999' } },
      { rec: 'ZHD', f: { ZHD01: orderNumber, ZHD02: '20261221' } },
      { rec: 'ZTT', f: { ZTT01: '1' } },
      { rec: 'SE', f: { SE01: '1', SE02: '9999' } },
    ],
  },
});

export const edifactTree = (type = 'ORDERS'): Node => ({
  rec: 'ORDERS_D96A',
  f: {},
  c: [
    {
      rec: 'UNH',
      f: { '0062': 'X', S009: { '0065': type, '0052': 'D', '0054': '96A', '0051': 'UN' } },
    },
    { rec: 'BGM', f: { C002: { '1001': '220' }, '1004': 'PO-1', '1225': '9' } },
    { rec: 'UNT', f: { '0074': '1', '0062': 'X' } },
  ],
});

export const edifactOrder = (): ScriptOutputDocument => ({
  editype: 'edifact',
  messageType: 'ORDERS_D96A',
  tree: edifactTree(),
});

export async function outboundWorld(
  outputs: ScriptOutputDocument[] = [jsonOrder('PO-1')],
  { legs = [outLeg()], ...over }: Partial<CompiledConfig> & { legs?: CompiledOutboundLeg[] } = {},
): Promise<World> {
  const world = await translateWorld(await bundle(mappingSource('')), {
    grammars: [...ALL_GRAMMARS, DEMO_850].map((g) => grammarRow(g)),
  });
  const { routes } = await world.adapters.configSnapshots.current(TENANT);
  await publish(world, {
    routes: routes.map((r) => ({ ...r, outbound: legs })),
    envelopeProfiles: [profile('p-edifact', EDIFACT_SETTINGS), profile('p-x12', X12_SETTINGS)],
    ...over,
  });
  const { runtime } = stubRuntime(() => ({ outputs }));
  const deps = withScripts(world, runtime);
  return { ...world, deps, adapters: { ...world.adapters, scripts: runtime } };
}

/** An inbound ORDERS file; UNB 0035 is set for a test file. */
export const ordersFile = (test = false, ref = '1'): string => {
  const text = interchange([ordersMessage(ref)]);
  return test ? text.replace("+IC1'UNH", "+IC1++++++1'UNH") : text;
};

export function processJob(
  world: World,
  id: string,
  deps: EngineDeps = world.deps,
  receiveCount = 1,
): Promise<string[]> {
  const stage = createProcessStage([createTranslateStep(), createEnvelopeStep()]);
  return createQueueHandler('process', [stage], deps)([received(jobFor(id), receiveCount)]);
}

export interface Outbound {
  failed: string[];
  /** The translated documents. */
  documents: Artifact[];
  /** Their files. */
  files: Artifact[];
  /** Content of each file. */
  contents: string[];
}

export async function readOutbound(
  world: World,
  id: string,
  failed: string[] = [],
): Promise<Outbound> {
  const documents: Artifact[] = [];
  const files: Artifact[] = [];
  for (const parsed of await documentsOf(world, id)) {
    for (const document of await documentsOf(world, parsed.id)) {
      documents.push(document);
      files.push(...(await documentsOf(world, document.id)));
    }
  }
  const contents = [];
  for (const { blob } of files) contents.push(await readObject(world, blob?.key ?? ''));
  return { failed, documents, files, contents };
}

export async function send(world: World, input = ordersFile()): Promise<Outbound> {
  const { id } = await receive(world, input);
  return readOutbound(world, id, await processJob(world, id));
}

/** Takes every deliver job that is waiting. */
export async function deliverJobs(world: World): Promise<DocumentJob[]> {
  const jobs: DocumentJob[] = [];
  const handlers = onProcess(async () => []);
  const deliver = async (batch: { job: JobMessage }[]) => {
    jobs.push(...batch.map((m) => asDocumentJob(m.job)));
    return [];
  };
  while ((await world.adapters.queue.pump({ ...handlers, deliver })) > 0);
  return jobs;
}

/** WP-320: the channel of the first leg of `euLegs`. */
export const EU_CHANNEL = '01900000-0000-7000-8000-0000000000c5';

/** A route filter hook with this body (CR-030 `RouteFilterHook`). */
export const filterSource = (
  body: string,
): string => `import { defineHook } from '@spur/mapping-sdk';
export default defineHook({
  kind: 'routeFilter',
  matches(doc, ctx) {
${body}
  },
});
`;

/** Compiles a route filter hook into the snapshot bundle of mapping `code`. */
export async function filterBundle(code: string, body: string): Promise<CompiledMappingBundle> {
  const compiled = await compileMapping({
    entry: { path: 'mapping.ts', source: filterSource(body) },
  });
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
  const { compiledJs, sourceMap, sdkVersion, sourceHash } = compiled;
  return {
    mappingId: `${code}-id`,
    mappingVersionId: `${code}-v1`,
    code,
    version: 1,
    fromEditype: 'edifact',
    fromMessageType: 'ORDERS_D96A',
    toEditype: 'edifact',
    toMessageType: 'ORDERS_D96A',
    compiledJs,
    sourceMap,
    sdkVersion,
    sourceHash,
  };
}

/** WP-320 AC1: a route filter hook that takes documents whose BGM 1004 starts with `EU`. */
export const ONLY_EU = "return (doc.value('BGM', '1004') ?? '').startsWith('EU');";

/** WP-320 AC1: leg 1 on the EU channel, leg 2 on the default one, both matching everything. */
export const euLegs = (over: Partial<CompiledOutboundLeg> = {}): CompiledOutboundLeg[] => [
  outLeg({ id: 'eu', seq: 1, channelId: EU_CHANNEL, ...over }),
  outLeg({ id: 'rest', seq: 2 }),
];

/** An envelope override hook module whose `fields(doc, ctx)` has this body (CR-030). */
export const overrideSource = (
  body: string,
): string => `import { defineHook } from '@spur/mapping-sdk';
export default defineHook({
  kind: 'envelopeOverride',
  fields(doc, ctx) {
${body}
  },
});
`;

/** Compiles an override hook into the snapshot bundle of mapping `code` (WP-321). */
export const overrideBundle = (code: string, body: string): Promise<CompiledMappingBundle> =>
  bundle(overrideSource(body), { id: code });

/** Hook sessions: script sessions that ran a hook, opened and closed (WP-714 AC4). */
export interface HookSessions {
  opened: number;
  closed: number;
}

/** What `withHookRuntime` adds to a world. */
export interface HookCounts {
  hookRuns: () => number;
  hookSessions: () => HookSessions;
}

/**
 * The world with its stubbed mapping runtime kept for mappings and a real QuickJS runtime for hook
 * bundles, so that a hook's source runs as it would in production. It counts hook runs, and the
 * sessions that ran a hook as they are opened and closed.
 */
export function withHookRuntime(world: World): World & HookCounts {
  const real = createQuickJsRuntime();
  const stub = world.adapters.scripts;
  let runs = 0;
  const sessions: HookSessions = { opened: 0, closed: 0 };
  const scripts: ScriptRuntime = {
    async open(limits) {
      const mappings = await stub.open(limits);
      let hooks: Promise<ScriptSession> | undefined;
      return {
        async run(script, input, host) {
          if (script.kind !== 'hook') return mappings.run(script, input, host);
          runs += 1;
          if (hooks === undefined) {
            sessions.opened += 1;
            hooks = real.open(limits);
          }
          return (await hooks).run(script, input, host);
        },
        async close() {
          await mappings.close();
          if (hooks === undefined) return;
          sessions.closed += 1;
          await (await hooks).close();
        },
      };
    },
  };
  const adapters = { ...world.adapters, scripts };
  return {
    ...world,
    adapters,
    deps: { ...world.deps, adapters },
    hookRuns: () => runs,
    hookSessions: () => ({ ...sessions }),
  };
}

/**
 * A world whose mapping writes `outputs` and whose snapshot has these hooks and settings; code lists
 * are added to those of the world.
 */
export async function hookWorld(
  outputs: ScriptOutputDocument[],
  hooks: CompiledMappingBundle[],
  over: Partial<CompiledConfig> & { legs?: CompiledOutboundLeg[] } = {},
): Promise<World & HookCounts> {
  const { codeLists = [], ...rest } = over;
  const world = await outboundWorld(outputs, rest);
  const config = await world.adapters.configSnapshots.current(TENANT);
  await publish(world, {
    mappingBundles: [...config.mappingBundles, ...hooks],
    codeLists: [...config.codeLists, ...codeLists],
  });
  return withHookRuntime(world);
}
