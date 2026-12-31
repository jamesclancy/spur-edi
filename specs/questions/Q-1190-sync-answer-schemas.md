# Q-1190: Which schemas the synchronous API guide's examples are checked against

- Raised by: Builder (WP-913), 2026-12-31
- Spec: WP-913 deliverable 4 and AC3; REQ-API-015; Q-963; Q-1071
- Status: open

## Question

WP-913 asks that "the sync request and answer examples parse with the endpoints' schemas". The
handler (`apps/api/src/sync.ts`, WP-821) validates its query with two Zod schemas that it does not
export (`validateQuery`, `translateQuery`), and builds its answers from TypeScript interfaces only
(`SampleIssue` in `packages/engine/src/dry-run/validate.ts`, `SyncOutput` in
`packages/engine/src/dry-run/index.ts`, and the object literals in `sync.ts`). No runtime schema of
the answers exists, and WP-913 may not change the endpoints (out of scope). What should the examples
be checked against?

## Options

1. **Strict schemas in the docs-site test, tied to the sources (taken).** The test defines strict Zod
   schemas of the query and the answers, and checks that their keys equal the keys the source files
   declare (the `validateQuery` and `translateQuery` objects, the `SampleIssue` and `SyncOutput`
   interfaces, the answer literals), read from the source text as the WP-908 tests read the CLI usage.
   A field added to or dropped from the code fails the test until the page and schema follow.
2. **Export runtime schemas from `apps/api` or `packages/engine`.** A single source of truth, but a
   change to packages WP-913 does not name.

## Conservative reading taken

Option 1. The source files are test inputs of `tools/docs-site`, so a change to them re-runs the
check. Code mark: `SPEC-Q-1190` in `tools/docs-site/test/integrate.test.ts`. A follow-up could export
answer schemas from the API and replace the source reading.
