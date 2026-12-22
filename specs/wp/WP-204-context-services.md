# WP-204: Context services: codes, counters, state, clock, log
Phase: P2 · Packages: packages/script-runtime (host side), packages/mapping-sdk (runtime only; index.d.ts stays frozen) · Depends on: WP-010, WP-012, WP-202, WP-203, WP-529
Requirements: REQ-SCR-004, REQ-SCR-006, REQ-SCR-007, REQ-SCR-009, REQ-SCR-012, REQ-CNT-001, REQ-ST-001, REQ-CL-003, REQ-CON-006; section 10 `MapContext` members `codes`, `counters`, `state`, `log`, `now`, `fmt`; section 7 counter allocation and state entry items

## Goal
Mappings can use every remaining `MapContext` service. Inside the sandbox, `ctx.codes`, `ctx.counters`, `ctx.state`, `ctx.log`, `ctx.now()` and `ctx.fmt` are implemented in the SDK runtime and call the host only through the WP-202 bridge. On the host, `createScriptHost` implements the frozen `ScriptHost` port over the tenant's config snapshot (code lists), the `TrackingStore` (counter and state reads, counter allocations already made for this artifact) and the `Clock` port. Writes never reach a store during a run: counter allocations and state writes are buffered in `ScriptResult.sideEffects` (REQ-SCR-006), and a retried document gets the same counter numbers (REQ-SCR-007). Committing the buffer stays with the translate stage (WP-305); this package proves that committing it with `TrackingStore.commitSideEffects` gives the required behaviour.

The dependency on WP-203 is added to section 18's list (WP-010, WP-202) because these services extend the runtime and prelude WP-203 delivers. WP-012 is cited for the `CompiledCodeList` shape in the snapshot.

## Inputs
- Section 10 (`MapContext`, REQ-SCR-004, 006, 007, 009, 012), section 12 (REQ-CNT-001, REQ-ST-001, REQ-CL-003), section 7 (counter allocation item `CTR#<key>#<callIndex>`, state entry item).
- Frozen ports: `ScriptHost`, `ScriptInput`, `ScriptResult` (`packages/ports/src/script-runtime.ts`); `SideEffects`, `CounterCall`, `StateWrite`, `StateEntry`, `TrackingStore.getCounter`, `listCounterAllocations`, `getState`, `commitSideEffects` (`packages/ports/src/tracking.ts`); `CompiledCodeList` (`packages/ports/src/config.ts`); `Clock`.
- WP-010: memory and DynamoDB `TrackingStore` adapters with `commitSideEffects` (all or nothing, `CONFLICT` when a counter moved).
- WP-202: bridge, limits (`maxStateWrites`), hook read-only rule. WP-203: runtime, prelude, context core.
- Decided (2026-12-22): Q-228 (`codes.require` miss is `MAPPING_ERROR`; log bounds as in WP-202), Q-231 (`fmt` semantics as read), Q-232 (hooks are read-only; no hook entry point yet).

## Deliverables
- In the SDK runtime (`packages/mapping-sdk/src/runtime/`):
  - `ctx.codes.lookup(list, key, column?)`, `reverse(list, value, column?)`, `require(list, key, column?)`. A missing entry gives `null`; `require` on a miss ends the run with `MAPPING_ERROR` naming list and key (Q-228). Without `column`, the list's first value column is used.
  - `ctx.counters.next(key, { pad?, reset? })`: reads the counter through the host, numbers calls per key within the document (`callIndex` from 0), reuses an allocation already recorded for this artifact, key and call index (REQ-SCR-007), and otherwise returns the current value plus one plus the earlier calls to the same key in this document. `reset: 'daily' | 'yearly'` adds a date suffix from the run clock to the key (REQ-CNT-001). `pad` left-pads with zeros. Each call is buffered as a `CounterCall`.
  - `ctx.state.get(ns, key)` sees the document's own buffered writes first, then the host's stored entry. `set(ns, key, value, { ttlSeconds? })` and `delete(ns, key)` are buffered as `StateWrite`s with `expectVersion` from the entry read (null when it did not exist). A value over 64 KB serialized ends the run with `MAPPING_ERROR` (REQ-ST-001). The count of writes is subject to `maxStateWrites`; a breach is `MAPPING_LIMIT` (WP-202, Q-228).
  - `ctx.log.info` and `ctx.log.warn` pass entries to `host.log` and into `ScriptResult.logs`, within the WP-202 bounds.
  - `ctx.now()` returns `host.now()` (REQ-SCR-004, REQ-SCR-009).
  - `ctx.fmt.date(v, from, to)`, `fmt.decimal(v, places)`, `fmt.pad(v, len, ch?, side?)`, per Q-231: date formats use the grammar format language of `packages/grammar/src/format.ts` (`CCYY`, `YY`, `MM`, `DD`, `HH`, `mm`, `SS`, `dd`, optional parts) plus the keyword `ISO` for ISO 8601; `null` in gives `null` out; a value that does not match `from` ends the run with `MAPPING_ERROR`; `fmt.decimal` rounds half up with decimal.js, never float arithmetic; `fmt.pad` pads with a space on the left by default.
  - For hook bundles, `counters.next`, `state.set` and `state.delete` raise `MAPPING_ERROR` (REQ-SCR-012).
