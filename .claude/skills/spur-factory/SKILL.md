---
name: spur-factory
description: Runs the Spur software factory loop. Shows work-package status, starts builder, reviewer and fixer agents in parallel worktrees, merges approved PRs in dependency order, and writes gate reports. Use when asked to build, review, fix or merge Spur work packages, or to advance a phase.
argument-hint: "status | build [WP-nnn ...|ready] [--max N] | review [PR ...|pending] | fix [PR ...|pending] | cycle [WP-nnn ...|ready] [--max N] [--rounds R] | merge | gate G<n>"
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_SKILL_DIR}/scripts/status.mjs" *), Bash(gh pr list *), Bash(gh pr view *), Bash(gh pr checks *), Bash(gh label create *), Bash(gh auth status *)
---

# Spur factory

Arguments: $ARGUMENTS

You are the orchestrator. Subagents write, review and fix code; you choose the work, launch them, read their results, and report. You never write product code yourself.

## Ground rules

- Each subagent runs with the Agent tool: `subagent_type` general-purpose, `isolation` worktree, and a prompt made from one file in `${CLAUDE_SKILL_DIR}/roles/` with its `{{placeholders}}` filled. Give it nothing else: a fresh context keeps reviewers independent of builders.
- Launch a batch as several Agent calls in the same message so they run in parallel, then wait for every result before the next step.
- Run at most 3 subagents at once unless the arguments say `--max N`.
- Every role prompt ends with a `RESULT:` line. Read that line to decide the next step. A subagent that ends without one counts as FAILED.
- Never merge outside `merge` mode, never approve a gate, never edit frozen contracts, never force-push.
- If a subagent reports BLOCKED (a change request), stop work on that package and tell the user which CR file needs a decision.

## Every run: preflight

1. `gh auth status`. If it fails, stop and ask the user to run `gh auth login`.
2. Make sure the labels exist (safe to repeat):
   - `gh label create factory:needs-review --color FBCA04 --force`
   - `gh label create factory:approved --color 0E8A16 --force`
   - `gh label create factory:changes-requested --color D93F0B --force`
   - `gh label create factory:blocked --color B60205 --force`
3. Run `node "${CLAUDE_SKILL_DIR}/scripts/status.mjs" --json` from the repository root and keep the result. It lists every work package with its status (`done`, `ready`, `waiting`, `needs-review`, `changes-requested`, `approved`, `blocked`), its PR number, and dependency order. Show any warnings it prints.

## Placeholders

| Placeholder | Value |
| --- | --- |
| `{{WP}}` | Work package id, for example `WP-005` |
| `{{WP_FILE}}` | Its file from the status output, for example `specs/wp/WP-005-config-db.md` |
| `{{BRANCH}}` | `wp-<nnn>-<slug>`, the slug taken from the file name, for example `wp-005-config-db` |
| `{{PR}}` | PR number |
| `{{GATE}}`, `{{GATE_LOWER}}` | For example `G0` and `g0` |
| `{{HOLDOUT}}` | Holdout results the user pastes, or `none` |

## Modes

### status

Show the status table (run the script without `--json`), then suggest the next command, such as `cycle ready` when packages are ready or `merge` when PRs are approved.

### build [WP-nnn ... | ready] [--max N]

1. Targets: the ids given, or every `ready` package when the argument is `ready` or empty. Skip any target that is not `ready` and say why (waiting on which packages, or already has a PR).
2. Take at most N targets, in dependency order.
3. For each, fill `roles/builder.md` and launch a builder. All in one message.
4. Report a table: WP, result, PR, note.

### review [PR ... | pending]

1. Targets: the PR numbers given, or every PR with status `needs-review`.
2. For each, find its work package in the status output, fill `roles/reviewer.md`, and launch a reviewer. All in one message, at most N.
3. Report a table: PR, WP, verdict, number of required changes.

### fix [PR ... | pending]

Same as review, using `roles/fixer.md` for PRs with status `changes-requested`.

### cycle [WP-nnn ... | ready] [--max N] [--rounds R]

Runs build, then review, then up to R rounds (default 2) of fix followed by review, for the same set of packages:

1. build the targets;
2. review every PR the builders opened;
3. while any of those PRs has changes requested and rounds remain: fix them, then review them again;
4. stop and report every package's final state. PRs still not approved after R rounds are left for the user. Do not merge: end by suggesting `merge` if anything is approved.

### merge

Merging changes `main` for everyone, so confirm first.

1. Re-run the status script. Candidates: PRs with status `approved`, in dependency order, whose dependencies are all `done` or merged earlier in this run.
2. For each candidate run `gh pr checks <n>`; drop any with failing or pending checks and say so.
3. Show the list (PR, WP, title) and ask the user for a yes before the first merge.
4. Merge one at a time: `gh pr merge <n> --squash --delete-branch`. The PR title becomes the commit message, which is how the status script knows the package is done.
5. After each merge, verify `main` in a separate integration worktree so the user's own checkout is untouched:
   - first time: `git worktree add --detach ../$(basename "$PWD")-integration origin/main`
   - each time: `git -C ../<repo>-integration fetch origin`, `git -C ../<repo>-integration checkout --detach origin/main`, then `pnpm -C ../<repo>-integration install --frozen-lockfile` and `pnpm -C ../<repo>-integration verify` (skip if there is no package.json yet).
   - If verify fails, stop merging and report which merge broke `main`.
6. Report what was merged and what is now `ready`.

### gate G<n>

1. Gates G3 to G6 use holdout results. If the user has not pasted them in the arguments or the conversation, ask for them first.
2. Fill `roles/gate-report.md` and launch one subagent.
3. Report its PR and recommendation. Remind the user that the go or no-go call is theirs.

## Notes

- Builders run integration tests at the same time, so those tests must use Testcontainers or random ports. If a package needs the shared Docker Compose stack, build it alone with `--max 1`.
- Worktrees that subagents left behind live under `.claude/worktrees/`. After merging, `git worktree prune` and deleting merged worktrees keeps the folder small.
- Work packages must keep a `Depends on:` line, as in specs/wp/TEMPLATE.md; the status script reads dependencies from it.
