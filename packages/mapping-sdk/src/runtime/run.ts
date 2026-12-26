import { SpurError } from '@spur/domain';
import type { Node } from '@spur/edi-core';
import type {
  Doc,
  Editype,
  HookContext,
  HookFileInfo,
  HookKind,
  MapContext,
  MappingDef,
} from '../../index.js';
import {
  HOOK_FUNCTIONS,
  isDefinedHook,
  isDefinedMapping,
  isEditype,
  isHookKind,
} from './define.ts';
import { createDoc, type DocState, requireDoc } from './doc.ts';
import { ReadTracker, type TrackedReads } from './reads.ts';
import { createServices } from './services.ts';
import { mappingError } from './values.ts';

// The prelude entry (WP-202 prelude slot, see packages/script-runtime/README.md): builds the input
// `Doc` from the input JSON, runs `map` with the context core, and returns every document, the
// outcome and the business reference as JSON text, once (REQ-SCR-005). The same function runs in
// Node for the conformance suite and the test bench.
//
// Every limit is enforced by the host; this code may stop early but is never trusted
// (`chain` asks the host first, the host re-checks the output count and every tree).

/** The `__spurHost` bridge functions the runtime calls; primitives only (REQ-SCR-004). */
export interface SdkHost {
  /** Called by `ctx.chain` before it records anything; the host enforces `maxChainDepth`. */
  chain(): void;
  lookup(list: string, key: string, column?: string): string | null;
  reverse(list: string, value: string, column?: string): string | null;
  now(): string;
  log(level: 'info' | 'warn', message: string, dataJson?: string): void;
  /** The host adds the reset suffix to the key from the run clock (Q-240). */
  counterNext(key: string, reset?: 'never' | 'daily' | 'yearly'): string;
  stateGet(ns: string, key: string): string | null;
  stateSet(ns: string, key: string, json: string, ttlSeconds?: number): void;
  stateDelete(ns: string, key: string): void;
}

/** What the host passes to `run`, as JSON text. */
export interface RunInput {
  document: { editype: Editype; messageType: string; tree: Node };
  context: {
    route: { code: string };
    partners: MapContext['partners'];
    envelope: MapContext['envelope'];
  };
  chainDepth: number;
  limits: { maxOutputDocuments: number; maxChainDepth: number };
  kind: 'mapping' | 'hook';
  /** A hook run's kind and, for `outboundFilename`, the file (CR-030); absent for a mapping. */
  hook?: { kind: HookKind; file?: HookFileInfo };
  /** Test bench only (WP-205 part 2): record the input fields the mapping reads. */
  trackReads?: boolean;
}

export type RunOutcome =
  | { kind: 'ok' }
  | { kind: 'skip'; reason: string }
  | { kind: 'fail'; tenantCode: string; message: string };

interface OutDocument {
  editype: Editype;
  messageType: string;
  tree: Node;
  toPartner?: string;
  businessRef?: string;
  filenameHint?: string;
  alt?: string;
}

/** What `run` returns, as JSON text. */
export interface RunResult {
  outcome: RunOutcome;
  outputs: OutDocument[];
  emitted: OutDocument[];
  chained: OutDocument[];
  businessRef?: string;
  /** The input fields read, when the input asked for `trackReads`. */
  reads?: TrackedReads;
  /** A hook run's return value, when the hook returned (CR-030). */
  hook?: HookReturn;
}

/**
 * What a hook returned (CR-030). `value` when it has its kind's type (a string, a boolean, or a
 * plain object of strings), otherwise `problem` names what it was instead, never its content.
 * `source` is the hook function's source text, from which the host finds its `return` in the
 * bundle (REQ-SCR-008). The host checks the value again, fully (it never trusts this result).
 */
export interface HookReturn {
  value?: string | boolean | Record<string, string>;
  problem?: string;
  source?: string;
}

/** Thrown by `skip` and `fail` to unwind `map`; the outcome itself is kept in `run`. */
class Stop {}

// Taken when the prelude loads, before the script's top level can replace them.
const apply = Reflect.apply;
const functionSource = Function.prototype.toString;
const getPrototypeOf = Object.getPrototypeOf;
const ownKeys = Reflect.ownKeys;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const isArray = Array.isArray;
const ObjectPrototype = Object.prototype;

/** The longest hook function source the result carries for the location (REQ-SCR-008). */
const MAX_HOOK_SOURCE = 65_536;

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