- In `packages/script-runtime`:
  - `createScriptHost({ tenantId, artifactId, config, tracking, clock, logger })` returning a `ScriptHost`: code lists from `config.codeLists` (REQ-CL-003), counter reads with `getCounter`, idempotent allocations from `listCounterAllocations` (loaded once per artifact), state with `getState`, `now()` from the `Clock` port as an ISO instant fixed for the run (REQ-CON-006), and `log` to the structured logger with `tenantId` and `artifactId` but never payload content (REQ-CON-008).
  - Inputs validated with Zod; a missing code list is a `null` lookup, not an error.

## Acceptance criteria
- [ ] AC1 `codes.lookup`, `reverse` and `require` return the snapshot's values for a default and a named column; a miss gives `null`, and `require` ends the run with `MAPPING_ERROR` naming list and key (section 10, REQ-CL-003).
- [ ] AC2 A mapping that calls `counters.next('inv')` twice, writes state and then calls `ctx.fail` returns outcome `fail` with empty `sideEffects`; the memory tracking store's counter and state are unchanged afterwards (section 18 minimum "Side effects roll back on failure", REQ-SCR-006).
- [ ] AC3 A document that calls `counters.next('inv')` twice returns `CounterCall`s with call indexes 0 and 1 and consecutive values. After `commitSideEffects`, running the same artifact again returns the same two values, and the counter does not move (section 18 minimum "idempotent counters", REQ-SCR-007).
- [ ] AC4 Two different artifacts committed one after the other get distinct, increasing values. Committing a buffer whose counter moved in between fails with `CONFLICT` from the store (REQ-SCR-007, REQ-CNT-001).
- [ ] AC5 `reset: 'daily'` and `'yearly'` use keys with the run clock's date suffix, so a new day starts again at 1; `pad: 6` gives `000001` (REQ-CNT-001).
- [ ] AC6 `state.set` then `state.get` in the same document returns the buffered value; `delete` then `get` returns `null`. The buffered writes carry `expectVersion` from the stored entry, and committing after another writer changed the entry fails with `CONFLICT` (REQ-ST-001, REQ-SCR-006).
- [ ] AC7 A state value over 64 KB serialized ends the run with `MAPPING_ERROR` (REQ-ST-001).
- [ ] AC8 `ctx.now()` and `new Date()` inside the mapping both equal the `Clock` instant given to `createScriptHost`; running twice with the same clock, input and config gives byte-identical output (REQ-SCR-004, REQ-SCR-009).
- [ ] AC9 `log.info` and `log.warn` entries appear in `ScriptResult.logs` and in the host logger with tenant and artifact ids, and the logger output contains no input field values (REQ-CON-008).
- [ ] AC10 `fmt.date('20261222', 'CCYYMMDD', 'ISO')` gives `2026-12-22`; `fmt.date(null, ...)` gives `null`; `fmt.decimal('2.345', 2)` gives `2.35`; `fmt.pad('7', 3, '0')` gives `007` (Q-231).
- [ ] AC11 A hook bundle can call `codes.lookup`, `state.get` and `now`, and gets `MAPPING_ERROR` from `counters.next`, `state.set` and `state.delete` (REQ-SCR-012).
- [ ] AC12 The full section 10 example mapping, including `ctx.codes.lookup` and `ctx.fmt.date`, runs in the sandbox on the ORDERS golden input with a host over a memory tracking store and a snapshot holding the `uom` code list, and produces the expected `acme_order_v1` tree (section 10).
- [ ] AC13 The `ScriptHost` built by `createScriptHost` exposes no method that writes to the tracking store, checked by a test using a tracking store whose write methods throw (REQ-SCR-006).

## Test plan
- Integration tests in `packages/script-runtime/test/context/` with the QuickJS runtime, the real prelude, the memory `TrackingStore` from `packages/adapters-local` and a hand-built `CompiledConfig` (AC1 to AC9, AC11 to AC13). The DynamoDB adapter is not needed: commit semantics come from the shared tracking contract suite of WP-010.
- `fmt` cases (AC10) in the SDK conformance suite, so they run in Node and the sandbox.
- Test names carry ids, for example `REQ-SCR-007 a retried artifact gets the same counter values`.

## Out of scope
- Committing side effects in the translate stage, run counts and stage transitions (WP-305).
- Counter admin views and resets (P5). Control-number counters for envelopes (WP-306).
- Any change to `ScriptHost` or the SDK contract: a gap means a CR and stop.

## Size
About 1,300 lines with tests. If it runs over, deliver part 1 (codes, counters, state, log, now, `createScriptHost`; AC1 to AC9, AC11, AC13) and stop; part 2 is `fmt` and the full section 10 example (AC10, AC12).

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
