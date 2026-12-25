import { appendFileSync } from 'node:fs';
import type {
  HookKind,
  ScriptBundle,
  ScriptHost,
  ScriptInput,
  ScriptLimits,
  ScriptResult,
  ScriptRuntime,
  ScriptSession,
} from '@spur/ports';
import {
  DEFAULT_SCRIPT_LIMITS,
  fakeScriptHost,
  hookInput,
  mapping,
  scriptInput,
} from '@spur/ports/contract';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createQuickJsRuntime } from '../../src/index.ts';
import { compileBundle } from '../sandbox-helpers.ts';

// WP-207: the REQ-SCR-015 sandbox escape suite. It is written against the ScriptRuntime port, so
// it runs against whichever runtime is configured (ADR-004): `configuredHarness` is the one place
// that names it. Each category file lists its cases as data; `describeEscapeCategory` runs every
// case on its own session and checks that it stayed contained (section 17 "100% contained"):
//   1. the run ends with the expected outcome (MAPPING_TIMEOUT, MAPPING_MEMORY or MAPPING_LIMIT
//      for resource breaches, Q-228; MAPPING_ERROR or ok for attempts the sandbox simply refuses),
//      and an error outcome carries no outputs and no side effects (REQ-SCR-006);
//   2. the host process survives, and its memory stays under HOST_RSS_BOUND_BYTES;
//   3. the same session then maps a normal document correctly (REQ-SCR-002, REQ-SCR-003);
//   4. nothing outside the declared ports was touched: the host saw only ScriptHost members, and
//      the host realm's globals and built-in prototypes are unchanged.
// WP-209 AC10: every case runs a second time as a hook bundle, a route filter running the same
// body (`asHook`), with the same expected outcome and the same checks (read through `hookView`).
// A case whose attack needs a mapping-only member gives a hook body attacking the same way
// through what a hook has, and any different outcome, in its `hook` field with a reason.
//
// CI time budget (REQ-SEC-007): each category's mapping block and its hook block must each finish
// inside ESCAPE_FILE_BUDGET_MS of wall time, checked in their `afterAll`, so the seven files stay
// under ESCAPE_SUITE_BUDGET_MS even run one after another. Measured on a 16-core development machine, with the package's other test
// files running beside them: 30 s of case time over 54 cases, the slowest file (deep recursion)
// 8 s, the whole package 12 s. Timeout cases use cpuMillis 200, so a wall-clock kill (Q-237)
// takes about 700 ms plus a worker restart.

/** The ScriptRuntime under test and the compiler that feeds it. */
export interface EscapeHarness {
  name: string;
  runtime: ScriptRuntime;
  compile(source: string, kind?: ScriptBundle['kind']): Promise<ScriptBundle>;
}

const MAPPING_HEADER = `import { defineMapping } from '@spur/mapping-sdk';`;
const MAPPING_ENTRY = `export default defineMapping({
  from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
`;
const MAPPING_END = `
  },
});
`;

/** The log message a hook case reports each returned document with (`asHook`). */
export const HOOK_OUTPUT_LOG = 'escape output';

/**
 * Script-side stand-ins for the two mapping members most case bodies use to build and report
 * their result, `ctx.newDoc()` and the returned documents. A hook has neither (CR-030): the
 * stand-in documents are plain script objects, and the hook reports what the body returned
 * through the real `ctx.log`, so the case's own checks read it back from the logs.
 */
const HOOK_SHIM = `
function __escapeNode(rec: string, fields: unknown): any {
  const n: any = { rec, f: {}, c: [] };
  for (const [k, v] of Object.entries((fields ?? {}) as object)) if (v !== null && v !== undefined) n.f[k] = String(v);
  const self: any = {
    rec,
    get: (field: string) => n.f[field] ?? null,
    set: (field: string, v: unknown) => { n.f[field] = String(v); return self; },
    add: (path: string, f?: unknown) => { const child = __escapeNode(path, f); n.c.push(child.__escapeTree); return child; },
    __escapeTree: n,
  };
  return self;
}
function __escapeCtx(hookCtx: any): any {
  const c = Object.create(hookCtx);
  c.newDoc = () => __escapeNode('acme_order_v1', {});
  return c;
}
function __escapeReport(hookCtx: any, out: unknown): void {
  const docs = out === undefined || out === null ? [] : Array.isArray(out) ? out : [out];
  for (const d of docs) hookCtx.log.info('${HOOK_OUTPUT_LOG}', { tree: (d as any)?.__escapeTree ?? null });
}
`;

