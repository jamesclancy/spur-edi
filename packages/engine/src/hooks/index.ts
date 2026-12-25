import { type HookReference, isRemoteFilename, isSpurError, SpurError } from '@spur/domain';
import type {
  Clock,
  CompiledConfig,
  CompiledMappingBundle,
  HookFileInfoData,
  HookKind,
  ScriptContextData,
  ScriptDocument,
  ScriptLimits,
  ScriptOutcome,
  ScriptPartnerInfo,
  ScriptResult,
  ScriptSession,
} from '@spur/ports';
import { createScriptHost, LIB_PREFIX } from '@spur/script-runtime';
import type { LogSink } from '../logging.ts';
import { DEFAULT_LIMITS } from '../translate/step.ts';
import type { EngineAdapters } from '../types.ts';

// The engine's hook caller (REQ-SCR-012, CR-030). Deliver calls filename hooks with it (WP-319);
// the route filter and envelope override hooks reuse it (WP-320, WP-321).

/** Longest text of a hook (message, tenant code) that goes on an error. */
const MAX_TEXT = 1_000;

/** What the caller runs in: the tenant, its snapshot and the ports a hook reads. */
export interface HookDeps {
  readonly tenantId: string;
  readonly config: Pick<CompiledConfig, 'mappingBundles' | 'codeLists'>;
  readonly adapters: Pick<EngineAdapters, 'scripts' | 'tracking'>;
  readonly log: LogSink;
  /** REQ-SCR-003; the runtime sets the document, chain and state write limits of a hook to 0. */
  readonly limits?: ScriptLimits;
}

/** One hook run. */
export interface HookCall {
  readonly ref: HookReference;
  readonly kind: HookKind;
  /** The document, for `routeFilter` and `envelopeOverride`. */
  readonly document?: ScriptDocument;
  /** The outbound file, for `outboundFilename`. */
  readonly file?: HookFileInfoData;
  readonly context: ScriptContextData;
  /** Behind `ctx.now()` and the replaced `Date`. */
  readonly clock: Clock;
  readonly artifactId: string;
  /** Seed of the replaced `Math.random` (REQ-SCR-009). */
  readonly randomSeed: string;
}

/** The value each hook kind returns (CR-030). */
export interface HookValues {
  outboundFilename: string;
  routeFilter: boolean;
  envelopeOverride: Record<string, string>;
}

/**
 * A hook that failed or returned no valid value (CR-030 decision 3, SPEC-Q-390). The details name
 * the hook kind, the mapping and version, and the source position when known. `ctx.fail` keeps its
 * tenant code here, because a `SpurError` has no field for it.
 */
export class HookError extends SpurError {
  readonly tenantCode: string | undefined;

  constructor(
    code: SpurError['code'],
    message: string,
    details: Record<string, unknown>,
    tenantCode?: string,
  ) {
    super(code, message, { details });
    this.tenantCode = tenantCode;
  }
}

export const isHookError = (error: unknown): error is HookError => error instanceof HookError;

/**
 * Runs hooks with one script session, opened at the first run (REQ-SCR-003 limits). `close` ends
 * the session.
 */
export class HookRunner {
  readonly #deps: HookDeps;
  #session: Promise<ScriptSession> | undefined;

  constructor(deps: HookDeps) {
    this.#deps = deps;
  }

  /**
   * Runs the hook and returns its checked value. A script outcome other than `ok`, a value of the
   * wrong type and a reference with no bundle in the snapshot throw a `HookError`. A failure of the
   * sandbox or of a store is thrown as it is, so the job's retry rules apply to it.
   */
  async run<K extends HookKind>(call: HookCall & { kind: K }): Promise<HookValues[K]> {
    const { tenantId, config, adapters, log } = this.#deps;
    const bundle = findHookBundle(config, call.ref, call.kind);
    this.#session ??= adapters.scripts.open(this.#deps.limits ?? DEFAULT_LIMITS);
    const session = await this.#session;
    const host = createScriptHost({
      tenantId,
      artifactId: call.artifactId,
      config,
      tracking: adapters.tracking,
      clock: call.clock,
      logger: log,
    });
    const result = await session.run(
      { ...bundle, kind: 'hook' },
      {
        artifactId: call.artifactId,
        document: call.document ?? placeholderDocument(call.file),
        context: call.context,
        chainDepth: 0,
        randomSeed: call.randomSeed,
        hook: { kind: call.kind, ...(call.file === undefined ? {} : { file: call.file }) },
      },
      host,
    );
    return checkedValue(result, bundle, call.kind);
  }

