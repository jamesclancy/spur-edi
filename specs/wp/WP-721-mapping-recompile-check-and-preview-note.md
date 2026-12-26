# WP-721: Recompile check for mapping versions stored by older imports, and a preview note on compiled-script differences
Phase: P7 · Packages: apps/worker (`src/lambda/migrate.ts`: a `recompile-mappings` command), packages/db (a read of mapping versions and a flag write, repository function only), apps/api (`sources/bundle-recompile.ts`, preview note), packages/graphql (preview note field mapping, only if an existing field can carry it), apps/cli (`spur admin recompile-mappings`) · Depends on: WP-538, WP-606, WP-606b
Requirements: REQ-API-009; REQ-SCR-001 (compiled scripts match their source); section 13 (`ConfigDiff` warnings); Q-655; P7 backlog (`specs/backlog/P7.md`), entries of 2026-12-25: #317 review "recompile mapping versions stored by imports made before WP-538 and flag any whose script does not match its source"; #317 (WP-538) "an optional preview note when a bundle's compiled script differed from the fresh compile (Q-655 allows it)"

## Goal
An operator can run a `recompile-mappings` command through the migrate function, next to WP-606b's `create-tenant`
(and `spur admin recompile-mappings`): it recompiles every stored mapping version, compares the result
with the stored script, and reports each version whose script differs, without changing any version
(versions are immutable). Import previews add a note, in the existing warnings of `ConfigDiff`, for
each mapping whose bundled compiled script differs from the fresh compile (Q-655).

## Inputs
- `apps/api/src/sources/bundle-recompile.ts:83-84,103`; WP-606b's migrate command pattern and CLI invoker; the script compiler.

## Deliverables
1. `recompile-mappings` command: tenant optional, dry by nature, output a list of `{ tenantId, mappingId, versionId, reason }`; audited as a system actor.
2. CLI command printing the report; exit 0 when none differ, 1 when some do.
3. Preview note per differing mapping in the existing warning list (no SDL change); if no existing field can carry it, the note is left out and a question is raised.

## Acceptance criteria
- [ ] AC1 On the local stack, a version whose stored script was altered is reported and the others are not; no version changes (backlog #317 review).
- [ ] AC2 The CLI exits 1 with the report when a version differs and 0 when none do.
- [ ] AC3 A bundle whose compiled script differs from the fresh compile shows one preview warning naming the mapping; the import still uses the fresh compile (Q-655, backlog #317).
- [ ] AC4 The command is audited and never logs mapping source.

## Test plan
Integration tests with compose Postgres; CLI unit tests with a fake invoker; API preview tests.

## Out of scope
Rewriting stored versions. Any SDL change.

## Size
About 400 to 700 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
