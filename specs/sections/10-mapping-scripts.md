# 10. Mapping scripts

Mappings are TypeScript modules written against a small SDK, compiled to one JavaScript bundle on publish, and run inside a QuickJS WebAssembly sandbox with no network, file system or clock of their own. Trees cross the sandbox boundary once in and once out; only code lists, counters, state and logs call back to the host.

## Example

```ts
import { defineMapping } from '@spur/mapping-sdk';

export default defineMapping({
  from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const out = ctx.newDoc();
    const po = inn.require('BGM', '1004');
    ctx.setBusinessRef(po);
    out.set('header', {
      orderNumber: po,
      orderDate: ctx.fmt.date(inn.value('DTM[C507.2005=137]', 'C507.2380'), 'CCYYMMDD', 'ISO'),
      buyer: { id: ctx.partners.from.code },
    });
    for (const sg of inn.all('SG25')) {
      const lin = sg.one('LIN');
      const qty = sg.one('QTY[C186.6063=21]');
      if (!lin || !qty)
        return ctx.fail('NO_ORDER_QTY', `line ${lin?.get('1082')} has no ordered quantity`);
      out.add('lines').add('line', {
        lineNumber: lin.get('1082'),
        item: lin.get('C212.7140'),
        quantity: qty.get('C186.6060'),
      });
    }
    return out;
  },
});
```

## SDK contract (`packages/mapping-sdk/index.d.ts`, frozen after Phase 0)

```ts
export function defineMapping(def: MappingDef): MappingDef;
export interface MappingDef {
  from: { editype: Editype; messageType: string };
  to: { editype: Editype; messageType: string };
  map(input: Doc, ctx: MapContext): void | Doc | Doc[];
}
export interface Doc {
  readonly editype: Editype; readonly messageType: string;
  one(path: string): DocNode | null;
  all(path: string): DocNode[];
  count(path: string): number;
  value(path: string, field: string): string | null;
  require(path: string, field: string): string;            // throws FIELD_MISSING
  decimal(path: string, field: string): Decimal | null;
  add(path: string, fields?: Fields): DocNode;              // creates missing parent groups
  set(path: string, fields: Fields): DocNode;               // update first match or create
  remove(path: string): number;
}
export interface DocNode {
  readonly rec: string;
  get(field: string): string | null;
  set(field: string, value: string | number | Decimal | null): DocNode;
  one(relPath: string): DocNode | null;
  all(relPath: string): DocNode[];
  add(relPath: string, fields?: Fields): DocNode;
  remove(): void;
}
export interface MapContext {
  readonly route: { code: string };
  readonly partners: { from: PartnerInfo; to: PartnerInfo };
  readonly envelope: { controlRef?: string; test: boolean; sender?: Identifier; receiver?: Identifier };
  newDoc(target?: { editype: Editype; messageType: string }): Doc;
  emit(doc: Doc, opts?: { toPartner?: string; businessRef?: string; filenameHint?: string }): void;
  chain(doc: Doc, opts?: { alt?: string }): void;           // run doc through another translation
  setBusinessRef(ref: string): void;
  codes: { lookup(list: string, key: string, column?: string): string | null;
           reverse(list: string, value: string, column?: string): string | null;
           require(list: string, key: string, column?: string): string };
  counters: { next(key: string, opts?: { pad?: number; reset?: 'never' | 'daily' | 'yearly' }): string };
  state: { get<T = unknown>(ns: string, key: string): T | null;
           set(ns: string, key: string, value: unknown, opts?: { ttlSeconds?: number }): void;
           delete(ns: string, key: string): void };
  log: { info(msg: string, data?: object): void; warn(msg: string, data?: object): void };
  now(): string;                                            // ISO instant of the run clock
  fmt: { date(v: string | null, from: string, to: string): string | null;
         decimal(v: string | null, places: number): string | null;
         pad(v: string, len: number, ch?: string, side?: 'left' | 'right'): string };
  skip(reason: string): never;                              // input becomes 'discarded'
  fail(code: string, message: string): never;               // MAPPING_FAILED with tenant code
}
// Hook entry points (CR-030)
export type HookKind = 'outboundFilename' | 'routeFilter' | 'envelopeOverride';
export interface HookContext {                              // read-only: no counters, state writes, emit, chain or skip
  readonly route: { code: string };
  readonly partners: { from: PartnerInfo; to: PartnerInfo };
  readonly envelope: { controlRef?: string; test: boolean; sender?: Identifier; receiver?: Identifier };
  codes: MapContext['codes'];
  state: { get<T = unknown>(ns: string, key: string): T | null };
  log: MapContext['log'];
  now(): string;
  fmt: MapContext['fmt'];
  fail(code: string, message: string): never;
}
export interface HookFileInfo {                             // what a filename hook sees about the outbound file
  readonly editype: Editype;
  readonly messageType: string;
  readonly artifactId: string;
  readonly controlRef?: string;
  readonly businessRef?: string;
  readonly filenameHint?: string;                           // from ctx.emit(doc, { filenameHint })
  readonly templateName?: string;                           // the channel template's rendered name, when the channel has one
}
export interface OutboundFilenameHook { kind: 'outboundFilename'; filename(file: HookFileInfo, ctx: HookContext): string }
export interface RouteFilterHook { kind: 'routeFilter'; matches(doc: Doc, ctx: HookContext): boolean }
export interface EnvelopeOverrideHook {
  kind: 'envelopeOverride';
  fields(doc: Doc, ctx: HookContext): Record<string, string>; // field address (ISA06, UNB.S002.0004) to value; only addresses the profile allows
}
export type HookDef = OutboundFilenameHook | RouteFilterHook | EnvelopeOverrideHook;
export function defineHook<H extends HookDef>(def: H): H;
```

