# @spur/script-runtime

Compiles tenant mappings, written in TypeScript against `@spur/mapping-sdk`, to one ES2023 script
plus a source map, and maps script errors back to the TypeScript source (REQ-SCR-001, REQ-SCR-008,
REQ-SEC-007, ADR-004). The package never runs scripts; the sandbox (WP-202) does.

## Compiling

```ts
import { compileMapping } from '@spur/script-runtime';

const result = await compileMapping({
  entry: { path: 'orders-to-json.ts', source },
  libModules: { '@lib/dates': datesSource }, // optional; Q-226
});
if (result.ok) {
  // result.compiledJs, result.sourceMap, result.sdkVersion, result.sourceHash, result.warnings
} else {
  // result.diagnostics: [{ code: 'MAPPING_ERROR', message, file, line, column }], 1-based,
  // columns in UTF-16 code units
}
```

- The input is parsed with Zod; invalid input throws `SpurError` `CONFIG_INVALID` naming the field.
- Mapping errors (syntax errors, disallowed imports, a missing `@lib` module, a file over 1 MB)
  come back as diagnostics. The compiler throws only for internal faults (`INTERNAL`).
- `sourceHash` is the lower-case hex SHA-256 of the entry source (Q-217). `sdkVersion` is the
  `@spur/mapping-sdk` version (`SDK_VERSION`).
- These four fields fill `compiledJs`, `sourceMap`, `sdkVersion` and `sourceHash` of
  `CompiledMappingBundle` and `ScriptBundle` in `@spur/ports`.

### Imports

| Specifier | Result |
| --- | --- |
| `@spur/mapping-sdk` | Not bundled; read from the host binding (see the ABI below). |
| `@lib/<name>` | Bundled from `libModules`; a missing module is a diagnostic at the import. |
| Relative path inside a lib module that stays under `@lib/` | Bundled, as the `@lib/` module it names. |
| Anything else: bare packages, `node:` and Node built-ins, relative paths from the entry, URLs | Diagnostic at the import. |
| `import(...)` (literal or not) | Diagnostic at the call. |
| Any free reference to `require`: calls, `require?.()`, `require.resolve`, `typeof require`, aliases | Diagnostic at the reference. A local binding named `require` is fine. |

`libModules` keys are `@lib/` followed by one or more segments of letters, digits, `_`, `-` and
`.`, none starting with `.` (so no `.` or `..` segments). The entry `path` must not equal a
`libModules` key; the entry and the lib modules are kept apart either way.

Imports are kept as written (`verbatimModuleSyntax`), so an unused or side-effect import is still
checked. Use `import type` for SDK types. Only `MAX_SOURCE_BYTES` (1,048,576 UTF-8 bytes) per file
is accepted; a larger entry or lib file is rejected before esbuild runs (REQ-SEC-007).

Types are stripped, not checked: type checks belong to the editor (WP-206, WP-511).

## Bundle ABI

The compiled script is a classic script (not a module) with no runtime requirements of its own.

1. Before evaluating it, the host sets the global `SDK_BINDING_GLOBAL` (`__spurSdk`) to the
   `@spur/mapping-sdk` binding: an object with the SDK's runtime exports (`defineMapping`,
   `defineHook`). The
   script reads it once, at evaluation time (WP-203 supplies it).
2. The host evaluates the script with the file name `SCRIPT_FILENAME` (`mapping.js`).
3. The script declares one top-level `var` named `SCRIPT_EXPORTS_GLOBAL` (`__spurMapping`). Its
   `.default` is the mapping's default export, normally the `defineMapping` argument with `from`,
   `to` and `map` (WP-202 reads it), or for a hook bundle the `defineHook` argument (CR-030).

## Source locations

