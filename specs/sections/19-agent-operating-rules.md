# 19. Agent operating rules

`AGENTS.md` at the repo root is the standing instruction for every agent; each work package file adds the task. Both are reproduced here so the factory can be bootstrapped from this spec alone.

## AGENTS.md

```markdown
# AGENTS.md: rules for every agent working on Spur

## Read first
1. The spec sections your work package cites (specs/SPEC.md).
2. Your work package: specs/wp/WP-xxx.md.
3. ADRs in specs/adr/.

## Clean room
- Never open, fetch, search or copy source code, grammar files, plugins or example mappings
  from any third-party EDI translator, open source or commercial.
- Allowed: this repo, UNECE UN/EDIFACT directories, public RFCs, docs of approved dependencies.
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
- Run `pnpm verify` before opening a PR.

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
```

## Work package template

```markdown
# WP-305: Translate stage
Phase: P3 · Packages: packages/engine · Depends on: WP-205, WP-303, WP-304
Requirements: REQ-ENG-030..038, REQ-SCR-006..010

## Goal
One paragraph: what exists when this is done.

## Inputs
Contracts, fixtures and earlier packages this one builds on.

## Deliverables
Files, modules, exports, CLI commands.

## Acceptance criteria
- [ ] AC1 ...  (each one testable; cite REQ ids)

## Test plan
Unit, integration and fixtures to add.

## Out of scope
What a builder must not do here.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
```

## Station prompts

- **Planner**: “From spec sections X and contracts Y, write work packages for phase P using the template. Each must be buildable in one session, name its packages, cite requirement ids, and list dependencies. Do not invent requirements; raise questions instead.”
- **Builder**: “Implement WP-xxx. Follow AGENTS.md. Stop and raise a change request if a frozen contract must change.”
- **Reviewer**: “Review this PR against WP-xxx and AGENTS.md. For each acceptance criterion, name the test that proves it or mark it unproven. Flag scope creep, contract edits, clean-room risks and missing error handling.”
- **Integrator**: “Merge approved PRs in dependency order, run the full suite and the holdout set for this phase, and write the gate report: pass rates, coverage, open change requests and questions.”