Business references: `setBusinessRef` sets the reference of the input document and of each document emitted after it, until it is called again; `emit` with `businessRef` overrides it for that document. Returned documents and those emitted before the first call take the last reference set (Q-770).

Typed paths: `index.d.ts` also exports an empty `interface MessageTypes {}`. `Doc` and `DocNode` take an optional message-type parameter that defaults to `string`, and `MappingDef` passes its `from` and `to` message types to `map`. Grammar-generated types (REQ-GRM-013) augment `MessageTypes`, so wrong paths and fields fail type-checking. Without augmentation every signature is exactly as written above.

## Runtime requirements

- REQ-SCR-001 Compile: `publishMapping` and `testMapping` compile TypeScript with esbuild to one ES2023 script plus a source map. Allowed imports: `@spur/mapping-sdk` (provided by the host) and the tenant’s shared modules under `@lib/*`, bundled at compile time. Any other import fails compilation.
- REQ-SCR-002 Execute in quickjs-emscripten, asyncify variant. One runtime per translate job, one fresh context per document.
- REQ-SCR-003 Limits per document: 64 MB memory (tenant max 256 MB), 5 seconds CPU via interrupt handler, 1 MB stack, 10,000 output documents, chain depth 5, 1,000 state writes. A document's side effects commit in one transaction of at most 100 items (REQ-ENG-005): one per state key written (several writes to one key are one item), one per counter call and one per counter. The documents of a chain share the 100. Over 100 raises `MAPPING_LIMIT`, and no side effect of the document is committed (Q-271). The 5 seconds are the worker thread's own CPU time, which the worker measures with `process.threadCpuUsage()` from the start of the mapping and publishes to the host between bytecode steps, so time spent waiting for a core or for a host reply is not charged (Q-288). Each session runs in a worker thread that is terminated when a per-run wall-clock deadline passes, a backstop for native calls QuickJS cannot interrupt at twice the CPU budget and at least the budget plus 500 ms, not counting async host reads (Q-237, Q-292); its stack is sized so the 1 MB limit is QuickJS's own (Q-235). Breaches raise `MAPPING_TIMEOUT` (CPU or wall clock), `MAPPING_MEMORY` (memory and stack) or `MAPPING_LIMIT` (output documents, chain depth, state writes and side-effect items) (Q-228, CR-026, Q-271).
- REQ-SCR-004 The context exposes only SDK globals. No `fetch`, timers, `process`, file system, `WebAssembly` or environment. `Date` and `Math.random` are replaced with run-clock and seeded versions.
- REQ-SCR-005 `Doc` and `DocNode` run inside the sandbox as plain JavaScript shipped with the SDK runtime. The input tree is passed in as JSON once; outputs come back as JSON once.
- REQ-SCR-006 Side effects are buffered. State writes and counter allocations commit in the translate stage’s transaction and roll back if the mapping fails.
- REQ-SCR-007 Counters are idempotent per artifact: allocations are keyed by artifact id, counter key and call index as counter allocation items in the tracking store (section 7), so a retried document gets the same numbers.
- REQ-SCR-008 Errors thrown in scripts map back to TypeScript file, line and column through the source map, shown in the UI.
- REQ-SCR-009 Determinism: the same input, configuration versions and clock produce byte-identical output.
- REQ-SCR-010 Published mapping versions are immutable. Rules use the latest published version unless pinned. Each translated artifact records the mapping version id.
- REQ-SCR-011 Test bench: test cases hold an input file, a context fixture and an expected output. `testMapping` runs all cases and returns per-case diffs. Publishing is blocked while any case fails, unless an admin overrides with a recorded reason.
- REQ-SCR-012 Hook scripts use the same runtime: outbound filename functions, route filter predicates, envelope field overrides. Hooks get read-only context and no counters or state writes. Entry points: `defineHook` (CR-030).
- REQ-SCR-013 Platform plugins are trusted code: new channel types and editypes are TypeScript packages in the monorepo implementing `ChannelAdapter` or `EditypeCodec`. Tenants cannot upload them.
- REQ-SCR-014 Performance budget: a 1,000-line ORDERS to JSON mapping runs in under 300 ms warm on a 1,024 MB arm64 Lambda. It is measured on that Lambda in P6 (WP-610); if QuickJS misses it there, ADR-004 switches the `ScriptRuntime` port to isolated-vm. Gate G2 records the local benchmark only (D-05, Q-251).
- REQ-SCR-015 A sandbox escape suite (prototype tricks on bridged values, `Function` constructor, infinite loops, memory bombs, huge strings, deep recursion, bridge flooding) MUST stay contained on every build.