- `resolveSourceLocation(sourceMap, { line, column })` maps a 1-based generated position to
  `{ file, line, column }` (the port's `ScriptSourceLocation`), or `null`.
- `mapStackTrace(sourceMap, stack)` rewrites every V8 or QuickJS frame in `mapping.js`
  (`file:line:col`, or `file:line` when the engine gives no column). Other frames stay as they are.
- `topSourceLocation(sourceMap, stack)` returns the first frame that maps, for a script error's
  `location`.

File names in diagnostics and source maps are the entry `path` and the `@lib/<name>` specifiers.
Lines and columns, in diagnostics and in mapped locations, are 1-based; columns count UTF-16 code
units (as JavaScript strings and Monaco do), not bytes or code points.

## Running scripts

```ts
import { createQuickJsRuntime } from '@spur/script-runtime';

const runtime = createQuickJsRuntime({ timer, prelude }); // both optional
const session = await runtime.open(limits); // one per translate job
const result = await session.run(bundle, input, host); // one fresh context per document
await session.close();
```

- `open` validates `ScriptLimits` with Zod (`CONFIG_INVALID`) and starts the session's worker
  thread, which creates one QuickJS runtime with `memoryBytes` and `stackBytes` (REQ-SCR-003,
  Q-237, Q-235). The WASM binary is compiled once per process and the compiled module is passed to
  each worker, which instantiates its own copy. Starting a worker takes about 40 ms (built) to
  70 ms (from source, loaded machine); a warm run pays about 0.4 ms for the thread hop. Runs on a
  session are serialised. An idle worker does not keep the process alive.
- `close` waits for the current run, then terminates the worker. No worker outlives its session.
- A worker that is killed, dies or can't be trusted any more is retired: it is detached from the
  session at once and terminated, and the run's result does not wait for the thread to exit (a
  busy WASM call can take a while to stop on a loaded machine). `close` waits for retired workers.
- If the thread can't be created or the worker fails before it is ready, `open` (or the restart
  after a kill) rejects with `SpurError` `INTERNAL`, with the cause attached, and leaves no worker
  or port behind. A worker that dies mid-run also gives `INTERNAL`, and the next run starts a new
  one.
- `stackBytes` is at most `MAX_STACK_BYTES` (4 MB, the largest value measured to work, Q-252; at
  8 MB the worker fails at setup). A larger value is `CONFIG_INVALID` at `open`.
- Memory per session, for Lambda sizing: about 18 MB RSS at `open` (the worker's isolate and
  QuickJS instance), plus the instance's WebAssembly memory, which can grow to 16 MB plus
  `memoryBytes` and never shrinks (Q-247), plus up to about 30 MB more after a deep recursion,
  because the touched pages of the worker's stack stay committed for the worker's lifetime. The
  stack part grows linearly with `stackBytes` (measured at 1 MB; the worker reserves 48 times
  `stackBytes`).
- `run` validates the bundle and input (`CONFIG_INVALID`), sends the document to the worker, which
  creates a context and evaluates, in order: the bootstrap (fixed `Date` with UTC local time,
  seeded `Math.random`), the bridge `__spurHost`, the prelude, the seal, the bundle (`mapping.js`,
  by the ABI above), then the prelude's entry with the input as JSON. The context is disposed
  after every run. `run` after `close` throws `INTERNAL`.
- The context has the ECMAScript built-ins and the SDK binding only: no `fetch`, timers,
  `process`, `require`, `console`, `WebAssembly` or environment (REQ-SCR-004).
- Local time is UTC whatever the host's `TZ` (REQ-SCR-009): local getters and setters are their
  UTC counterparts, `getTimezoneOffset()` is 0, `new Date(y, m, ...)` reads UTC, and
  `Date.parse` of a date-time without a zone parses it with a UTC zone appended, never reading the
  host's offset. A string with a zone QuickJS knows (`GMT`, `UTC`, `UT`, `Z`, `EST` to `PDT`,
  `CET`, `CEST`, `EET`, `EEST`, `WET`, `WEST`, or a numeric offset after the time) keeps it; and `toString`, `toDateString`, `toTimeString` and the
  `toLocale*String` forms print UTC in QuickJS's own formats (`Tue Dec 22 2026 10:30:00 GMT+0000`,
  `12/22/2026, 10:30:00 AM`).

### The script host

`createScriptHost` builds the `ScriptHost` for one artifact's run (WP-204):

```ts
import { createScriptHost } from '@spur/script-runtime';

const host = createScriptHost({ tenantId, artifactId, config, tracking, clock, logger });
const result = await session.run(bundle, { artifactId, ...input }, host);
await tracking.commitSideEffects(tenantId, artifactId, result.sideEffects); // WP-305
```

- Options are checked with Zod; a bad one is `CONFIG_INVALID` naming the field.
- Code lists come from `config.codeLists`, by `code` (REQ-CL-003). Without a column the list's
  first value column is used. A missing list, key or column is `null`, not an error. `reverse`
  gives the first key, in snapshot order, holding the value.