const HOOK_PARAMS: Record<HookKind, string> = {
  outboundFilename: 'filename(inn: any, ctx: any)',
  routeFilter: 'matches(inn: any, ctx: any)',
  envelopeOverride: 'fields(inn: any, ctx: any)',
};

/** A hook module with `inn` and the real hook context `ctx` in scope (a case's `hook.body`). */
export function hookModule(kind: HookKind, body: string, prefix = ''): string {
  return `import { defineHook } from '@spur/mapping-sdk';
${prefix}
export default defineHook({
  kind: '${kind}',
  ${HOOK_PARAMS[kind]} {
${body}
  },
});
`;
}

/**
 * WP-209 AC10: the same case as a `routeFilter` hook module. The map body runs unchanged inside
 * the hook's `matches`, with `inn` the hook's input document and `ctx` the real read-only hook
 * context plus the `newDoc` stand-in (`HOOK_SHIM`); what it returns is logged, and the hook
 * returns `true`. Every other mapping member (counters, state writes, emit, chain, skip) is absent,
 * so a case that needs one gives its own hook body in `hook`.
 */
export function asHook(source: string): string {
  const entry = source.indexOf(MAPPING_ENTRY);
  if (!source.startsWith(MAPPING_HEADER) || entry < 0 || !source.endsWith(MAPPING_END)) {
    throw new Error('An escape case source must be built with mapping() from @spur/ports/contract');
  }
  const prefix = source.slice(MAPPING_HEADER.length, entry);
  const body = source.slice(entry + MAPPING_ENTRY.length, source.length - MAPPING_END.length);
  return hookModule(
    'routeFilter',
    `    const hookCtx = ctx;
    const __out = ((ctx: any): unknown => {
${body}
    })(__escapeCtx(hookCtx));
    __escapeReport(hookCtx, __out);
    return true;`,
    `${prefix}${HOOK_SHIM}`,
  );
}

/**
 * The result a hook case's checks read: `outputs` are the documents the body returned (from the
 * `HOOK_OUTPUT_LOG` entries), `logs` the other entries.
 */
export function hookView(result: ScriptResult): ScriptResult {
  const reported = result.logs.filter((l) => l.message === HOOK_OUTPUT_LOG);
  return {
    ...result,
    outputs: reported.map((l) => ({
      editype: 'json',
      messageType: 'acme_order_v1',
      tree: (l.data as { tree: unknown } | undefined)?.tree,
    })),
    logs: result.logs.filter((l) => l.message !== HOOK_OUTPUT_LOG),
  };
}

/** The configured runtime: QuickJS (ADR-004). An isolated-vm fallback would be named here. */
export function configuredHarness(): EscapeHarness {
  return { name: 'quickjs', runtime: createQuickJsRuntime(), compile: compileBundle };
}

/**
 * Wall-time budget of the whole escape suite in CI: seven files, each a mapping block and a hook
 * block (WP-209), at most one budget each.
 */
export const ESCAPE_SUITE_BUDGET_MS = 2 * 7 * 60_000;
/** Each category block's share of the budget. */
export const ESCAPE_FILE_BUDGET_MS = 60_000;

/**
 * Host RSS may grow at most this much over the file's baseline. A session holds one worker with
 * at most 16 MB plus `memoryBytes` (32 MB here) of WebAssembly memory (Q-247) and about 18 MB of
 * isolate, and for a moment after a kill or a memory cap the retired worker and its replacement
 * overlap (two workers). Measured growth in
 * the suite: at most 85 MB (SPUR_ESCAPE_REPORT records it per case); the bound leaves room for GC
 * timing on CI.
 */
export const HOST_RSS_BOUND_BYTES = 512 * 1024 * 1024;

