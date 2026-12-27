# WP-608k: esbuild and its arm64 binary in the bundles of the functions that compile mappings
Phase: P6 · Packages: infra/cdk (`src/functions/bundle.ts`, `src/functions/task-image.ts`, the entry lists in `src/stacks/`, tests), and `pnpm-workspace.yaml` (`supportedArchitectures` only, Q-926) · Depends on: WP-602, WP-602b, WP-720, WP-709b
Requirements: REQ-ARC-005 (bundles built offline; local entry points and Lambda handlers run the same code); REQ-SCR-001 (`publishMapping` and `testMapping` compile with esbuild); REQ-API-009 (config import as a run, WP-720's `import` function recompiles every mapping); WP-602 deliverable 2 (arm64 ESM bundle built with esbuild) and AC11; section 17 "Phase gates" (G6: holdout set D on staging) and the dependency license gate; Q-926, Q-927

> Planned on 2026-12-27 at the spec owner's request, to land before G6. The review of #388 (WP-721)
> bundled the `migrate` entry with `bundleEntry`, copied the asset outside the repo and ran a
> compile: it failed with `INTERNAL: The mapping compiler failed unexpectedly`, caused by esbuild's
> own error "The esbuild JavaScript API cannot be bundled. Please mark the "esbuild" package as
> external…". `bundleEntry` inlines esbuild's JavaScript API (its `external` list is only
> `OPTIONAL_NATIVE`, `['cpu-features', '*.node']`), and no asset ships the `@esbuild/linux-arm64`
> binary the arm64 functions would need. esbuild looks for the binary only on the first `build`
> call, so every handler loads and the fault shows at the first compile. On AWS this breaks mapping
> publish and drafts (`api`), bundle import (`import`) and, once #388 merges, `recompile-mappings`
> (`migrate`). Local and CI tests miss it: they run inside the repository, where `node_modules`
> holds esbuild and the host's binary. Most set D scenarios publish mappings, so G6 would fail for
> an infrastructure reason.

## Goal
Every function that compiles mapping scripts ships esbuild as a package, not inlined, with the
`linux-arm64` binary of the same version beside it, and a compile run from its asset, outside the
repository, succeeds. Functions that do not compile ship no esbuild binary and no inlined esbuild.
A test fails if any bundled entry that reaches `@spur/script-runtime` inlines esbuild, so a new
entry or a new compile path cannot bring the fault back. Everything is proven offline by bundle
and synth tests; nothing deploys (Q-690).

## Inputs
- PR #388's review comment (the repro above, "Required changes" item 2 and its fix sketch).
- `infra/cdk/src/functions/bundle.ts`: `FunctionEntry`, `OPTIONAL_NATIVE`, `bundleEntry`,
  `sandboxFiles` (how the QuickJS packages are copied into `node_modules`, the pattern to follow),
  `isRuntimeFile`, `bundledFunctionCode`.
- The entries: `API_FUNCTION_ENTRIES` and `apiEntryFor` (`src/stacks/api-stack.ts`),
  `FUNCTION_ENTRIES` (`src/stacks/workers-stack.ts`), `RECEIVE_EVENT_ENTRY`
  (`src/stacks/inbound-stack.ts`), `MIGRATE_FUNCTION_ENTRY` (`src/stacks/migrate-stack.ts`), the
  analytics entry (`src/stacks/analytics-stack.ts`) and `LARGE_TASK_ENTRY`
  (`src/functions/task-image.ts`, the Fargate task image, built from the same bundle).
- `packages/script-runtime/src/compile.ts` (static `import { build } from 'esbuild'`) and
  `src/index.ts`, which re-exports `compileMapping` beside `createQuickJsRuntime`. Because of this
  barrel, nearly every entry reaches `compile.ts` (through `@spur/adapters-aws`,
  `@spur/engine` or `apps/api/src/sources/`) even when it never compiles.
- Call sites of `compileMapping` today: `apps/api/src/sources/mappings.ts` (publish, drafts,
  test runs) and `apps/api/src/sources/bundle-recompile.ts` (import); after #388 also
  `apps/worker/src/lambda/recompile-mappings.ts` (through `bundle-recompile.ts`).
- `infra/cdk/test/bundle.test.ts` (WP-602 AC11: bundle to a temp dir outside the repo, run a
  probe with `execFileSync` and a minimal environment).
- `pnpm-lock.yaml`: `esbuild@0.28.2` (the catalog version, `pnpm-workspace.yaml`) with its optional
  `@esbuild/linux-arm64@0.28.2`, both with integrity hashes. Older esbuild versions in the lockfile
  (0.18.20, 0.25.12) belong to other tools and must not be picked up.
