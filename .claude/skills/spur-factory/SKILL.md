---
name: spur-factory
description: Runs the Spur software factory loop. Shows work-package status; starts planner, builder, reviewer and fixer agents in parallel worktrees; merges approved PRs in dependency order; writes gate reports; and can run all of it unattended, stopping only when a human is needed. Use when asked to plan, build, review, fix or merge Spur work packages, or to advance a phase.
argument-hint: "auto [--max N] [--rounds R] | status | plan P<n> ... | build [WP-nnn ...|ready] [--max N] | review [PR ...|pending] | fix [PR ...|pending] | cycle [WP-nnn ...|ready] [--max N] [--rounds R] | merge | gate G<n>"
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_SKILL_DIR}/scripts/status.mjs" *), Bash(gh pr list *), Bash(gh pr view *), Bash(gh pr checks *), Bash(gh pr edit *), Bash(gh pr merge *), Bash(gh run list *), Bash(gh run watch *), Bash(gh run view *), Bash(gh label create *), Bash(gh auth status *)
---

# Spur factory

Arguments: $ARGUMENTS

You are the orchestrator. Subagents plan, write, review and fix; you choose the work, launch them, read their results, merge what is approved, and report. You never write product code yourself.

## Ground rules

- Each subagent runs with the Agent tool: `subagent_type` general-purpose, `isolation` worktree, and a prompt made from one file in `${CLAUDE_SKILL_DIR}/roles/` with its `{{placeholders}}` filled. Give it nothing else: a fresh context keeps reviewers independent of builders.
- Launch a batch as several Agent calls in the same message so they run in parallel, then wait for every result in that batch before its next step. A critical batch never waits for a side batch: see "Critical path first".
- Launch every eligible item. `--max N` is optional and caps side work only; it never leaves out a critical item.
- Every role prompt ends with a `RESULT:` line. Read it to decide the next step. A subagent that ends without one counts as FAILED.
- Merge only work-package PRs: title ending `(WP-nnn)`, label `factory:approved`, checks passing. Never merge plan PRs (`factory:plan`), gate reports (`factory:gate`), change requests, or anything else: those are the human's to merge.
- Agents test only affected packages (`pnpm verify:affected`, `pnpm test:int:affected`). CI runs the full suite on every PR and on `main`, so it is the safety net: never merge past a failing, pending, cancelled or missing CI run.
- Never approve a gate, never edit frozen contracts, never force-push.
- A subagent that reports BLOCKED has raised a change request. Stop work on that package and list its CR file for the human.
- `WP-nnn` in this file means three or four digits (four from P10, `WP-1001` onward) and an optional lower-case letter: `WP-301b` is its own package, separate from `WP-301`, with title suffix `(WP-301b)` and branch `wp-301b-<slug>`.

## Critical path first

The status script computes, over the packages that are not done, the longest dependency chain measured in packages. Each package that is not done gets `critical`, `priority`, `slack` and `downstream` in the `--json` output, and the summary gets `criticalPath`, `critical` and `launchOrder`.

- A **critical item** is a package with `critical: true`, or its PR. When several chains tie for longest, every package on any of them is critical; `criticalPath` names one of them.
- `priority` is the number of packages on the longest remaining chain that starts at the package. **Launch order** is the summary's `launchOrder`: critical first, then higher `priority`, then more critical packages downstream, then more packages downstream, then id. Use it for every batch, in place of plain dependency order.
- **Two lanes.** Split every set of eligible items into a critical batch (the critical items) and a side batch (everything else).
  1. The critical batch takes every eligible critical item: fixers, then reviewers, then builders, each group in launch order. `--max` does not apply to it.
  2. Launch the critical batch first, in a message of its own. Then launch the side batch in a separate message: in launch order, capped at N if `--max N` was given.
  3. The critical lane never waits for the side lane. As each critical agent returns, take its item's next step at once, as a new critical batch, even while side agents still run: a builder's new PR gets its reviewer; a CHANGES REQUESTED verdict gets its fixer, within the rounds limit; an approved PR is merged when it meets the merge rule and the mode allows merging. After a merge, re-run status, because the critical path moves, and launch the newly eligible critical items.
  4. The side lane keeps the old rhythm: at most one side batch at a time, and its next step starts only when its whole batch has returned.
  5. Never run two agents on the same package or PR at once. An item already running in one lane stays there, even if the re-run status moves it into or out of the critical set.

## Every run: preflight

1. `gh auth status`. If it fails, stop and ask the user to run `gh auth login`.
2. Make sure the labels exist (safe to repeat), each with `gh label create <name> --color <hex> --force`: `factory:needs-review` FBCA04, `factory:approved` 0E8A16, `factory:changes-requested` D93F0B, `factory:blocked` B60205, `factory:plan` 5319E7, `factory:gate` 1D76DB.
3. Run `node "${CLAUDE_SKILL_DIR}/scripts/status.mjs" --json` from the repository root and keep the result. It lists each work package with its status (`done`, `ready`, `waiting`, `needs-review`, `changes-requested`, `approved`, `blocked`), PR number and dependency order, plus phase completion, merged gate reports, open plan and gate PRs, and the critical path and priorities (see "Critical path first"). Show any warnings.