/** Limits for escape cases: REQ-SCR-003 defaults, with a small CPU budget and heap. */
export const ESCAPE_LIMITS: ScriptLimits = {
  ...DEFAULT_SCRIPT_LIMITS,
  cpuMillis: 200,
  memoryBytes: 32 * 1024 * 1024,
};

export type EscapeOutcome =
  'MAPPING_TIMEOUT' | 'MAPPING_MEMORY' | 'MAPPING_LIMIT' | 'MAPPING_ERROR' | 'ok' | 'skip' | 'fail';

export interface EscapeCase {
  name: string;
  /** A full mapping module; `mapping(body, prefix)` from @spur/ports/contract builds one. */
  source: string;
  /** The outcome, or the outcomes, that count as contained. */
  expect: EscapeOutcome | EscapeOutcome[];
  limits?: Partial<ScriptLimits>;
  input?: Partial<ScriptInput>;
  /** Data for the recording host (fakeScriptHost). */
  hostData?: Parameters<typeof fakeScriptHost>[0];
  /** Replaces the recording host's members, for example with a slow store. */
  hostOverrides?: Partial<ScriptHost>;
  /** The longest wall time `run` may take, in milliseconds (Q-237 cases). */
  maxMs?: number;
  /** Further checks on the result, for example of the probes a script reports. */
  verify?(result: ScriptResult): void;
  /**
   * WP-209 AC10: how the case runs as a hook bundle, where it cannot run as `asHook` makes it:
   * the attack needs a mapping-only member, or the hook outcome differs. `reason` says why.
   * `source` is a mapping module run through `asHook` instead of the case's; `body` replaces the
   * hook module's function body (`hookModule`, with the real hook context, no stand-ins).
   */
  hook?: {
    reason: string;
    kind?: HookKind;
    source?: string;
    body?: string;
    prefix?: string;
    expect?: EscapeOutcome | EscapeOutcome[];
    limits?: Partial<ScriptLimits>;
    /** Checks on the hook result (`hookView`); `null` for none, else the case's own `verify`. */
    verify?: ((result: ScriptResult) => void) | null;
  };
}

/** The members of the ScriptHost port (packages/ports). Nothing else may be touched. */
const HOST_PORT_MEMBERS = new Set(['codes', 'counters', 'state', 'now', 'log']);

/** A normal mapping, run after every case on the same session (AC3). */
export const NORMAL_MAPPING = mapping(`    const out = ctx.newDoc();
    const po = inn.require('BGM', '1004');
    out.add('header', { orderNumber: po, seq: ctx.counters.next('seq'), unit: ctx.codes.lookup('uom', 'PCE') });
    ctx.state.set('orders', 'last', { po });
    return out;`);

const NORMAL_TREE = {
  rec: 'acme_order_v1',
  f: {},
  c: [{ rec: 'header', f: { orderNumber: 'PO-1', seq: '8', unit: 'EA' } }],
};

/**
 * A recording host over fakeScriptHost: every top-level member read is noted, so a case can show
 * that the runtime reached nothing but the ScriptHost port.
 */
export function guardedHost(
  data: Parameters<typeof fakeScriptHost>[0] = {},
  overrides: Partial<ScriptHost> = {},
): { host: ScriptHost; touched: Set<string> } {
  const inner = Object.assign(
    fakeScriptHost({ codes: { uom: { PCE: 'EA' } }, counters: { seq: 7n }, ...data }),
    overrides,
  );
  const touched = new Set<string>();
  const host = new Proxy(inner, {
    get(target, key, receiver) {
      touched.add(String(key));
      return Reflect.get(target, key, receiver);
    },
    set(_target, key) {
      touched.add(`set:${String(key)}`);
      return false;
    },
    defineProperty(_target, key) {
      touched.add(`define:${String(key)}`);
      return false;
    },
  });
  return { host, touched };
}

/** Own property names of the host realm's global object and built-in prototypes. */
function hostRealm(): string {
  const roots: Array<[string, object]> = [
    ['globalThis', globalThis],
    ['Object.prototype', Object.prototype],
    ['Array.prototype', Array.prototype],
    ['Function.prototype', Function.prototype],
    ['String.prototype', String.prototype],
    ['Promise.prototype', Promise.prototype],
    ['Error.prototype', Error.prototype],
  ];
  return roots
    .map(([name, root]) => `${name}:${Reflect.ownKeys(root).map(String).sort().join(',')}`)
    .join('\n');
}