- `counters.read` is `TrackingStore.getCounter`. `counters.allocation` reads
  `listCounterAllocations` once per artifact (a failed read is tried again on the next call).
  `state.get` is `getState`. The host only reads: `tracking` needs just those three methods, and
  nothing here writes (REQ-SCR-006).
- `now()` is `clock.now()` read once, when the host is built, so `ctx.now()` and the sandbox's
  `Date` stay fixed for the run (REQ-CON-006, REQ-SCR-009). Build one host per document run.
- `log` writes one structured line per kept entry, with `tenantId`, `artifactId`, the level, the
  message length and the number of data fields. Script log text may quote the document, so the
  message and data stay out of the logger (REQ-CON-008); they are in `ScriptResult.logs`.

### Limits and outcomes

| Breach | Outcome |
| --- | --- |
| CPU past `cpuMillis` (interrupt handler, checked again after the run); wall clock past `cpuMillis` plus `WALL_CLOCK_ALLOWANCE_MILLIS` (the worker is terminated, Q-237) | `MAPPING_TIMEOUT` |
| Memory past `memoryBytes` (the WebAssembly memory cap, Q-247); stack past `stackBytes`, also in a bridge call or while reading a thrown value (Q-235) | `MAPPING_MEMORY` |
| `outputs`, `emitted` and `chained` together over `maxOutputDocuments`, or more than `maxOutputDocuments` `ctx.chain` calls (Q-246); more than `maxStateWrites` state writes; `ctx.chain` at `chainDepth === maxChainDepth` | `MAPPING_LIMIT` (Q-228) |
| A counter allocation, state write or chain call in a hook bundle (REQ-SCR-012, Q-232) | `MAPPING_ERROR` |
| A hook bundle's export is not a `defineHook` result of `input.hook.kind`, a mapping bundle is given `input.hook`, or a hook returns an invalid value (CR-030) | `MAPPING_ERROR` (see [Hook runs](#hook-runs)) |
| A `ScriptHost` method throws or rejects (a store outage) | `run` rejects with `SpurError` `INTERNAL` (retryable), cause attached |
| An uncaught error | `MAPPING_ERROR`, or `FIELD_MISSING` / `MAPPING_LIMIT` when the SDK set that `code`; `location` from the source map |
| Prelude output that is not JSON, fails the Zod schema or fails `parseTree` (REQ-CON-003) | `MAPPING_ERROR` |

- The CPU budget reads the injected `timer` (default `performance.now()`). It starts when the
  bundle is evaluated: the bootstrap, bridge, prelude and seal are the host's work and are not
  charged to `cpuMillis` (they have their own 10 s guard, `SETUP_CPU_MILLIS`). Time spent awaiting
  async host reads (counters, state) is not charged. A runaway loop is stopped within about
  250 ms of `cpuMillis` (the tolerance the contract suite uses).
- Memory (Q-247): QuickJS's `setMemoryLimit` counts allocations with `malloc_usable_size`, which
  this build lacks, so it only refuses a single allocation larger than `memoryBytes`. Each worker
  therefore gives QuickJS a `WebAssembly.Memory` capped at the build's initial 16 MB plus
  `memoryBytes`. An error after an allocation found no memory under the cap is `MAPPING_MEMORY`,
  whatever QuickJS managed to throw (it may throw `null`), and so is a trap after it. A worker
  that hit the cap is replaced after the run, since QuickJS's state may be inconsistent.
- Memory and session history (REQ-SCR-009): WebAssembly memory never shrinks, and a large run
  leaves the heap grown and fragmented. So the worker snapshots its instance's memory once the
  runtime is set up, and restores it before every run (pages grown since are zeroed). Every run
  starts from the same bytes, and the same document gets the same outcome whatever the session
  ran before (`test/sandbox/memory-history.test.ts`). The copy costs about 1 ms per run.
- What fits: the input tree counts against `memoryBytes`, because it crosses into the sandbox as
  JSON text and is parsed there (about 1 MB per 1,000 ORDERS lines). Measured with the section 10
  example (ORDERS D96A to JSON, a LIN and a QTY per line, about 7 MB per 1,000 lines in all): at
  the 64 MB default, 8,500 lines map and 9,000 lines end `MAPPING_MEMORY`; at 32 MB, 5,000 lines
  map. A 1,000-line order fits at 16 MB.