- Lambda limits: 250 MB unzipped for a function's code and layers; the functions are
  `Architecture.ARM_64` (`src/constructs/spur-function.ts`).

## Deliverables
1. **Which entries compile.** `FunctionEntry` gets a field (for example `compiles: boolean`)
   saying the entry runs `compileMapping`. Audit every entry by its call sites, not by its
   imports, and set it on those that compile: expected `api` (both forms from `apiEntryFor`) and
   `import`; `migrate` per deliverable 6. The PR lists every entry and the audit result. One
   exported list of every entry the app bundles (Lambda functions and the `large` task image) is
   the single source the guard of deliverable 4 walks.
2. **esbuild as a shipped package in the entries that compile.** For those entries `bundleEntry`
   marks `esbuild` external and copies into the asset's `node_modules` the `esbuild` package and
   the `@esbuild/linux-arm64` package, both resolved from `@spur/script-runtime` (as
   `sandboxFiles` resolves the QuickJS packages), so the versions are the lockfile's
   (`0.28.2` today) and match each other. The mechanism is the builder's choice within these rules:
   - **Offline** (REQ-ARC-005): synth and bundle read only the installed `node_modules`; no
     download, no `npm install`, no registry access, no `postinstall` run inside the asset.
   - **Pinned to the lockfile**: no version is written in infra code; the copied packages are the
     ones pnpm installed from `pnpm-lock.yaml`, and the bundle fails with a clear error naming the
     package if `@esbuild/linux-arm64` is not installed or its version differs from `esbuild`'s.
   - **No new runtime dependency** beyond packages already in the lockfile, unless the license
     gate passes and the PR says why. Getting the arm64 package installed on a non-arm64 host is
     decided by Q-926: pnpm's `supportedArchitectures` in `pnpm-workspace.yaml`
     (`os: [current, linux]`, `cpu: [current, arm64]`), with the lockfile unchanged. The PR
     measures and reports the install size and time cost locally and on CI.
   - The asset must not rely on `esbuild/bin/esbuild`, which esbuild's install script may have
     replaced with the host's binary; the shipped binary is the `@esbuild/linux-arm64` one, and its
     executable bit is kept in the asset.
   - Copy only run-time files (`isRuntimeFile`), keeping licences.
3. **Entries that do not compile stay as they are, with no binary.** Their asset holds no
   `@esbuild/*` package and no `esbuild` package. Their bundle must not inline esbuild either
   (deliverable 4). As decided by Q-927, `bundleEntry` resolves `esbuild` in those entries to a
   small module in `infra/cdk` whose exports throw an `Error` saying the mapping compiler is not
   shipped with this function, so their handlers load and behave as today and any unforeseen
   compile fails loudly instead of with esbuild's bundling error. No product code
   (`packages/`, `apps/`) changes; `@spur/script-runtime` keeps its static import. Giving the
   compiler its own `@spur/script-runtime` subpath export, so the stub can go, is a P7 follow-up.
4. **The guard.** A test bundles every entry of deliverable 1's list (esbuild `metafile`, or an
   equivalent record of the inputs `bundleEntry` returns or writes) and fails, naming the entry, if
   an entry whose inputs include `packages/script-runtime` has any input under an `esbuild`
   package, or if its output contains esbuild's "cannot be bundled" marker. A second assertion
   fails if a synthesized function or task uses an entry missing from that list, so a new entry
   cannot skip the guard.
5. **Pinned set.** A test pins exactly which entries carry esbuild: the set of entries with
   `compiles` true equals the expected names, each of their assets holds `node_modules/esbuild` and
   `node_modules/@esbuild/linux-arm64`, and every other entry's asset holds neither.
6. **The `migrate` function and WP-721.** `recompile-mappings` (#388) is covered either way:
   - If #388 has merged when the builder starts, or before this package's PR merges (rebase
     then), this package sets `compiles` on `MIGRATE_FUNCTION_ENTRY` and AC1, AC2 and AC5 include
     `migrate`.
   - If this package merges first, WP-721 follows up: on rebase the guard of deliverable 4 fails
     for `migrate` (it then reaches `script-runtime` and would inline esbuild), and WP-721's PR
     sets `compiles` on `migrate` and adds it to the pinned set. This package's PR says which case
     happened, and in the second case comments on #388 with the one-line change it needs.
7. **README** (`infra/cdk/README.md`, "Synth" section): two or three sentences on which functions
   ship esbuild and why, and the `supportedArchitectures` install requirement.

