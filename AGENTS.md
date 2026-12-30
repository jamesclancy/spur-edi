# AGENTS.md: rules for every agent working on Spur

## Read first
1. The spec sections your work package cites (specs/SPEC.md).
2. Your work package: specs/wp/WP-xxx.md.
3. ADRs in specs/adr/.

## Clean room
- Never open, fetch, search or copy source code, grammar files, plugins or example mappings
  from any third-party EDI translator, open source or commercial.
- Allowed: this repo, UNECE UN/EDIFACT directories, public RFCs, docs of approved dependencies.
- Also allowed, for syntax only (Q-740): the public GS1 UK TRADACOMS manual pages and the SAP Help Portal
  pages describing the IDoc record type version 40 control and data record layout. Never a translator's code,
  grammars or mappings; Spur ships no TRADACOMS or IDoc message definitions.
- Also allowed, for TRADACOMS syntax only (Q-825): BIC's "UK Trade Transmission Structure (TRADACOMS)" PDF,
  https://bic.org.uk/wp-content/uploads/2023/01/WDO_UK-Trade-Transmission-Structure-TRADACOMS.pdf
- List the sources you consulted in your PR description.

## Scope
- Do only your work package. Touch only the packages it names.
- Never edit frozen contracts: packages/ports/src, packages/grammar/schema, packages/mapping-sdk/index.d.ts,
  apps/api/schema.graphql, packages/db/schema, packages/tracking/src/keys.ts.
  Write specs/cr/CR-xxx.md and stop instead.
- No new runtime dependency unless the work package or an ADR allows it; it must pass the license gate.

## Code
- TypeScript strict, ESM, Node 24. No `any` without a comment saying why.
- Engine and domain code depend on ports only. AWS SDK imports live only in packages/adapters-aws and infra/.
- Validate every external input with Zod at the boundary.
- Throw SpurError with a code from packages/domain/errors.ts.
- Decimal for quantities and amounts. Clock port for time. Deterministic ids (UUIDv5) for derived artifacts.
- Never write one S3 object or one queue message per document; follow the batching rules in section 8.
- Structured logs only; never log payload content or secrets.

## Tests
- Write tests from the acceptance criteria first. Put the requirement id in the test name.
- Every bug fix starts with a failing test.
- Golden files change only through `pnpm golden:update`, and the PR explains why.
- Run `pnpm verify:affected` before opening a PR. It tests the packages you changed and those that depend on them;
  CI runs the full `pnpm verify` and must pass before merge. Do not pass `--force` to turbo unless you suspect a wrong cached result.
- Local agent runs set `SPUR_COVERAGE=0 SPUR_TEST_WORKERS=2` to skip coverage and cap Vitest workers;
  CI sets neither and always measures coverage.

## Commits and authorship
- Commit and open PRs as the human author running the factory: their git name and email, their own GitHub account.
- Never set an AI or bot identity as author or committer. Add no AI co-author trailers, generated-by lines
  or other AI attribution to commits, PR titles or PR bodies; turn off any tool default that adds them.
- Commit messages follow Conventional Commits: `type(scope): summary`, imperative, lower case,
  no final period, at most 72 characters.
- Types: feat, fix, chore, docs, refactor, test, perf, build, ci, style, revert.
  Examples: `feat(engine): add merge batch flush`, `chore: move fixtures into test-fixtures`.
- Breaking changes add `!` after the type and a `BREAKING CHANGE:` footer. Add a `Refs: WP-xxx` footer.
- One logical change per commit. commitlint rejects anything else in CI.

## Pull requests
- One work package per PR, under about 1,500 changed lines, not counting committed generated files
  (emitted SDL, API reports, lockfile).
- The PR title uses the commit format and ends with the work package id: `feat(engine): add translate job (WP-305)`.
  Squash merges use it as the commit message.
- Description: what changed, each acceptance criterion with the test that proves it, sources consulted, follow-ups.

## When the spec is unclear
- Write the question to specs/questions/Q-xxx.md, take the most conservative reading,
  mark the code `// SPEC-Q-xxx`, and continue.
- If a frozen contract blocks you, raise a change request and stop.
