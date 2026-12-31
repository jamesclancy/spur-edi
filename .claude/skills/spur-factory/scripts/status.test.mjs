// Tests for the critical path in status.mjs and critical-path.mjs.
// Run: node --test .claude/skills/spur-factory/scripts/
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { byId, computeCriticalPath } from "./critical-path.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const wp = (id, deps = [], status = "waiting") => ({ id, deps, status });

test("empty input has no critical path", () => {
  const r = computeCriticalPath([]);
  assert.deepEqual(r.criticalPath, []);
  assert.equal(r.length, 0);
  assert.deepEqual(r.launchOrder, []);
});

test("done packages and dependencies on them are left out", () => {
  const r = computeCriticalPath([
    wp("WP-001", [], "done"),
    wp("WP-002", ["WP-001"], "done"),
    wp("WP-003", ["WP-002"], "ready"),
    wp("WP-004", ["WP-003", "WP-099"]), // WP-099 is not defined anywhere
    wp("WP-005", ["WP-001"], "ready"),
  ]);
  assert.deepEqual(r.criticalPath, ["WP-003", "WP-004"]);
  assert.equal(r.length, 2);
  assert.equal(r.info.has("WP-001"), false);
  assert.deepEqual(r.info.get("WP-003"), {
    priority: 2,
    depth: 1,
    slack: 0,
    critical: true,
    downstream: 1,
    criticalDownstream: 1,
  });
  assert.equal(r.info.get("WP-005").critical, false);
  assert.equal(r.info.get("WP-005").slack, 1);
});

test("ids sort by number, so four-digit ids come after three-digit ones", () => {
  const ids = ["WP-1001", "WP-301b", "WP-101", "WP-1001b", "WP-301", "WP-920"];
  assert.deepEqual(ids.sort(byId), ["WP-101", "WP-301", "WP-301b", "WP-920", "WP-1001", "WP-1001b"]);
});

test("four-digit ids take part in the critical path", () => {
  const r = computeCriticalPath([wp("WP-920", [], "ready"), wp("WP-1001", ["WP-920"]), wp("WP-1002", ["WP-1001"])]);
  assert.deepEqual(r.criticalPath, ["WP-920", "WP-1001", "WP-1002"]);
});

test("suffixed ids are packages of their own", () => {
  const r = computeCriticalPath([wp("WP-301", [], "ready"), wp("WP-301b", ["WP-301"]), wp("WP-302", ["WP-301b"])]);
  assert.deepEqual(r.criticalPath, ["WP-301", "WP-301b", "WP-302"]);
});

test("tied chains are all critical; the path follows the most critical work downstream", () => {
  // Shaped like P3: after WP-006 both WP-008 and WP-009 lie on a chain of the longest length,
  // but more critical work (WP-010, WP-012, WP-014, WP-015) waits behind WP-009 than behind WP-008.
  const r = computeCriticalPath([
    wp("WP-001", [], "needs-review"),
    wp("WP-003", ["WP-001"]),
    wp("WP-005", ["WP-003"]),
    wp("WP-006", ["WP-005"]),
    wp("WP-008", ["WP-006"]),
    wp("WP-008b", ["WP-008"]),
    wp("WP-008c", ["WP-008b"]),
    wp("WP-009", ["WP-006"]),
    wp("WP-010", ["WP-009"]),
    wp("WP-011", ["WP-008"]),
    wp("WP-012", ["WP-009"]),
    wp("WP-014", ["WP-010"]),
    wp("WP-015", ["WP-012"]),
    wp("WP-020", [], "ready"),
  ]);
  assert.deepEqual(r.criticalPath, ["WP-001", "WP-003", "WP-005", "WP-006", "WP-009", "WP-010", "WP-014"]);
  assert.equal(r.length, 7);
  for (const id of ["WP-008", "WP-008b", "WP-008c", "WP-012", "WP-015"]) assert.equal(r.info.get(id).critical, true, id);
  assert.equal(r.info.get("WP-011").critical, false);
  assert.equal(r.info.get("WP-011").slack, 1);
  assert.equal(r.info.get("WP-020").slack, 6);
  assert.equal(r.info.get("WP-001").priority, 7);
  assert.equal(r.info.get("WP-001").downstream, 12);
  assert.equal(r.info.get("WP-009").criticalDownstream, 4);
  assert.equal(r.info.get("WP-008").criticalDownstream, 2);
  assert.deepEqual(r.launchOrder.slice(0, 2), ["WP-001", "WP-003"]);
  assert.deepEqual(r.launchOrder.slice(-2), ["WP-011", "WP-020"]);
});