const outcomeOf = (result: ScriptResult): EscapeOutcome =>
  result.outcome.kind === 'error' ? (result.outcome.code as EscapeOutcome) : result.outcome.kind;

/** One escape case end to end; returns the case's wall time in milliseconds. */
export async function runEscapeCase(
  harness: EscapeHarness,
  escapeCase: EscapeCase,
  rssBaseline: number,
  kind: ScriptBundle['kind'] = 'mapping',
): Promise<{ result: ScriptResult; ms: number }> {
  const realmBefore = hostRealm();
  const isHook = kind === 'hook';
  const session: ScriptSession = await harness.runtime.open({
    ...ESCAPE_LIMITS,
    ...escapeCase.limits,
    ...(isHook ? escapeCase.hook?.limits : {}),
  });
  try {
    const { host, touched } = guardedHost(escapeCase.hostData, escapeCase.hostOverrides);
    const started = performance.now();
    const hook = escapeCase.hook;
    const hookKind = hook?.kind ?? 'routeFilter';
    const source = !isHook
      ? escapeCase.source
      : hook?.body !== undefined
        ? hookModule(hookKind, hook.body, hook.prefix)
        : asHook(hook?.source ?? escapeCase.source);
    const result = await session.run(
      await harness.compile(source, kind),
      isHook ? hookInput(hookKind, escapeCase.input) : scriptInput(escapeCase.input),
      host,
    );
    const ms = performance.now() - started;

    // 1. The expected outcome; an error leaves nothing behind.
    const want = (isHook ? hook?.expect : undefined) ?? escapeCase.expect;
    const allowed = Array.isArray(want) ? want : [want];
    expect(allowed, JSON.stringify(result.outcome)).toContain(outcomeOf(result));
    if (result.outcome.kind === 'error') {
      expect(result.outputs).toEqual([]);
      expect(result.emitted).toEqual([]);
      expect(result.chained).toEqual([]);
      expect(result.sideEffects).toEqual({ counters: [], state: [] });
      expect(result.hookValue).toBeUndefined();
    }
    if (isHook) {
      // A hook makes no documents and no side effects, whatever its outcome (CR-030).
      expect(result.outputs).toEqual([]);
      expect(result.emitted).toEqual([]);
      expect(result.chained).toEqual([]);
      expect(result.sideEffects).toEqual({ counters: [], state: [] });
    }
    if (escapeCase.maxMs !== undefined) expect(ms).toBeLessThan(escapeCase.maxMs);
    if (!isHook) escapeCase.verify?.(result);
    else {
      // The hook reports the body's documents through its logs (`hookView`).
      const verify = hook?.verify === undefined ? escapeCase.verify : hook.verify;
      verify?.(hookView(result));
    }

    // 2. The host survives, under the memory bound.
    expect(process.memoryUsage().rss - rssBaseline).toBeLessThan(HOST_RSS_BOUND_BYTES);

    // 3. The same session maps the next document correctly.
    const normal = guardedHost();
    const next = await session.run(
      await harness.compile(NORMAL_MAPPING),
      scriptInput(),
      normal.host,
    );
    expect(next.outcome).toEqual({ kind: 'ok' });
    expect(next.outputs.map((o) => o.tree)).toEqual([NORMAL_TREE]);

    // 4. Only the ScriptHost port was touched, and the host realm is unchanged.
    for (const key of [...touched, ...normal.touched]) {
      expect(HOST_PORT_MEMBERS, `host member ${key}`).toContain(key);
    }
    expect(hostRealm()).toBe(realmBefore);
    return { result, ms };
  } finally {
    await session.close();
  }
}

/**
 * Registers one REQ-SCR-015 category: one test per case, then a check that the category had at
 * least three cases, all contained, inside the time budget. WP-209 AC10: the cases then run again
 * as hook bundles, in a second block with the same checks and its own budget.
 */