- Bridge breaches (state writes, hook writes, `ctx.chain` at a limit, host failures) are fatal:
  the run is interrupted even if the script catches the error. A host failure shows the script
  only a generic message, never the host's text.
- The CPU budget is enforced from the host: every 10 ms it reads the timer and, past the budget,
  sets a shared flag that the worker's interrupt handler reads.
- QuickJS cannot interrupt one long native call (`JSON.parse` of a huge text). Each run therefore
  has a wall-clock deadline of `cpuMillis` plus `WALL_CLOCK_ALLOWANCE_MILLIS` (500 ms), counted
  from the start of the bundle and leaving out awaited host reads; the setup has its own,
  `SETUP_CPU_MILLIS` plus the allowance (a breach is `INTERNAL`). Past the deadline the host
  terminates the worker: the outcome is `MAPPING_TIMEOUT` with no outputs or side effects, and the
  session starts a new worker for its next document. Other sessions have their own workers and
  are not affected (Q-237).
- Thrown values are described inside the sandbox (`__spurDescribe`), so their getters run under
  the script's limits, never in the host.
- Side effects are returned only for `ok` and `skip`; every other outcome returns
  `{ counters: [], state: [] }` (REQ-SCR-006). Logs are returned for every outcome.
- Logs keep at most `MAX_LOG_ENTRIES` (1,000) entries and `MAX_LOG_BYTES` (1 MB of message and
  data JSON) per document; later entries are dropped and one warning entry gives the count (Q-228).
  Kept entries also go to `ScriptHost.log`.
- The worker's stack (`resourceLimits.stackSizeMb`) is `WORKER_STACK_FACTOR` (48) MB per MB of
  `stackBytes`, so QuickJS's own check fires first, even for getters, proxies and deeply nested
  `eval` source, and the instance is kept (Q-235). A QuickJS stack overflow is catchable inside
  the script, except in two places where it is fatal and gives `MAPPING_MEMORY`: a bridge call
  made with less than `stackBytes / 16` of the stack left (so recursion through host calls cannot
  swallow the overflow), and a getter that overflows while the thrown value is described.
- Fallback: if V8's own stack still runs out in the worker, the run is `MAPPING_MEMORY` and the
  worker is replaced, since its instance may be inconsistent. Tests shrink the stack to exercise
  this path through `createQuickJsRuntimeForTests` in `src/sandbox/runtime.ts`. Its other hook,
  `workerUrl`, swaps in a stand-in worker to test the host's handling of failures. Neither hook is
  exported from the package, so production code cannot load another worker script.

### Hook runs

A bundle of kind `hook` (REQ-SCR-012, CR-030) runs in the same sandbox, with the same memory, CPU
and stack limits as opened. `maxOutputDocuments`, `maxChainDepth` and `maxStateWrites` are 0 for
it, whatever the session's limits (`hookLimits`, CR-030 "Limits"). A hook never ends
`MAPPING_LIMIT` (SPEC-Q-390): the bridge refuses its counter, state write and chain calls, a result
with documents is refused as such, and any other `MAPPING_LIMIT` becomes `MAPPING_ERROR`.

- **Input.** `input.hook` is required (`run` rejects with `CONFIG_INVALID` without it), and an
  `outboundFilename` hook also needs `input.hook.file` (`HookFileInfoData`). A mapping bundle given
  `input.hook` ends `MAPPING_ERROR` without running.
- **Entry.** The default export must be a `defineHook` result (the SDK runtime remembers what its
  `defineHook` returned) whose `kind` equals `input.hook.kind`. The runtime then calls
  `filename(file, ctx)` with a frozen copy of `input.hook.file` (`input.document` is not read),
  `matches(doc, ctx)` or `fields(doc, ctx)` with the input document as the hook's own `Doc`.
- **Context.** `HookContext` has `route`, `partners`, `envelope`, `codes`, `state.get`, `log`,
  `now`, `fmt` and `fail`, nothing else: `emit`, `chain`, `skip`, `newDoc`, `counters`,
  `state.set` and `state.delete` are `undefined`. A hook that reaches the bridge's counter or
  state writes anyway ends `MAPPING_ERROR` (fatal, even when caught).
- **Result.** `outcome: { kind: 'ok' }` with `hookValue`, the logs, and empty `outputs`,
  `emitted`, `chained` and side effects.