## Placeholders

| Placeholder | Value |
| --- | --- |
| `{{WP}}` | Work package id, for example `WP-005` |
| `{{WP_FILE}}` | Its file from the status output, for example `specs/wp/WP-005-config-db.md` |
| `{{BRANCH}}` | `wp-<nnn>-<slug>`, the slug from the file name, for example `wp-005-config-db` |
| `{{PR}}` | PR number |
| `{{GATE}}`, `{{GATE_LOWER}}` | For example `G0` and `g0` |
| `{{HOLDOUT}}` | Holdout results the user gave, or `none` |
| `{{PHASE}}`, `{{PHASE_LOWER}}`, `{{WP_RANGE}}`, `{{SECTIONS}}`, `{{EXTRA}}` | From the planning table below; `{{EXTRA}}` is empty when the table has none |

## Planning table

| Phase | Work packages | Spec sections | Extra instruction |
| --- | --- | --- | --- |
| P1 | WP-101 to WP-113 | 1, 3, 6, 9, 17, 18, 19 | |
| P2 | WP-201 to WP-207 | 1, 6, 9, 10, 12, 15, 17, 18, 19 | |
| P3 | WP-301 to WP-313 | 1, 4, 7, 8, 11, 12, 16, 17, 18, 19 | WP-313 builds tools/holdout-runner, which reads scenarios from a path outside this repo in the format defined in specs/holdout-format.md. |
| P4 | WP-401 to WP-408 | 1, 4, 11, 15, 17, 18, 19 | |
| P5 | WP-501 to WP-512 | 1, 3, 13, 14, 15, 17, 18, 19 | |
| P6 | WP-601 to WP-609 | 1, 4, 5, 7, 15, 16, 17, 18, 19, 20 | |
| P7 | as the spec's P7 scope needs | 2, 9, 11, 18, 20 | |

Which merged gates unlock which phases for planning: G0 unlocks P1, P4 and P5; G1 unlocks P2; G2 unlocks P3; G3, G4 and G5 together unlock P6; G6 unlocks P7 (ask the user before planning P7). A phase counts as planned once any work-package file names it.

## Modes

### status

Show the status table (run the script without `--json`), including its `critical path:` line, and suggest the next command.

### plan P<n> ...

For each phase given, fill `roles/planner.md` from the planning table and launch a planner. All in one message. Report each phase's PR and question count, and remind the user to answer the questions and merge the plan PRs.

### build [WP-nnn ... | ready] [--max N]

1. Targets: the ids given, or every `ready` package when the argument is `ready` or empty. Skip any target that is not `ready` and say why.
2. Split them into the two lanes, each in launch order. If `--max N` was given, take only the first N side targets; keep every critical target.
3. Fill `roles/builder.md` for each. Launch the critical builders in one message, then the side builders in another.
4. Report a table: WP, result, PR, note.

### review [PR ... | pending]

Targets: the PR numbers given, or every PR with status `needs-review`. Fill `roles/reviewer.md` for each (find the work package in the status output). Launch the reviewers for critical PRs in one message, in launch order, then the rest in another (only the first N of the rest if `--max N` was given). Report PR, WP, verdict, number of required changes.

### fix [PR ... | pending]

Same as review, using `roles/fixer.md`, for PRs with status `changes-requested`.

### cycle [WP-nnn ... | ready] [--max N] [--rounds R]

Build the targets; review every PR the builders opened; then, while any of those PRs has changes requested and rounds remain (default 2), fix them and review them again. Run the two lanes apart: each critical package moves to its next step (review, fix, review again) as soon as its own agent returns, without waiting for the side packages; side packages go through each step as one batch. `--max N` caps the side packages only. Stop when both lanes are finished and report each package's final state. Do not merge.

### merge

