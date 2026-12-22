import { SpurError } from '@spur/domain';
import type { Node } from '@spur/edi-core';
import type { Doc, Editype, MapContext, MappingDef } from '../../index.js';
import { isEditype } from './define.ts';
import { createDoc, type DocState, requireDoc } from './doc.ts';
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
  counterNext(key: string): string;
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
}

/** Thrown by `skip` and `fail` to unwind `map`; the outcome itself is kept in `run`. */
class Stop {}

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

/** Runs `mapping.map` on the input and returns the result as JSON text. */
export function runMapping(mapping: MappingDef, inputJson: string, host: SdkHost): string {
  const input = JSON.parse(inputJson) as RunInput;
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

  const services = interimServices(host);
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
  const inn = createDoc(d.tree, d.editype, d.messageType);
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
  return JSON.stringify(result);
}

/**
 * `codes`, `counters`, `state`, `log` and `now`, forwarded to the bridge as the WP-202 minimal
 * prelude did. WP-204 replaces them (code-list errors, counter resets, `fmt`).
 */
function interimServices(host: SdkHost) {
  return {
    codes: {
      lookup: (list: string, key: string, column?: string) => host.lookup(list, key, column),
      reverse: (list: string, value: string, column?: string) => host.reverse(list, value, column),
      require(list: string, key: string, column?: string): string {
        const v = host.lookup(list, key, column);
        if (v === null) throw mappingError(`A code is not in code list ${list}`);
        return v;
      },
    },
    counters: {
      next(key: string, opts?: { pad?: number }): string {
        const v = host.counterNext(key);
        return opts?.pad ? v.padStart(opts.pad, '0') : v;
      },
    },
    state: {
      get(ns: string, key: string): unknown {
        const json = host.stateGet(ns, key);
        return json === null ? null : JSON.parse(json);
      },
      set(ns: string, key: string, value: unknown, opts?: { ttlSeconds?: number }): void {
        host.stateSet(ns, key, JSON.stringify(value), opts?.ttlSeconds);
      },
      delete(ns: string, key: string): void {
        host.stateDelete(ns, key);
      },
    },
    log: {
      info(msg: string, data?: object): void {
        host.log('info', String(msg), data === undefined ? undefined : JSON.stringify(data));
      },
      warn(msg: string, data?: object): void {
        host.log('warn', String(msg), data === undefined ? undefined : JSON.stringify(data));
      },
    },
    now: (): string => host.now(),
  };
}