Return checks, done by the host on the prelude's result before it leaves the session (the prelude
checks the type first, but is not trusted):

| Kind | `hookValue` must be |
| --- | --- |
| `outboundFilename` | a string that passes the remote filename rule of `@spur/domain` (`isRemoteFilename`: non-empty, not `.` or `..`, at most 255 characters, none of the characters `/`, `\`, `:`, `*`, `?`, `"`, `<`, `>`, the vertical bar or control characters), the rule `renderFilename` in packages/channels uses |
| `routeFilter` | `true` or `false`, no coercion |
| `envelopeOverride` | a plain object of string values whose keys are envelope field addresses (Q-387): X12 `^[A-Z][A-Z0-9]{1,2}[0-9]{2}$` (`ISA06`), EDIFACT segment, optional composite and element joined by dots (`UNB.S002.0004`, `UNB.0026`). Whether the profile allows an address is the caller's check (WP-321) |

A value that fails is `MAPPING_ERROR`; the message names the hook kind and the rule, never the
value. Its `location` is the hook function's `return`: the prelude sends the function's source
text, the host finds it in the compiled bundle and maps the position through the source map. With
exactly one `return` that is the location; an arrow function without one points at its
expression; otherwise the function itself. Source text over 64 KiB (`MAX_HOOK_SOURCE`, checked
by the prelude and again by the host) gives no location.

Hook errors (CR-030 decision 3, SPEC-Q-390):

| Cause | Outcome |
| --- | --- |
| A thrown error, a wrong export or kind, an invalid return, a counter allocation, state write or `chain` bridge call, documents in the result, and any other limit or `code` the SDK or a forged result reports (`MAPPING_LIMIT` included) | `MAPPING_ERROR` |
| CPU or wall clock past the limit | `MAPPING_TIMEOUT` |
| Memory or stack past the limit | `MAPPING_MEMORY` |
| `ctx.fail(code, message)` | `fail` (the caller's `MAPPING_FAILED` with the tenant code) |
| `doc.require` on a missing field | `FIELD_MISSING` |

Every error outcome carries the TypeScript `location` when the stack or the source map gives one.
The engine callers (WP-319 to WP-321) add the hook kind to the error details.

### Host bridge

The seal defines `__spurHost`, `__spurInvoke` and `__spurDescribe` as non-writable,
non-configurable globals, but in this QuickJS build `configurable: false` does not hold: a bundle
can replace any of them with `Object.defineProperty` at its top level. It can also replace
`JSON.stringify`, which the SDK prelude uses to write its result. Two things keep this harmless:

- the SDK captured the bridge, and the worker took handles to `__spurInvoke` and
  `__spurDescribe`, before the bundle ran, so replacing the globals changes only the script's own
  calls;
- a script can still forge the whole result JSON the host receives, so the host trusts none of
  it. It re-checks every field (`checkPreludeResult`): the Zod shape, `maxOutputDocuments` over
  outputs, emitted and chained documents, `maxChainDepth`, every tree with `parseTree`, and that
  no more chained documents come back than `ctx.chain` calls the host accepted on the bridge.
  Logs, counters and state writes never come from the result: the host buffers them from bridge
  calls. `test/escape/forged-results.test.ts` forges each of these.

`__spurHost`'s functions take and return primitives only; objects
are refused with a `TypeError`, and every argument is validated with Zod on the host side. Each
call is a blocking hop to the main thread: the worker posts the call, waits on a shared
`Int32Array` with `Atomics.wait`, and reads the reply with `receiveMessageOnPort`. Limits, buffering,
Zod validation and `ScriptHost` calls all stay on the host. Since the worker runs tenant code,
every message it sends is parsed with Zod (`messages.ts`) before the host acts on it. A malformed
message, a message for another run or an empty report ends the run with `INTERNAL` and replaces
the worker. A message left over from a run that has already ended is ignored.

| Function | Host side |
| --- | --- |
| `lookup(list, key, column?)`, `reverse(list, value, column?)` | `host.codes` |
| `now()` | `host.now()` |
| `log(level, message, dataJson?)` | capped, then `host.log` |
| `chain()` | called by `ctx.chain` first; `MAPPING_LIMIT` at `chainDepth === maxChainDepth`; refused in a hook (`MAPPING_ERROR`) |
| `counterNext(key, reset?)` (async) | adds the reset suffix (`key@CCYYMMDD` daily, `key@CCYY` yearly) from `host.now()` (Q-240), then `host.counters.allocation`, else `host.counters.read` plus one per call; buffered as a `CounterCall` |
| `stateGet(ns, key)` (async) | `host.state.get`, overlaid with this document's writes; JSON text or null |
| `stateSet(ns, key, json, ttlSeconds?)`, `stateDelete(ns, key)` (async) | buffered as a `StateWrite` with `expectVersion` from `host.state.get`; values at most 64 KB. Only the last write per key is kept, in the place of the first and with the version read before it, so `commitSideEffects` (one write per key) accepts the buffer; `maxStateWrites` still counts every call |

Counter keys and state namespaces and keys are at most `MAX_NAME_BYTES` (512) UTF-8 bytes and
contain no `#` (the tracking key separator) or `@` (the reset suffix, Q-240); anything else is a
`TypeError` in the sandbox (`MAPPING_ERROR`), never a store error.

The worker blocks while the host awaits an async read, so the SDK calls stay synchronous for the
mapping. Q-248: one read pending longer than `hostReadTimeoutMillis` (a runtime option, default
`HOST_READ_TIMEOUT_MILLIS`, 10 s) makes `run` reject with `SpurError` `INTERNAL` (retryable); the
blocked worker is replaced, and the read's late result is ignored. The `ScriptHost`'s store
clients should time out well before this (WP-204, WP-305). The QuickJS build is still the asyncify variant (REQ-SCR-002); the bridge does not need
its suspensions.

### The prelude slot

The prelude is the in-sandbox SDK runtime. The default is `SANDBOX_PRELUDE` from
`@spur/mapping-sdk/sandbox-prelude` (WP-203): `Doc`, `DocNode`, `Decimal` and the context core
over the edi-core path engine, and the context services (`codes`, `counters`, `state`, `log`,
`now`, `fmt`, WP-204) over the bridge. `MINIMAL_PRELUDE`, the WP-202 stand-in, stays exported for tests. It costs
about 11 ms per document to evaluate (the bundle is about 50 KB, two thirds of it decimal.js);
quickjs-emscripten 0.32 has no API to reuse compiled bytecode across contexts. A prelude is a
classic script that:

1. Reads the bridge from `globalThis.__spurHost`.
2. Sets `globalThis.__spurSdk` to the SDK binding (`{ defineMapping, defineHook }`, see the ABI).
3. Sets `globalThis.__spurPrelude = { run(mapping, inputJson) }`. The host captures `run` before
   the bundle is evaluated, so the bundle cannot replace it.

`run` is called once with the bundle's `__spurMapping.default` (checked to be an object with a
`map` function or a `kind`) and the input as JSON text:

```ts
{ document: ScriptDocument, context: ScriptContextData, chainDepth: number,
  limits: { maxOutputDocuments: number, maxChainDepth: number }, kind: 'mapping' | 'hook',
  hook?: { kind: HookKind, file?: HookFileInfoData }, trackReads?: true }
```

It returns JSON text of
`{ outcome: { kind: 'ok' } | { kind: 'skip', reason } | { kind: 'fail', tenantCode, message },
outputs, emitted, chained, businessRef?, hook? }`, with documents shaped like `ScriptOutputDocument` and
`ScriptChainedDocument`. Anything else it throws is an uncaught error; set `code` to
`FIELD_MISSING` or `MAPPING_LIMIT` for those outcomes. The host re-checks every limit and every
tree, so a prelude may stop early but never has to be trusted. A hook run returns empty document
lists and, when the hook returned, `hook: { value?, problem?, source? }`: the value when it has its
kind's type, otherwise `problem` naming the type it had, and the hook function's source text for
the location (see [Hook runs](#hook-runs)).

`trackReads` is set only for a host the test bench marked with `trackReads(host, recorder)`
(`src/sandbox/reads.ts`, WP-205 part 2). The prelude then adds `reads: { reads: [path, field][],
incomplete?: true }`: the input fields the mapping read, by structure path and field address
without repeats, at most 4,096 of them. The host checks the list with `parseTrackedReads`
(`src/sandbox/messages.ts`) and hands it to the recorder; it never reaches `ScriptResult`, and a
missing or invalid list is dropped, never an error. Translate runs do not track reads.
