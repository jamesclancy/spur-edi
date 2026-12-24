// Tests for cleanup-worktrees.mjs.
// Run: node --test .claude/skills/spur-factory/scripts/*.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { lockHeld, parseWorktrees } from "./cleanup-worktrees.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, "cleanup-worktrees.mjs");

test("lockHeld: no lock, live pid, dead pid, unreadable lock", () => {
  assert.equal(lockHeld(null), false);
  assert.equal(lockHeld("claude agent x (pid 42 start 1)", () => true), true);
  assert.equal(lockHeld("claude agent x (pid 42 start 1)", () => false), false);
  assert.equal(lockHeld("", () => false), true);
  assert.equal(lockHeld("kept by hand", () => false), true);
});

test("parseWorktrees reads branch, detached head and lock reason", () => {
  const text = [
    "worktree /r",
    "HEAD abc",
    "branch refs/heads/main",
    "",
    "worktree /r/.claude/worktrees/a",
    "HEAD def",
    "detached",
    "locked claude agent a (pid 7 start 1)",
    "",
  ].join("\n");
  assert.deepEqual(parseWorktrees(text), [
    { path: "/r", branch: "main", locked: null },
    { path: "/r/.claude/worktrees/a", branch: null, locked: "claude agent a (pid 7 start 1)" },
  ]);
});

test("removes only clean, pushed, unlocked agent worktrees", () => {
  const dir = mkdtempSync(join(tmpdir(), "spur-wt-"));
  try {
    const g = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const origin = join(dir, "origin.git");
    const repo = join(dir, "repo");
    g(dir, "init", "-q", "--bare", origin);
    g(dir, "init", "-q", "-b", "main", repo);
    g(repo, "config", "user.name", "t");
    g(repo, "config", "user.email", "t@example.invalid");
    writeFileSync(join(repo, "a.txt"), "a\n");
    g(repo, "add", "a.txt");
    g(repo, "commit", "-q", "-m", "init");
    g(repo, "remote", "add", "origin", origin);
    g(repo, "push", "-q", "origin", "main");
    const wt = (name) => {
      const p = join(repo, ".claude", "worktrees", name);
      g(repo, "worktree", "add", "-q", "-b", `worktree-${name}`, p, "origin/main");
      return p;
    };
    const clean = wt("clean");
    const dirty = wt("dirty");
    writeFileSync(join(dirty, "new.txt"), "x\n");
    const unpushed = wt("unpushed");
    writeFileSync(join(unpushed, "b.txt"), "b\n");
    g(unpushed, "add", "b.txt");
    g(unpushed, "commit", "-q", "-m", "local only");
    const merged = wt("merged");
    writeFileSync(join(merged, "c.txt"), "c\n");
    g(merged, "add", "c.txt");
    g(merged, "commit", "-q", "-m", "in a pull request");
    g(merged, "push", "-q", "origin", "HEAD:refs/pull/1/head");
    const live = wt("live");
    g(repo, "worktree", "lock", "--reason", `claude agent live (pid ${process.pid} start 1)`, live);
    const dead = wt("dead");
    g(repo, "worktree", "lock", "--reason", "claude agent dead (pid 999999999 start 1)", dead);
    const outside = join(dir, "outside");
    g(repo, "worktree", "add", "-q", "-b", "outside", outside, "origin/main");

    const dry = JSON.parse(execFileSync("node", [script, "--dry-run", "--json"], { cwd: repo, encoding: "utf8" }));
    assert.deepEqual(dry.removed.map((r) => r.branch).sort(), ["worktree-clean", "worktree-dead", "worktree-merged"]);
    assert.ok(existsSync(clean), "dry run removes nothing");

    const res = JSON.parse(execFileSync("node", [script, "--json"], { cwd: dirty, encoding: "utf8" }));
    assert.deepEqual(res.removed.map((r) => r.branch).sort(), ["worktree-clean", "worktree-dead", "worktree-merged"]);
    assert.deepEqual(
      Object.fromEntries(res.kept.map((k) => [k.branch, k.reason.split(" ")[0]])),
      { "worktree-dirty": "uncommitted", "worktree-unpushed": "commits", "worktree-live": "locked" },
    );
    assert.ok(!existsSync(clean) && !existsSync(dead));
    assert.ok(existsSync(dirty) && existsSync(unpushed) && existsSync(live) && existsSync(outside));
    const branches = g(repo, "branch", "--format=%(refname:short)").split("\n").filter(Boolean).sort();
    assert.deepEqual(branches, ["main", "outside", "worktree-dirty", "worktree-live", "worktree-unpushed"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
