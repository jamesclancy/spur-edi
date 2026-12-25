# WP-536: The config bundle archive leaves `@spur/graphql`, and GraphQL resolver branch coverage gets its margin back
Phase: P5 · Packages: packages/domain (new `src/config/bundle-archive.ts`, its tests, `package.json` dependency `fflate`), packages/graphql (`src/bundles.ts`, `src/index.ts`, resolver tests under `test/`), packages/db and apps/api (imports only), tools/holdout-runner (`src/compare/grammars.ts`, its test, `package.json`) · Depends on: WP-522, WP-522c, WP-314j
Requirements: REQ-API-008, REQ-API-009, REQ-SEC-003; section 3 "Config bundle", section 6 (package boundaries), section 17 (coverage thresholds: 80% for packages other than grammar and edi-core); Q-076, Q-217; Q-570 and Q-571 (conservative readings); follow-ups of PR #265 and the G3 report ("graphql branches 80.96% against 80%")

## Goal
Reading and building a config bundle archive no longer needs the GraphQL package. The archive format (entity files, manifest, canonical JSON, zip limits, `buildBundleArchive`, `readBundleArchive`) moves to a light module that the API, the database repositories and the holdout runner import directly, so the runner stops pulling Pothos and graphql into its dependency graph. The GraphQL-specific parts (audit entries, diffs as GraphQL records, the mock preview) stay in `@spur/graphql`. In the same package, branch coverage of the GraphQL resolvers, which fell from 85.60% at G2 to 80.96% at G3, just above the 80% threshold, is raised back to at least 85% with tests of the uncovered branches.

## Inputs
- `packages/graphql/src/bundles.ts` (415 lines): format constants and `BundleContent`, `manifestSchema`, `canonicalJson`, `buildBundleArchive`, `BUNDLE_MAX_BYTES`, `BUNDLE_MAX_UNZIPPED_BYTES`, `readBundleArchive`; and GraphQL-specific `bundleExportedAudit`, `bundleDownloadAudit`, `mockImportPreview`, `configDiff`, `diffHashOf`, `CHANGE_ENTITY_TYPES`.
- Importers: `packages/db/src/repositories/bundle-import.ts` and `bundles.ts`, `apps/api/src/sources/bundles.ts`, `tools/holdout-runner/src/compare/grammars.ts` and `test/compare-extensions.test.ts`.
- `fflate`: already a dependency of `@spur/graphql` and `@spur/api`, so the license gate has passed it.
- The G3 report coverage table and `packages/graphql/vitest.config.ts` (`coverageThreshold: 80`).

## Deliverables
1. **Module.** `packages/domain/src/config/bundle-archive.ts` holds the format and archive functions listed above, unchanged in behaviour, with their tests (SPEC-Q-571). `fflate` is added to `@spur/domain`, as this package allows.
2. **Re-export.** `@spur/graphql` re-exports the moved names for one release so no importer breaks, and keeps its GraphQL-specific bundle code.
3. **Importers.** `packages/db`, `apps/api` and `tools/holdout-runner` import the archive functions from `@spur/domain`. `tools/holdout-runner` drops `@spur/graphql` from its dependencies if nothing else needs it.
4. **Coverage.** Tests for the uncovered resolver branches in `packages/graphql/src/schema` (error paths, role refusals, empty and paged results, `UserError` mapping), until the package's branch coverage is at least 85% (SPEC-Q-570). The threshold in `vitest.config.ts` stays 80.

## Acceptance criteria
- [ ] AC1 `buildBundleArchive` then `readBundleArchive` from `@spur/domain` round-trips the existing bundle fixtures byte for byte, and the zip limits (64 MiB compressed, 256 MiB unzipped, unexpected entries) refuse as before (Q-217 point 4, REQ-SEC-003).
- [ ] AC2 The existing bundle tests of `packages/graphql`, `packages/db` and `apps/api` pass unchanged apart from import paths, and the export, preview and apply flows give the same results (REQ-API-009).
- [ ] AC3 `tools/holdout-runner/package.json` no longer lists `@spur/graphql`, or the PR names the import that still needs it; `pnpm why graphql --filter @spur/holdout-runner` is reported in the PR.
- [ ] AC4 `packages/domain` gains no import of `@spur/graphql`, Pothos or a database package (boundary test or lint rule).
- [ ] AC5 The `packages/graphql` coverage summary in the PR's `pnpm verify` run shows branches at 85% or more, with each new test naming the requirement of the resolver it covers (section 17, SPEC-Q-570).

## Test plan
- Move the archive tests to `packages/domain/test/`; keep a re-export test in `packages/graphql`.
- New resolver tests in `packages/graphql/test/` with the mock sources.
- Test names carry the ids, for example `REQ-API-009 a bundle read from the domain module round-trips`.

## Out of scope
- Any change to the bundle format (WP-537) or to `apps/api/schema.graphql`.
- Raising the coverage threshold of any package.

## Size
About 700 to 1,100 changed lines, most of them tests; the moved module shows as a rename.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