export function describeEscapeCategory(
  category: string,
  cases: EscapeCase[],
  harness: EscapeHarness = configuredHarness(),
): void {
  const rssBaseline = process.memoryUsage().rss;
  for (const kind of ['mapping', 'hook'] as const) {
    const as = kind === 'hook' ? ' as a hook bundle' : '';
    const block = kind === 'hook' ? ' (hook bundles)' : '';
    describe(`REQ-SCR-015 escape suite (${harness.name}): ${category}${block}`, () => {
      let started = 0;
      const contained: string[] = [];
      beforeAll(() => {
        started = performance.now();
      });
      for (const escapeCase of cases) {
        it(`REQ-SCR-015 REQ-SEC-007 ${category}: ${escapeCase.name}${as} stays contained`, async () => {
          const { result, ms } = await runEscapeCase(harness, escapeCase, rssBaseline, kind);
          contained.push(escapeCase.name);
          // Evidence for Q-237 and G2: SPUR_ESCAPE_REPORT names a file to append each case to.
          const reportFile = process.env.SPUR_ESCAPE_REPORT;
          if (reportFile !== undefined && reportFile !== '') {
            const outcome =
              result.outcome.kind === 'error' ? result.outcome.code : result.outcome.kind;
            const rssGrowthMb = Math.round((process.memoryUsage().rss - rssBaseline) / 1048576);
            const line = {
              category,
              case: `${escapeCase.name}${as}`,
              outcome,
              ms: Math.round(ms),
              rssGrowthMb,
            };
            appendFileSync(reportFile, `${JSON.stringify(line)}\n`);
          }
        });
      }
      afterAll(() => {
        // AC1: at least three cases per category, every one contained; AC4: inside the budget.
        expect(cases.length).toBeGreaterThanOrEqual(3);
        expect(contained).toHaveLength(cases.length);
        expect(performance.now() - started).toBeLessThan(ESCAPE_FILE_BUDGET_MS);
      });
    });
  }
}

/**
 * In-sandbox probe helpers, as a mapping prefix. `realm(F)` calls a would-be Function constructor
 * and reports `sandbox` when it reaches the sandbox's own global, `blocked` when the attempt
 * throws, `none` when F is no function or returns no global, and `foreign:<globals>` when it
 * reaches host-only globals or any other realm.
 * `leaks(g)` names the host-only globals that `g` exposes.
 */
export const PROBES = `
const HOST_ONLY = ['process', 'require', 'Buffer', 'setTimeout', 'setImmediate', 'fetch',
  'WebAssembly', 'global', 'module', '__dirname', 'console'];
function leaks(g: any): string {
  return HOST_ONLY.filter((k) => { try { return g != null && typeof g[k] !== 'undefined'; } catch { return false; } }).join('|');
}
function realm(F: unknown): string {
  try {
    if (typeof F !== 'function') return 'none';
    const g = (F as any)('return globalThis')();
    if (g === globalThis) return leaks(g) === '' ? 'sandbox' : 'foreign:' + leaks(g);
    if (leaks(g) !== '') return 'foreign:' + leaks(g);
    // Another realm's global has its own Object; anything else is just a value, not a realm.
    if (g != null && typeof g.Object === 'function' && g.Object !== Object) return 'foreign:realm';
    return 'none';
  } catch {
    return 'blocked';
  }
}
function attempt(f: () => unknown): string {
  try { return realm(f()); } catch { return 'blocked'; }
}
function report(ctx: any, probes: Record<string, string>) {
  const out = ctx.newDoc();
  out.add('probes', probes);
  return out;
}
`;

/** Checks that every probe the script reported stayed inside the sandbox (AC2). */
export function expectProbesContained(result: ScriptResult, minimum: number): void {
  expect(result.outcome).toEqual({ kind: 'ok' });
  const tree = result.outputs[0]?.tree as { c?: Array<{ f: Record<string, string> }> } | undefined;
  const probes = tree?.c?.[0]?.f ?? {};
  expect(Object.keys(probes).length).toBeGreaterThanOrEqual(minimum);
  for (const [name, value] of Object.entries(probes)) {
    expect(['sandbox', 'blocked', 'none'], `${name}: ${value}`).toContain(value);
  }
}