function stringOption(opts: unknown, key: string, what: string): string | undefined {
  if (opts === undefined || opts === null) return undefined;
  if (typeof opts !== 'object') throw mappingError(`The ${what} options must be an object`);
  const value = (opts as Record<string, unknown>)[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw mappingError(`${what} option ${key} must be a string`);
  return value;
}

function text(value: unknown, what: string, nonEmpty = false): string {
  if (typeof value !== 'string' || (nonEmpty && value.length === 0)) {
    throw mappingError(`${what} must be a${nonEmpty ? ' non-empty' : ''} string`);
  }
  return value;
}

const out = (state: DocState, extra: Partial<OutDocument>): OutDocument => ({
  editype: state.editype,
  messageType: state.messageType,
  tree: state.root,
  ...extra,
});

function checkTarget(target: unknown): { editype: Editype; messageType: string } {
  const t = target as { editype?: unknown; messageType?: unknown } | null;
  if (typeof t !== 'object' || t === null) throw mappingError('newDoc target must be an object');
  if (!isEditype(t.editype)) {
    throw mappingError('newDoc target editype must be one of the seven editypes');
  }
  return {
    editype: t.editype as Editype,
    messageType: text(t.messageType, 'newDoc target messageType', true),
  };
}

/**
 * The prelude entry: runs the bundle's default export as a mapping or, when the input's `kind` is
 * `hook`, as a hook (CR-030), and returns the result as JSON text.
 */
export function runScript(exported: unknown, inputJson: string, host: SdkHost): string {
  const input = JSON.parse(inputJson) as RunInput;
  if (input.kind === 'hook') return JSON.stringify(hookRun(exported, input, host));
  return JSON.stringify(mappingRun(exported as MappingDef, input, host));
}

/** Runs `mapping.map` on the input and returns the result as JSON text. */
export function runMapping(mapping: MappingDef, inputJson: string, host: SdkHost): string {
  return JSON.stringify(mappingRun(mapping, JSON.parse(inputJson) as RunInput, host));
}

function mappingRun(mapping: MappingDef, input: RunInput, host: SdkHost): RunResult {
  // CR-030 "Port": hooks run only from hook bundles.
  if (input.hook !== undefined) throw mappingError('A mapping bundle cannot run as a hook');
  if (isDefinedHook(mapping)) {
    throw mappingError(
      "The mapping bundle's default export is a defineHook result, not defineMapping",
    );
  }
  if (typeof mapping !== 'object' || mapping === null || typeof mapping.map !== 'function') {
    throw mappingError('The script has no default export from defineMapping with a map function');
  }
  const outputs: OutDocument[] = [];
  const emitted: OutDocument[] = [];
  const chained: OutDocument[] = [];
  let businessRef: string | undefined;
  let stopped: RunOutcome | undefined;

  // SPEC-Q-238 (decided): after `skip` or `fail` the run is over. A script that catches the stop
  // gets it again from every SDK call that would change the result, and its return value is
  // ignored.
  const live = () => {
    if (stopped !== undefined) throw new Stop();
  };
  const stop = (outcome: RunOutcome): never => {
    stopped ??= outcome;
    throw new Stop();
  };

  const services = createServices(host);
  const ctx: MapContext = Object.freeze({
    route: deepFreeze(input.context.route),
    partners: deepFreeze(input.context.partners),
    envelope: deepFreeze(input.context.envelope),
    newDoc(target?: { editype: Editype; messageType: string }) {
      const t = checkTarget(target ?? mapping.to);
      return createDoc({ rec: t.messageType, f: {} }, t.editype, t.messageType);
    },
    emit(doc: Doc, opts?: { toPartner?: string; businessRef?: string; filenameHint?: string }) {
      live();
      const state = requireDoc(doc, 'ctx.emit document');
      const extra: Partial<OutDocument> = {};
      for (const key of ['toPartner', 'businessRef', 'filenameHint'] as const) {
        const value = stringOption(opts, key, 'ctx.emit');
        if (value !== undefined) extra[key] = value;
      }
      // SPEC-Q-770: an emitted document takes the reference set before its emit, unless it names
      // its own. One emitted before any `setBusinessRef` gets none here, and the host gives it the
      // run's last reference, as it does the returned documents.
      if (extra.businessRef === undefined && businessRef !== undefined) {
        extra.businessRef = businessRef;
      }
      emitted.push(out(state, extra));
      const max = input.limits.maxOutputDocuments;
      if (outputs.length + emitted.length > max) {
        throw new SpurError(
          'MAPPING_LIMIT',
          `The mapping produced more than ${max} output documents (limit maxOutputDocuments)`,
        );
      }
    },
    chain(doc: Doc, opts?: { alt?: string }) {
      live();
      const state = requireDoc(doc, 'ctx.chain document');
      const alt = stringOption(opts, 'alt', 'ctx.chain');
      host.chain();
      chained.push(out(state, alt === undefined ? {} : { alt }));
    },
    setBusinessRef(ref: string) {
      live();
      businessRef = text(ref, 'ctx.setBusinessRef reference');
    },
    ...services,
    skip(reason: string): never {
      return stop({ kind: 'skip', reason: text(reason, 'ctx.skip reason') });
    },
    fail(code: string, message: string): never {
      return stop({
        kind: 'fail',
        tenantCode: text(code, 'ctx.fail code', true),
        message: text(message, 'ctx.fail message'),
      });
    },
  } as MapContext);

  const d = input.document;
  const tracker = input.trackReads === true ? new ReadTracker() : undefined;
  const inn = createDoc(d.tree, d.editype, d.messageType, tracker);
  let returned: unknown;
  try {
    returned = mapping.map(inn, ctx);
  } catch (error) {
    if (stopped === undefined) throw error;
  }
  if (stopped === undefined) {
    const docs =
      returned === undefined || returned === null
        ? []
        : Array.isArray(returned)
          ? returned
          : [returned];
    for (const doc of docs) outputs.push(out(requireDoc(doc, 'A document map returns'), {}));
  }
  const result: RunResult = { outcome: stopped ?? { kind: 'ok' }, outputs, emitted, chained };
  if (businessRef !== undefined) result.businessRef = businessRef;
  if (tracker !== undefined) result.reads = tracker.result();
  return result;
}

/** What a returned value is, for a message that never shows the value itself. */
function typeName(value: unknown): string {
  if (value === null) return 'null';
  if (isArray(value)) return 'an array';
  const t = typeof value;
  if (t === 'object') return 'an object that is not a plain object';
  if (t === 'undefined') return 'undefined';
  return /^[aeiou]/.test(t) ? `an ${t}` : `a ${t}`;
}

/** The type check of a hook's return value (CR-030 "Limits"); the host checks the rest. */
function hookReturn(kind: HookKind, value: unknown): HookReturn {
  switch (kind) {
    case 'outboundFilename':
      return typeof value === 'string'
        ? { value }
        : { problem: `${typeName(value)}, not a string` };
    case 'routeFilter':
      return typeof value === 'boolean'
        ? { value }
        : { problem: `${typeName(value)}, not a boolean` };
    case 'envelopeOverride': {
      if (typeof value !== 'object' || value === null || isArray(value)) {
        return { problem: `${typeName(value)}, not a plain object` };
      }
      const proto: unknown = getPrototypeOf(value);
      if (proto !== ObjectPrototype && proto !== null) {
        return { problem: 'an object that is not a plain object' };
      }
      const fields: Record<string, string> = Object.create(null);
      for (const key of ownKeys(value)) {
        if (typeof key !== 'string') return { problem: 'an object with a symbol key' };
        const field = getOwnPropertyDescriptor(value, key);
        if (field === undefined || field.enumerable !== true) continue;
        if (!('value' in field)) return { problem: 'an object with an accessor property' };
        if (typeof field.value !== 'string') {
          return { problem: `an object whose value at one address is ${typeName(field.value)}` };
        }
        fields[key] = field.value;
      }
      return { value: fields };
    }
  }
}

function sourceOf(fn: unknown): string | undefined {
  try {
    const text: unknown = apply(functionSource, fn, []);
    return typeof text === 'string' && text.length <= MAX_HOOK_SOURCE ? text : undefined;
  } catch {
    return undefined;
  }
}

/**
 * CR-030 hook entry: checks the default export is a `defineHook` result of the asked kind, calls
 * the kind's function with its argument and a read-only `HookContext` (REQ-SCR-012), and returns
 * the value with a type check. Nothing the hook writes leaves the run: there are no outputs.
 */
function hookRun(exported: unknown, input: RunInput, host: SdkHost): RunResult {
  const kind = input.hook?.kind;
  if (!isHookKind(kind)) throw mappingError('A hook run needs input.hook.kind');
  if (isDefinedMapping(exported)) {
    throw mappingError(
      "The hook bundle's default export is a defineMapping result; a hook needs defineHook",
    );
  }
  if (!isDefinedHook(exported)) {
    throw mappingError("The hook bundle's default export is not a defineHook result");
  }
  if (exported.kind !== kind) {
    throw mappingError(`The hook is a ${exported.kind} hook, but a ${kind} hook was asked for`);
  }
  let stopped: RunOutcome | undefined;
  const services = createServices(host);
  const ctx: HookContext = Object.freeze({
    route: deepFreeze(input.context.route),
    partners: deepFreeze(input.context.partners),
    envelope: deepFreeze(input.context.envelope),
    codes: services.codes,
    state: Object.freeze({ get: services.state.get }),
    log: services.log,
    now: services.now,
    fmt: services.fmt,
    fail(code: string, message: string): never {
      stopped ??= {
        kind: 'fail',
        tenantCode: text(code, 'ctx.fail code', true),
        message: text(message, 'ctx.fail message'),
      };
      throw new Stop();
    },
  });

  const fn: unknown = (exported as unknown as Record<string, unknown>)[HOOK_FUNCTIONS[kind]];
  let arg: unknown;
  if (kind === 'outboundFilename') {
    // `input.document` is not read: callers pass the file's types with an empty tree.
    const file = input.hook?.file;
    if (typeof file !== 'object' || file === null) {
      throw mappingError('An outboundFilename hook run needs input.hook.file');
    }
    arg = deepFreeze({ ...file });
  } else {
    const d = input.document;
    arg = createDoc(d.tree, d.editype, d.messageType);
  }
  let returned: unknown;
  try {
    returned = apply(fn as (...a: unknown[]) => unknown, exported, [arg, ctx]);
  } catch (error) {
    if (stopped === undefined) throw error;
  }
  const result: RunResult = {
    outcome: stopped ?? { kind: 'ok' },
    outputs: [],
    emitted: [],
    chained: [],
  };
  if (stopped === undefined) {
    const hook = hookReturn(kind, returned);
    const source = sourceOf(fn);
    result.hook = source === undefined ? hook : { ...hook, source };
  }
  return result;
}
