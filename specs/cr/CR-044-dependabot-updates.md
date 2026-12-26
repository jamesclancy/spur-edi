# CR-044: Dependabot for dependency updates, with a 7-day cooldown and a gate 7 exemption

Raised by: Clancy (spec owner) · Date: 2026-12-26 · Status: approved
Frozen contracts: none. `packages/ports/src`, `packages/grammar/schema`, `packages/mapping-sdk/index.d.ts`, `apps/api/schema.graphql`, `packages/db/schema` and `packages/tracking/src/keys.ts` do not change.
Blocks: nothing.
Affected requirements: REQ-SEC-010 (section 15); section 5 (version policy); section 17 gate 7 (commit check, REQ-CON-009); ADR-001. Related: Q-015 point 2, WP-001.

## Problem
1. REQ-SEC-010, section 5, ADR-001, ADR-002 and the README name Renovate as the dependency updater, and `renovate.json` has been in the repo since WP-001. The Renovate app was never installed: it has opened no PR, no Dependency Dashboard issue and no `renovate/*` branch. Nothing keeps dependencies current.
2. Neither updater waited before proposing a release. A compromised package version is usually found and pulled within days. An updater that proposes it on the day it is published brings it straight into a PR.
3. Section 17 gate 7 requires the human account as author and committer. `tools/repo-checks/src/attribution-check.ts` rejects every bot identity, so every update PR from any bot fails CI (Q-015 point 2 took the reading "no exemption" and left the question open).
4. commitlint caps headers at 72 characters. Dependabot builds headers from the package name, both versions and sometimes the directory, and cannot shorten them. For example, `chore(deps): bump node from 24.24.0-alpine3.25 to 24.25.0-alpine3.25 in /tools/partner-simulator` is 96 characters. The PR title repeats the header.

## Change
1. **Dependabot replaces Renovate.** `.github/dependabot.yml` covers `npm` (the pnpm workspace and its catalog), `github-actions`, `docker` (`tools/partner-simulator`) and `docker-compose` (`docker/`). It runs weekly, groups minor and patch updates (with separate groups for `@aws-sdk/*` and for `aws-cdk`, `aws-cdk-lib` and `constructs`), and leaves each major in its own PR. `renovate.json` is removed. Its constraints move to `dependabot.yml`: Node.js and `@types/node` below 25, TypeScript below 6, and minor and patch grouping. Two constraints are dropped. Renovate's lock file maintenance has no Dependabot equivalent. `rangeStrategy: pin` is not needed, because catalog versions are already exact and Dependabot keeps exact versions exact.
2. **A 7-day cooldown.** Every ecosystem sets `cooldown: default-days: 7`, so Dependabot proposes no release younger than 7 days. The cooldown applies to version updates only. Security updates are not delayed.
3. **Gate 7 exempts Dependabot's exact identity.** The author or committer `dependabot[bot] <49699333+dependabot[bot]@users.noreply.github.com>`, name and email together and matched exactly, is not reported as a bot identity. Any other spelling stays rejected, for example `dependabot-bot`, `dependabot[bot]x`, or the right name with another email. Every other bot and AI identity also stays rejected. The message checks still run on Dependabot commits, so an AI `Co-authored-by` trailer or an AI attribution line fails as before.
4. **commitlint skips Dependabot update commits.** The skip applies only when a commit has both a `chore(deps)`, `chore(deps-dev)` or `ci(deps)` "bump" header and the trailer `Signed-off-by: dependabot[bot] <support@github.com>`. CI skips the PR-title commitlint step only when the PR was opened by `dependabot[bot]` (`github.event.pull_request.user.login`). The attribution checks over commits, title and body still run.
5. **Spec text.** REQ-SEC-010 and section 5 say Dependabot with a 7-day cooldown. Section 17 gate 7 names the exemption. ADR-001 gets an amendment note. ADR-002's context line, the README and the comments in `docker/` and `tools/partner-simulator` say Dependabot.

## Consequences
- Dependabot PRs are not work packages. The factory does not pick them up or merge them; the spec owner reviews and merges them.
- When an update PR is squash-merged, its title becomes the commit on `main`. The spec owner may shorten the title before merging, so the history keeps the 72-character limit.
- An urgent upgrade that cannot wait 7 days is made by hand in a normal PR.

## Decision
Approved by the spec owner (Clancy) on 2026-12-26.
