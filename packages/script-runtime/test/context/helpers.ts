import type {
  CompiledCodeList,
  ScriptBundle,
  ScriptHost,
  ScriptInput,
  ScriptResult,
  ScriptSession,
  TrackingStore,
} from '@spur/ports';
import { DEFAULT_SCRIPT_LIMITS, hook, hookInput, mapping, scriptInput } from '@spur/ports/contract';
// adapters-local depends on this package, so its memory store is imported from source (a package
// dependency would be a cycle), as edi-core does with test-fixtures.
import { TestClock } from '../../../adapters-local/src/clock.ts';
import { createMemoryTrackingStore } from '../../../adapters-local/src/tracking-memory.ts';
import { createScriptHost, type ScriptHostLogger } from '../../src/host.ts';
import { createQuickJsRuntime } from '../../src/index.ts';
import { compileBundle } from '../sandbox-helpers.ts';

export const TENANT = '0190a000-0000-7000-8000-0000000004f0';
export const ARTIFACT = '0190a000-0000-7000-8000-0000000004a1';
export const RUN_AT = '2026-12-22T10:30:00.000Z';

/** The `uom` code list of the section 10 example's snapshot: UN/ECE rec 20 to X12 and a name. */
export const UOM: CompiledCodeList = {
  id: '0190a000-0000-7000-8000-0000000004c1',
  code: 'uom',
  name: 'Units of measure',
  columns: ['x12', 'name'],
  entries: {
    PCE: { x12: 'EA', name: 'Piece' },
    KGM: { x12: 'KG', name: 'Kilogram' },
    EA: { name: 'Each' },
  },
};

export interface LogLine {
  level: 'info' | 'warn';
  message: string;
  data?: Record<string, unknown>;
}

/** A structured logger that keeps what it is given. */
export function recordingLogger(): ScriptHostLogger & { lines: LogLine[] } {
  const lines: LogLine[] = [];
  return {
    lines,
    info: (message, data) => lines.push({ level: 'info', message, ...(data ? { data } : {}) }),
    warn: (message, data) => lines.push({ level: 'warn', message, ...(data ? { data } : {}) }),
  };
}

/** A memory tracking store, a test clock and a logger, with a host factory per artifact. */
export function contextEnv(codeLists: CompiledCodeList[] = [UOM]) {
  const clock = new TestClock(RUN_AT);
  const tracking: TrackingStore = createMemoryTrackingStore({ clock });
  const logger = recordingLogger();
  const host = (
    artifactId = ARTIFACT,
    store: Parameters<typeof createScriptHost>[0]['tracking'] = tracking,
  ): ScriptHost =>
    createScriptHost({
      tenantId: TENANT,
      artifactId,
      config: { codeLists },
      tracking: store,
      clock,
      logger,
    });
  return { clock, tracking, logger, host };
}

/** One session per test file, opened lazily and closed by `closeSession`. */
let session: ScriptSession | undefined;
export async function sharedSession(): Promise<ScriptSession> {
  session ??= await createQuickJsRuntime().open(DEFAULT_SCRIPT_LIMITS);
  return session;
}
export async function closeSession(): Promise<void> {
  await session?.close();
  session = undefined;
}

const bundles = new Map<string, Promise<ScriptBundle>>();

/** Runs a `map` body (see `mapping` in @spur/ports/contract) for an artifact on a host. */
export async function runBody(
  body: string,
  host: ScriptHost,
  options: { artifactId?: string; kind?: ScriptBundle['kind']; input?: Partial<ScriptInput> } = {},
): Promise<ScriptResult> {
  const kind = options.kind ?? 'mapping';
  const source = mapping(body);
  const id = `${kind}\u0000${source}`;
  let bundle = bundles.get(id);
  if (bundle === undefined) {
    bundle = compileBundle(source, kind);
    bundles.set(id, bundle);
  }
  const input = scriptInput({ artifactId: options.artifactId ?? ARTIFACT, ...options.input });
  return (await sharedSession()).run(await bundle, input, host);
}

/**
 * Runs an `envelopeOverride` hook body (see `hook` in @spur/ports/contract; `doc` and `ctx` in
 * scope) for an artifact on a host (CR-030).
 */
export async function runHookBody(body: string, host: ScriptHost): Promise<ScriptResult> {
  const id = `hook\u0000${body}`;
  let bundle = bundles.get(id);
  if (bundle === undefined) {
    bundle = compileBundle(hook('envelopeOverride', body), 'hook');
    bundles.set(id, bundle);
  }
  return (await sharedSession()).run(
    await bundle,
    hookInput('envelopeOverride', { artifactId: ARTIFACT }),
    host,
  );
}

/** The fields of the first record of the first output, as the mapping wrote them. */
export function firstFields(result: ScriptResult): Record<string, unknown> {
  const tree = result.outputs[0]?.tree as { c?: Array<{ f: Record<string, unknown> }> } | undefined;
  return tree?.c?.[0]?.f ?? {};
}