## Acceptance criteria
- [ ] AC1 REQ-SCR-001 REQ-ARC-005: for each entry with `compiles` true, a test bundles it with the
  real `bundleEntry`, copies the asset to a temp folder outside the repository (realpath under the
  OS temp dir) and runs a real compile there, in a child process with a minimal environment
  (`PATH` only plus the placeholder `aws` variables of `bundle.test.ts`, no `NODE_PATH`, no
  `ESBUILD_BINARY_PATH`). The compile is `compileMapping` on a minimal valid mapping that imports
  `@spur/mapping-sdk`, run from a probe bundled with the same entry options and placed in the
  asset's `dist/`, so it resolves `esbuild` through that asset's `node_modules` exactly as the
  handler does; it must return a successful result with a non-empty script. The probe also loads
  the entry's handler (`typeof handler === 'function'`) and prints the resolved path of `esbuild`,
  which must lie inside the temp folder.
  - **On a `linux` `arm64` host** the compile runs with the shipped `@esbuild/linux-arm64` binary
    unchanged.
  - **On any other host** the test still runs: (a) it proves the shipped package matches Lambda's
    architecture: `node_modules/@esbuild/linux-arm64/package.json` declares `os: ["linux"]`,
    `cpu: ["arm64"]` and the same `version` as `node_modules/esbuild/package.json`;
    `bin/esbuild` is an ELF64 file whose header names machine `EM_AARCH64` (183) and has its
    executable bit set; (b) it then makes a second copy of the asset in which the host's own
    platform package of the **same version** (for example `@esbuild/linux-x64`, resolved from
    `@spur/script-runtime`) is placed in `node_modules/@esbuild/` beside the shipped one, everything
    else identical, and runs the same compile there. The test reports which branch ran.
- [ ] AC2 WP-602 deliverable 2 (Lambda size limits): for each entry with `compiles` true the test
  measures the asset's unzipped size (the sum of its file sizes) and asserts it is below 250 MB
  and below a budget set in the test as the size measured by the builder plus 25 %, with the
  measured figure in a comment and in the PR. It also asserts the esbuild
  packages add no more than 20 MB to the asset.
- [ ] AC3 Deliverable 3: for every entry with `compiles` false, the asset holds no `esbuild` and no
  `@esbuild/*` directory. The WP-602 AC11 probes in `bundle.test.ts` (handler load outside the
  repository) still pass unchanged for `job-process`, `job-ingest`, `api`, `inbound-http`,
  `import` and `migrate`. Calling the stubbed `build` from a non-compiling bundle fails with the
  stub's message, not esbuild's bundling error.
- [ ] AC4 Deliverable 4: the guard passes on this branch; with `compiles` turned off for `api` in a
  test-local copy of its entry, the guard fails naming `api` (shown by a test, not by editing the
  real list). The second assertion fails for a synthesized function whose entry is not in the list.
- [ ] AC5 Deliverable 5: a synth or bundle test pins the set of entries carrying esbuild to exactly
  the expected names (`api` in both `apiEntryFor` forms, `import`, and `migrate` if deliverable 6's
  first case applies).
- [ ] AC6 REQ-ARC-005: the bundle needs no network: the bundle tests pass with
  `npm_config_offline=true` and no registry access, and a missing `@esbuild/linux-arm64` (simulated
  by resolving from a temp tree without it, not by deleting from `node_modules`) fails the bundle
  with an error naming the package and the `supportedArchitectures` fix.
- [ ] AC7 The infra/cdk unit and integration tests and `pnpm verify` pass on CI; the lockfile is
  unchanged, or the PR explains each change; the license gate passes.

## Test plan
- Bundle tests in `infra/cdk/test/bundle.test.ts` (or a new `test/esbuild-bundle.test.ts`): AC1 on
  each compiling entry, AC2 sizes, AC3 non-compiling assets, AC6 offline and missing-package
  error. Bundling every entry for the guard takes a few seconds each; keep it in one test file run
  once, and reuse the bundles across its tests.
- Guard and pinned-set tests (AC4, AC5), including the negative cases with test-local entries.
- A mapping fixture for the probe compile kept under `infra/cdk/test/fixtures/`.

## Out of scope
- Any change in `packages/` or `apps/`, including a lazy `import('esbuild')` in `compile.ts` or
  splitting the `@spur/script-runtime` barrel; if the builder finds the fix cannot be made in
  `infra/cdk`, raise it with the spec owner instead.
- Compiling without esbuild (for example its WebAssembly build) or a Lambda layer.
- Changing which functions compile, or moving compiles between functions.
- Deploying or invoking anything on AWS; the staging check is part of G6.

## Size
About 500 to 800 changed lines with tests (more than half tests). No new runtime dependency;
`pnpm-workspace.yaml` gains only `supportedArchitectures`.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