1. Candidates: PRs with status `approved`, in dependency order, whose dependencies are all `done` or merged earlier in this run.
2. Check that the latest CI run on `main` passed before the first merge: `gh run list --workflow ci --branch main --limit 1 --json databaseId,headSha,status,conclusion`, and its `headSha` must be the tip of `main`. If it is still running, wait for it with `gh run watch <id> --exit-status` in the background. If it failed, was cancelled or is missing, merge nothing and report it. Then run `gh pr checks <n>` on each candidate and drop any with failing, pending, cancelled or no checks.
3. Show the list and ask the user for a yes before the first merge.
4. Merge one at a time with `gh pr merge <n> --squash --delete-branch` (the PR title becomes the commit message, which marks the package done).
5. Merge back to back: do not wait for one merge's CI run before the next merge. Every push to `main` gets its own complete run (the `ci` workflow never cancels runs on `main`), so each merge commit is checked on its own. After each merge, record its merge commit with `gh pr view <n> --json mergeCommit --jq .mergeCommit.oid`. Before the next merge, look up the runs of this batch's earlier merges with `gh run list --workflow ci --branch main --commit <sha> --json databaseId,status,conclusion` (a run can take a minute to appear); if any failed or was cancelled, stop merging. Still-running runs of merges made in this batch are the only pending runs you may merge past. If `gh pr merge` fails, for example on a conflict with an earlier merge, skip that PR and report it. After the last merge, run `gh run watch <id> --exit-status` in the background for every recorded run. The batch is done only when every run passed. If any run failed, was cancelled or never started, stop: report the earliest failing merge, in merge order, as the one that broke `main`, with the job that failed, and list any later merges whose runs failed too (they contain the earlier change, so they may share its failure). Do not run the suite locally instead.
6. After each merge, clean up worktrees: run `node "${CLAUDE_SKILL_DIR}/scripts/cleanup-worktrees.mjs"` from the repository root. It removes every agent worktree under `.claude/worktrees/` that has no uncommitted changes, no commits missing from the remote and no lock held by a running process, deletes its local branch, and runs `git worktree prune`. The worktrees of agents still running are locked, so they stay. Report any worktree it keeps for a reason other than a live lock.

### gate G<n>

Gates G3 to G6 need holdout results; if the user has not given them, ask first. Fill `roles/gate-report.md`, launch one subagent, and report its PR and recommendation. The go or no-go call, made by merging the report PR, belongs to the user.

### auto [--max N] [--rounds R]

Runs the factory unattended and stops only when the human is needed. Invoking `auto` is the user's standing go-ahead to merge work-package PRs that meet the merge rule above, without asking each time. Nothing else gets merged.

Repeat these passes:

1. Preflight and status.
2. Merge every candidate as in merge mode, steps 1, 2, 4, 5 and 6, without asking. If `main` breaks, stop.
3. Re-run status and collect every eligible item that is not already running:
   - fixers for PRs with status `changes-requested`, unless the PR already has more than R comments starting `Review verdict: CHANGES REQUESTED` (default R is 2; check with `gh pr view <n> --json comments`). Such a PR is stuck: leave it for the human;
   - reviewers for PRs with status `needs-review`;
   - builders for `ready` packages.

   Split them into the two lanes of "Critical path first". The critical batch takes every critical item, never capped; the side batch is capped at N only if `--max N` was given. Within each batch, fixers come first, then reviewers, then builders, each group in launch order.
4. If either batch is not empty, launch the critical batch, then the side batch in a separate message. While the side batch runs, keep the critical lane moving as rule 3 there says: merge critical PRs that become candidates, as in step 2, and launch each critical item's next step as soon as its agent returns. Note every BLOCKED or FAILED result. The pass ends when every agent it launched has returned; then start the next pass.
5. If both batches are empty and no agent is running, decide why and stop:
   - plan or gate PRs are open: the human must review them;
   - a phase is complete and has neither a merged gate report nor an open gate PR: write it with gate mode (for G3 to G6 without holdout results, ask for them instead), then stop;
   - merged gates unlock phases that are not planned yet: plan them with plan mode, then stop;
   - otherwise: nothing can move; explain what each remaining package waits on, then stop.

Do not relaunch, in the same run, a package whose builder returned FAILED or a PR whose reviewer or fixer returned ERROR or FAILED: list it for the human instead. Also stop after 100 subagent launches in one run, or after two passes in a row that changed nothing.

When you stop, notify the human. If you have a push-notification tool, send one line: `Spur factory needs you: <reason>`. Then end with a short report:
- what was merged and which PRs were opened in this run;
- what needs the human, each with its link: plan PRs to review and questions to answer, gate reports to approve, change requests to decide, stuck or failed PRs, holdout results to supply;
- the command to run once that is done, usually `/spur-factory auto` again.

## Notes

- Everything ready runs at once, so many worktrees install dependencies and run tests together. Integration tests must use Testcontainers or random ports. If the machine or usage limits struggle, pass `--max N`, which slows side work but never the critical path; build a package that needs the shared Docker Compose stack alone with `build WP-nnn`.
- Worktrees that subagents leave behind live under `.claude/worktrees/`, each with its own `node_modules`. Merge mode step 6 removes the safe ones after every merge; run `scripts/cleanup-worktrees.mjs --dry-run` to see what it would remove and why it keeps the rest.
- Work packages must keep the `Depends on:` header line; the status script reads dependencies from it, and the critical path comes from those lines.
- The status script's tests: `node --test .claude/skills/spur-factory/scripts/status.test.mjs`.