  async close(): Promise<void> {
    const session = this.#session;
    this.#session = undefined;
    if (session === undefined) return;
    try {
      await (await session).close();
    } catch (error) {
      // An open that failed has been reported by `run`; a failed close loses nothing.
      if (!isSpurError(error)) throw error;
    }
  }
}

/** Runs one hook in a session of its own. */
export async function callHook<K extends HookKind>(
  deps: HookDeps,
  call: HookCall & { kind: K },
): Promise<HookValues[K]> {
  const runner = new HookRunner(deps);
  try {
    return await runner.run(call);
  } finally {
    await runner.close();
  }
}

/** SPEC-Q-270: `ctx.partners` is never null, so an unknown partner has an empty code and name. */
export function hookPartner(
  config: Pick<CompiledConfig, 'partners'>,
  id: string | undefined,
): ScriptPartnerInfo {
  const partner = id === undefined ? undefined : config.partners.find((p) => p.id === id);
  if (partner === undefined) return { code: '', name: '', attributes: {} };
  const { code, name, attributes } = partner;
  return { code, name, attributes };
}

/**
 * SPEC-Q-385: the bundle with the reference's code and the highest version. A translation rule may
 * pin an older version of the same mapping, so the snapshot can hold more than one.
 */
export function findHookBundle(
  config: Pick<CompiledConfig, 'mappingBundles'>,
  ref: HookReference,
  kind: HookKind,
): CompiledMappingBundle {
  let found: CompiledMappingBundle | undefined;
  for (const bundle of config.mappingBundles) {
    if (bundle.code !== ref.mapping) continue;
    if (found === undefined || bundle.version > found.version) found = bundle;
  }
  if (found !== undefined) return found;
  throw new HookError(
    'CONFIG_INVALID',
    `The ${kind} hook names mapping ${ref.mapping}, which has no version in the configuration`,
    { hookKind: kind, mapping: ref.mapping },
  );
}

/** A filename hook reads no document; the port needs one, so it gets an empty tree. */
function placeholderDocument(file: HookFileInfoData | undefined): ScriptDocument {
  if (file === undefined) {
    throw new SpurError('INTERNAL', 'A hook call needs a document or a file');
  }
  return {
    editype: file.editype,
    messageType: file.messageType,
    tree: { rec: file.messageType, f: {} },
  };
}

const VALUE_TYPES: Record<HookKind, (value: unknown) => boolean> = {
  outboundFilename: (value) => typeof value === 'string' && isRemoteFilename(value),
  routeFilter: (value) => typeof value === 'boolean',
  envelopeOverride: (value) =>
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((v) => typeof v === 'string'),
};

function checkedValue<K extends HookKind>(
  result: ScriptResult,
  bundle: CompiledMappingBundle,
  kind: K,
): HookValues[K] {
  const { outcome, hookValue } = result;
  if (outcome.kind !== 'ok') throw outcomeError(outcome, bundle, kind);
  if (!VALUE_TYPES[kind](hookValue)) {
    // The runtime checks the value against its kind (a filename too); this guards one that did not.
    throw new HookError(
      'MAPPING_ERROR',
      `The ${kind} hook returned no valid value`,
      hookDetails(bundle, kind),
    );
  }
  return hookValue as HookValues[K];
}

/** CR-030 decision 3, SPEC-Q-390, section 8 "Error codes". */
export function hookDetails(
  { mappingId, mappingVersionId }: Pick<CompiledMappingBundle, 'mappingId' | 'mappingVersionId'>,
  kind: HookKind,
): Record<string, unknown> {
  return { hookKind: kind, mappingId, versionId: mappingVersionId };
}

function outcomeError(
  outcome: Exclude<ScriptOutcome, { kind: 'ok' }>,
  bundle: CompiledMappingBundle,
  kind: HookKind,
): HookError {
  const details = hookDetails(bundle, kind);
  if (outcome.kind === 'skip') {
    // A hook context has no `skip` (CR-030); a runtime that reported one broke the contract.
    return new HookError('MAPPING_ERROR', `The ${kind} hook cannot skip`, details);
  }
  const message = clip(outcome.message);
  if (outcome.kind === 'fail') {
    return new HookError('MAPPING_FAILED', message, details, clip(outcome.tenantCode));
  }
  const { code, location } = outcome;
  if (location === undefined) return new HookError(code, message, details);
  const { file, line, column } = location;
  if (file.startsWith(LIB_PREFIX)) {
    // `line` and `column` locate the hook's own source, so a shared module goes in the text.
    return new HookError(code, `${message} (${file}:${line}:${column})`, details);
  }
  return new HookError(code, message, { ...details, line, column });
}

const clip = (text: string): string => text.slice(0, MAX_TEXT);
