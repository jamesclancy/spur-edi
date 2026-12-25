// A memory world with one outbound channel, and helpers to run its deliver queue over time.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OutboundChannelAdapter } from '@spur/channels';
import type {
  Artifact,
  CompiledChannel,
  CompiledMappingBundle,
  CompiledPartner,
  NewArtifact,
} from '@spur/ports';
import { compileMapping } from '@spur/script-runtime';
import { onTestFinished } from 'vitest';
import { z } from 'zod';
import { createEngineHandlers, type EngineDeps } from '../../src/index.ts';
import { createWorld, jobFor, RUN, TENANT, type World } from '../framework/support.ts';

export const FILE = '01900000-0000-7000-8000-0000000000f1';
export const CHANNEL = '01900000-0000-7000-8000-0000000000c1';
export const PARTNER = '01900000-0000-7000-8000-0000000000a1';
export const BODY = 'ISA*00*~GS*PO~';
export const OUT_KEY = `t/${TENANT}/out/2026/12/23/${FILE}`;

export function channel(over: Partial<CompiledChannel> = {}): CompiledChannel {
  return {
    id: CHANNEL,
    code: 'OUT',
    name: 'Outbound',
    direction: 'out',
    type: 'localdir',
    settings: {},
    timezone: 'UTC',
    archive: false,
    ...over,
  };
}

export function partner(over: Partial<CompiledPartner> = {}): CompiledPartner {
  return {
    id: PARTNER,
    code: 'BIGBOX',
    name: 'BigBox',
    isSelf: false,
    ackSlaMinutes: 120,
    attributes: {},
    identifiers: [],
    groupIds: [],
    ...over,
  };
}

export async function deliverWorld(
  over: Partial<CompiledChannel> = {},
  partners: CompiledPartner[] = [],
): Promise<World> {
  return createWorld({ channels: [channel(over)], partners });
}

/**
 * An outbound file at `enveloped` with its bytes stored, and its deliver job sent. With `parentId`
 * it is written as that artifact's child, as a merged output is of its batch file.
 */
export async function enveloped(
  world: World,
  over: Partial<NewArtifact> = {},
  parentId?: string,
): Promise<void> {
  const { blobs, tracking } = world.adapters;
  await blobs.put(OUT_KEY, Buffer.from(BODY), {
    tenantId: TENANT,
    artifactId: FILE,
    contentType: 'application/edi-x12',
  });
  const created: NewArtifact = {
    id: FILE,
    kind: 'file',
    direction: 'out',
    stage: 'enveloped',
    runId: RUN,
    editype: 'x12',
    messageType: '850',
    controlRef: '000000017',
    toPartnerId: PARTNER,
    channelId: CHANNEL,
    blob: { key: OUT_KEY },
    ...over,
  };
  if (parentId === undefined) await tracking.createArtifact(TENANT, created);
  else await tracking.writeChildren(TENANT, parentId, [created]);
  await sendJob(world);
}

export const sendJob = (world: World): Promise<void> =>
  world.adapters.queue.send('deliver', [jobFor(FILE, { stage: 'enveloped' })]);

/** Delivers what is due now. */
export async function pump(world: World, deps: EngineDeps = world.deps): Promise<void> {
  const handlers = createEngineHandlers(deps);
  while ((await world.adapters.queue.pump(handlers)) > 0);
}

/** Runs the queue minute by minute. */
export async function runMinutes(world: World, minutes: number): Promise<void> {
  await pump(world);
  for (let i = 0; i < minutes; i++) {
    world.adapters.clock.advanceSeconds(60);
    await pump(world);
  }
}

export async function file(world: World): Promise<Artifact> {
  const found = await world.adapters.tracking.getArtifact(TENANT, FILE);
  if (found === null) throw new Error('missing file');
  return found;
}

export async function tempFolder(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), 'spur-deliver-'));
  onTestFinished(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

/** An outbound type `scripted` whose sends do what `send` says; records names and minutes. */
export function scripted(
  world: World,
  send: (attempt: number, secrets: Record<string, string>) => void,
): { names: string[]; minutes: number[] } {
  const start = world.adapters.clock.now().getTime();
  const seen = { names: [] as string[], minutes: [] as number[] };
  const adapter: OutboundChannelAdapter<Record<string, never>> = {
    type: 'scripted',
    settings: z.strictObject({}),
    secretFields: [{ name: 'password', required: false }],
    supportsRename: false,
    async send({ clock }, { filename, size }, _settings, secrets) {
      seen.names.push(filename);
      seen.minutes.push((clock.now().getTime() - start) / 60_000);
      send(seen.names.length, secrets);
      return {
        remoteName: filename,
        bytes: size,
        startedAt: clock.now(),
        completedAt: clock.now(),
      };
    },
    test: async () => ({ ok: true, latencyMs: null, errorCode: null, message: null }),
  };
  world.deps.channels.registerOutbound(adapter);
  return seen;
}

/** A filename hook module whose `filename(file, ctx)` has this body. */
export const hookSource = (body: string): string => `import { defineHook } from '@spur/mapping-sdk';
export default defineHook({
  kind: 'outboundFilename',
  filename(file, ctx) {
${body}
  },
});
`;

/** Compiles a hook with the WP-201 compiler into the snapshot bundle of mapping `code`. */
export async function hookBundle(
  code: string,
  body: string,
  version = 1,
): Promise<CompiledMappingBundle> {
  const compiled = await compileMapping({
    entry: { path: 'mapping.ts', source: hookSource(body) },
  });
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
  const { compiledJs, sourceMap, sdkVersion, sourceHash } = compiled;
  return {
    mappingId: `${code}-id`,
    mappingVersionId: `${code}-v${version}`,
    code,
    version,
    fromEditype: 'x12',
    fromMessageType: '850',
    toEditype: 'x12',
    toMessageType: '850',
    compiledJs,
    sourceMap,
    sdkVersion,
    sourceHash,
  };
}
