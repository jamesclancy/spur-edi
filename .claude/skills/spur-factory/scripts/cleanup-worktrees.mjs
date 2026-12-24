#!/usr/bin/env node
// Removes agent worktrees under .claude/worktrees/ that are safe to delete, and their local branches.
// A worktree is kept when any of these hold:
// - it has uncommitted or untracked changes;
// - its HEAD has commits that are on no remote branch and in no pull request on origin;
// - it is locked by a process that is still running, or by a lock this script cannot read.
// Pull request heads are fetched into refs/factory/pull/* to check that, because merged PRs lose their branch.
// Then runs `git worktree prune`. Prints one line per worktree kept, and a summary.
// Usage: node cleanup-worktrees.mjs [--dry-run] [--json]
import { execFileSync } from "node:child_process";
import { resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

function git(cwd, gitArgs) {
  return execFileSync("git", gitArgs, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

// Parses `git worktree list --porcelain` into entries.
export function parseWorktrees(text) {
  const entries = [];
  let cur = null;
  for (const line of text.split("\n")) {
    if (line.startsWith("worktree ")) {
      cur = { path: line.slice(9), branch: null, locked: null };
      entries.push(cur);
    } else if (cur && line.startsWith("branch ")) {
      cur.branch = line.slice(7).replace(/^refs\/heads\//, "");
    } else if (cur && (line === "locked" || line.startsWith("locked "))) {
      cur.locked = line.slice(7);
    }
  }
  return entries;
}

// A lock is stale only when it names a pid that is no longer running.
export function lockHeld(reason, isAlive = alive) {
  if (reason === null) return false;
  const m = /\bpid (\d+)\b/.exec(reason);
  if (!m) return true;
  return isAlive(Number(m[1]));
}

function main() {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has("--dry-run");
  const asJson = args.has("--json");
  const root = process.cwd();
  const common = resolve(root, git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim(), "..");
  const base = resolve(common, ".claude", "worktrees") + sep;
  const removed = [];
  const kept = [];
  try {
    git(common, ["fetch", "-q", "--prune", "origin", "+refs/pull/*/head:refs/factory/pull/*"]);
  } catch (err) {
    console.error(`warning: could not fetch pull request heads: ${String(err.stderr || err.message).trim()}`);
  }

  for (const wt of parseWorktrees(git(common, ["worktree", "list", "--porcelain"]))) {
    if (!resolve(wt.path).startsWith(base)) continue;
    let reason = null;
    try {
      if (lockHeld(wt.locked)) reason = `locked (${wt.locked || "no reason"})`;
      else if (git(wt.path, ["status", "--porcelain"]).trim()) reason = "uncommitted changes";
      else if (Number(git(wt.path, ["rev-list", "--count", "HEAD", "--not", "--remotes", "--glob=refs/factory/pull/*"]).trim()) > 0)
        reason = "commits on no remote branch or pull request";
    } catch (err) {
      reason = `cannot inspect: ${String(err.stderr || err.message).trim().split("\n")[0]}`;
    }
    if (reason) {
      kept.push({ path: wt.path, branch: wt.branch, reason });
      continue;
    }
    if (!dryRun) {
      try {
        git(common, ["worktree", "remove", "--force", "--force", wt.path]);
        if (wt.branch) git(common, ["branch", "-D", wt.branch]);
      } catch (err) {
        kept.push({ path: wt.path, branch: wt.branch, reason: `remove failed: ${String(err.stderr || err.message).trim()}` });
        continue;
      }
    }
    removed.push({ path: wt.path, branch: wt.branch });
  }
  if (!dryRun) git(common, ["worktree", "prune"]);

  if (asJson) {
    console.log(JSON.stringify({ dryRun, removed, kept }, null, 2));
  } else {
    for (const k of kept) console.log(`kept ${k.path} (${k.branch ?? "detached"}): ${k.reason}`);
    console.log(`${dryRun ? "would remove" : "removed"} ${removed.length}, kept ${kept.length}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