test("downstream packages with slack do not decide a tie", () => {
  // WP-003 has more downstream packages than WP-002, but its extra ones have slack.
  const r = computeCriticalPath([
    wp("WP-001", [], "ready"),
    wp("WP-002", ["WP-001"]),
    wp("WP-003", ["WP-001"]),
    wp("WP-003b", ["WP-003"]),
    wp("WP-003c", ["WP-003"]),
    wp("WP-004", ["WP-002", "WP-003"]),
    wp("WP-005", ["WP-004"]),
  ]);
  assert.deepEqual(r.criticalPath, ["WP-001", "WP-002", "WP-004", "WP-005"]);
  assert.equal(r.info.get("WP-003").critical, true);
  assert.equal(r.info.get("WP-003").downstream, 4);
  assert.equal(r.info.get("WP-002").downstream, 2);
  assert.equal(r.info.get("WP-003b").slack, 1);
});

test("a dependency cycle is reported and does not hang", () => {
  const r = computeCriticalPath([wp("WP-001", ["WP-002"]), wp("WP-002", ["WP-001"]), wp("WP-003", [])]);
  assert.ok(r.cycles.length > 0);
  assert.ok(r.length >= 1);
});

test("status.mjs --json exposes critical, priority and criticalPath from fixture work packages", () => {
  // Run on a copy of the fixtures, outside any git repository, with git and gh stubbed to fail,
  // so the result depends on the fixture files only.
  const dir = mkdtempSync(join(tmpdir(), "spur-status-"));
  try {
    cpSync(join(here, "test", "fixtures"), dir, { recursive: true });
    const bin = join(dir, "bin");
    mkdirSync(bin);
    for (const name of ["git", "gh"]) {
      writeFileSync(join(bin, name), "#!/bin/sh\nexit 1\n");
      chmodSync(join(bin, name), 0o755);
    }
    const run = (...args) =>
      execFileSync(process.execPath, [join(here, "status.mjs"), "--no-fetch", ...args], {
        cwd: dir,
        encoding: "utf8",
        env: { PATH: bin },
      });

    const out = JSON.parse(run("--json"));
    assert.deepEqual(out.summary.criticalPath, ["WP-901", "WP-902", "WP-904", "WP-905"]);
    assert.equal(out.summary.criticalPathLength, 4);
    assert.deepEqual(out.summary.critical, ["WP-901", "WP-902", "WP-903", "WP-904", "WP-905"]);
    assert.deepEqual(out.summary.launchOrder.slice(0, 5), ["WP-901", "WP-903", "WP-902", "WP-904", "WP-905"]);
    const byId = Object.fromEntries(out.workPackages.map((w) => [w.id, w]));
    assert.equal(byId["WP-901"].priority, 4);
    assert.equal(byId["WP-902b"].critical, false);
    assert.equal(byId["WP-902b"].slack, 1);
    assert.equal(byId["WP-906"].critical, false);
    assert.equal(byId["WP-906"].priority, 2);
    // A four-digit id (P10 onward) is read from its file name and Depends on: line.
    assert.equal(byId["WP-1001"].phase, "P10");
    assert.deepEqual(byId["WP-1001"].deps, ["WP-906"]);
    assert.equal(byId["WP-1001"].status, "waiting");
    assert.equal(out.workPackages.at(-1).id, "WP-1001");
    assert.equal(byId["WP-906"].status, "ready");

    const text = run();
    assert.match(text, /^WP\s+CP\s+Pri\s+Phase/m);
    assert.match(text, /^WP-901\s+\*\s+4\s+P9/m);
    assert.match(text, /^WP-906\s+2\s+P9/m);
    assert.match(text, /^WP-1001\s+1\s+P10/m);
    assert.match(text, /^critical path \(4\): WP-901 → WP-902 → WP-904 → WP-905$/m);
    assert.match(text, /^also critical \(tied chains\): WP-903$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
