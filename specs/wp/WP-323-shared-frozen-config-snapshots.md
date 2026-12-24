# WP-323: Config snapshots shared and frozen, not copied per call
Phase: P3 · Packages: packages/config-compiler (`src/snapshots.ts`, `src/loader.ts`), and the callers that change a returned snapshot, in packages/engine, packages/channels and apps/api · Depends on: WP-012, WP-301
Requirements: REQ-ARC-006, REQ-ENG-002, REQ-CON-006; section 4 `ConfigSnapshots` port; review finding R-03

## Goal
`ConfigSnapshots.current` stops deep-copying the tenant's whole config on every call. It caches one deep-frozen snapshot per tenant and version and returns that object. Every stage job, every received file, every `http-in` request before authentication, and runs, dry runs, ingest and resend then pay a pointer read instead of a copy whose cost grows with the tenant's config. A caller that changed the returned object now fails loudly in tests, and is fixed to copy only what it changes.

## Inputs
- `packages/config-compiler/src/snapshots.ts`: `current` returns `structuredClone` on both paths (cache hit and fresh load). The comment promises a copy; the port does not.
- `packages/config-compiler/src/loader.ts`: `createSnapshotLoader`; with a TTL it clones on read and on store. Its comment promises "a copy the caller may change".
- `packages/ports/src/config.ts` (frozen): `ConfigSnapshots.current(tenantId): Promise<CompiledConfig>`. Its comment does not promise a copy, so the port does not change.
- Hot-path callers named by the review: `packages/engine/src/handler.ts` (`loadConfig` through the loader, no TTL), `packages/engine/src/receive/sink.ts`, `packages/channels/src/http-in/handler.ts`, `packages/channels/src/http-out/adapter.ts` (`storeResponse`), and the run, dry run, ingest and resend paths in packages/engine and apps/api.

## Deliverables
1. **Snapshots.** The snapshot cache stores each loaded `CompiledConfig` deep-frozen (`Object.freeze` over every nested object and array) and `current` returns it without a copy. Overlapping loads of one version still download once. The comments in `snapshots.ts` and `loader.ts` say the result is shared and read-only.
2. **Loader.** `createSnapshotLoader` returns the shared object on both paths. Its pointer TTL default stays 0, so the time a config change takes to reach a worker does not change.
3. **Callers.** Every caller that writes into a returned snapshot, or into an object reached from it (sorting an array in place, filling defaults, deleting keys), is found by running the full test suite with the frozen snapshot and by a search, and changed to copy only the part it changes. Strict-mode ESM makes such a write throw `TypeError`, so a missed caller fails its tests rather than corrupting the cache.
4. **Type.** Where a module receives a snapshot, its local type is the deep read-only form of `CompiledConfig` where that is a one-line change; the frozen port type stays as it is.

## Acceptance criteria
- [ ] AC1 Two calls to `current` for the same tenant and version return the same object (`toBe`), and `structuredClone` is not called on that path (spy) (R-03).
- [ ] AC2 The returned snapshot and its nested objects and arrays are frozen: assigning to a nested field, pushing to a nested array and deleting a key throw `TypeError`.
- [ ] AC3 After a new version is published, `current` returns the new version's object; the old object is unchanged (REQ-ARC-006).
- [ ] AC4 Ten overlapping `current` calls for an uncached version download the snapshot once (existing behaviour kept).
- [ ] AC5 The loader with a TTL and a fake clock returns the same object within the TTL, and reads the pointer again after it (REQ-CON-006).
- [ ] AC6 The full test suite passes with frozen snapshots, including the engine stage tests, the `http-in` and `http-out` tests, the API dry run, run and resend tests, and the holdout-runner unit tests. Each caller changed in deliverable 3 has a test that would throw on main's code with a frozen snapshot.
- [ ] AC7 A micro-benchmark in the test suite (not timed in CI) shows `current` on a cached 5 MB synthetic snapshot taking no copy; the PR reports the before and after figures.

## Test plan
- Unit tests in `packages/config-compiler` for AC1 to AC5.
- The existing suites across packages for AC6.
- Test names carry the ids, for example `R-03 REQ-ARC-006 current returns the cached snapshot without a copy`.

## Out of scope
- A non-zero pointer TTL for workers. The review suggested a few seconds; it would delay config changes reaching workers, which no requirement asks for. A later package can add it with a measurement.
- Any change to `packages/ports/src/config.ts`.

## Size
About 300 to 600 changed lines, depending on how many callers change the snapshot.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
