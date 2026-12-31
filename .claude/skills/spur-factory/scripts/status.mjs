#!/usr/bin/env node
// Work-package status for the Spur factory.
// Reads specs/wp/WP-*.md, merged work packages from origin/main commit subjects and merged PR titles,
// and open PRs from the GitHub CLI. Prints a table, or JSON with --json.
// Ids are WP-nnn with an optional letter suffix (WP-301b), which is a package of its own.
// Each package not done also gets critical, priority, slack and downstream (see critical-path.mjs),
// and the summary gets criticalPath, criticalPathLength, critical and launchOrder.
// Usage: node status.mjs [--json] [--no-fetch]
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { byId, computeCriticalPath } from "./critical-path.mjs";

const args = new Set(process.argv.slice(2));
const asJson = args.has("--json");
const root = process.cwd();
const wpDir = join(root, "specs", "wp");
const warnings = [];

function run(cmd, cmdArgs) {
  try {
    return execFileSync(cmd, cmdArgs, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    return null;
  }
}

// 1. Work packages
const wps = new Map();
if (!existsSync(wpDir)) {
  warnings.push("specs/wp not found: run this from the repository root.");
} else {
  for (const file of readdirSync(wpDir).sort((a, b) => byId(a, b))) {
    const m = file.match(/^WP-(\d{3,4}[a-z]?)/);
    if (!m) continue;
    const id = `WP-${m[1]}`;
    const text = readFileSync(join(wpDir, file), "utf8");
    const title = (text.match(/^#\s+(.+)$/m)?.[1] ?? file).trim();
    const phase = text.match(/Phase:\s*(P\d+)/)?.[1] ?? "?";
    const depMatch = text.match(/Depends on:\s*([^\n]*)/);
    if (!depMatch) warnings.push(`${id} has no "Depends on:" line; treating it as having no dependencies.`);
    const depLine = depMatch?.[1] ?? "";
    const deps = [...depLine.matchAll(/WP-(\d{3,4}[a-z]?)/g)].map((d) => `WP-${d[1]}`).filter((d) => d !== id);
    wps.set(id, { id, file: `specs/wp/${file}`, title, phase, deps, status: "waiting", pr: null, branch: null });
  }
}

// 2. Merged work packages: squash-merge subjects end with "(WP-nnn)"
if (!args.has("--no-fetch")) {
  if (run("git", ["fetch", "--quiet", "origin"]) === null) warnings.push("git fetch failed; using local refs.");
}
const ref = run("git", ["rev-parse", "--verify", "--quiet", "origin/main"]) ? "origin/main" : "main";
const log = run("git", ["log", ref, "--format=%s"]);
const done = new Set();
if (log === null) warnings.push(`could not read git log for ${ref}.`);
else for (const line of log.split("\n")) for (const m of line.matchAll(/\(WP-(\d{3,4}[a-z]?)\)/g)) done.add(`WP-${m[1]}`);
// A squash merge can take the commit message instead of the PR title, so also count
// merged PRs into main whose title ends with "(WP-nnn)".
const mergedJson = run("gh", ["pr", "list", "--state", "merged", "--base", "main", "--limit", "500", "--json", "number,title"]);
if (mergedJson === null) warnings.push("gh pr list --state merged failed; done is read from commit subjects only.");
else
  for (const pr of JSON.parse(mergedJson)) {
    const id = pr.title.match(/\((WP-\d{3,4}[a-z]?)\)\s*$/)?.[1];
    if (id && !done.has(id)) {
      done.add(id);
      warnings.push(`${id} is done by merged PR #${pr.number}, but its squash commit subject on ${ref} lacks "(${id})".`);
    }
  }

// 3. Open PRs
const prJson = run("gh", ["pr", "list", "--state", "open", "--limit", "200", "--json", "number,title,headRefName,labels,isDraft,url"]);
const openByWp = new Map();
const openPlanPRs = [];
const openGatePRs = [];
if (prJson === null) warnings.push("gh pr list failed (is gh installed and logged in?); open PRs are not shown.");
else {
  for (const pr of JSON.parse(prJson)) {
    const labels = pr.labels.map((l) => l.name);
    if (labels.includes("factory:plan")) openPlanPRs.push({ number: pr.number, title: pr.title, url: pr.url });
    if (labels.includes("factory:gate")) openGatePRs.push({ number: pr.number, title: pr.title, url: pr.url });
    const id = pr.title.match(/\((WP-\d{3,4}[a-z]?)\)/)?.[1] ?? (pr.headRefName.match(/^wp-(\d{3,4}[a-z]?)/i) ? `WP-${pr.headRefName.match(/^wp-(\d{3,4}[a-z]?)/i)[1]}` : null);
    if (!id) continue;
    openByWp.set(id, { number: pr.number, branch: pr.headRefName, labels: pr.labels.map((l) => l.name), draft: pr.isDraft, url: pr.url });
  }
}

// 4. Status per work package
const label = (pr, name) => pr.labels.includes(name);
for (const wp of wps.values()) {
  const pr = openByWp.get(wp.id);
  if (done.has(wp.id)) wp.status = "done";
  else if (pr) {
    wp.pr = pr.number;
    wp.branch = pr.branch;
    if (label(pr, "factory:blocked")) wp.status = "blocked";
    else if (label(pr, "factory:approved")) wp.status = "approved";
    else if (label(pr, "factory:changes-requested")) wp.status = "changes-requested";
    else wp.status = "needs-review";
  } else {
    const missing = wp.deps.filter((d) => !done.has(d));
    wp.status = missing.length === 0 ? "ready" : "waiting";
    wp.waitingOn = missing;
  }
}

// Dependency order (topological, stable by id) for merging and display
const order = [];
const seen = new Set();
function visit(id, stack = new Set()) {
  if (seen.has(id) || !wps.has(id)) return;
  if (stack.has(id)) { warnings.push(`dependency cycle at ${id}`); return; }
  stack.add(id);
  for (const d of wps.get(id).deps) visit(d, stack);
  stack.delete(id);
  seen.add(id);
  order.push(id);
}
for (const id of [...wps.keys()].sort(byId)) visit(id);

const list = order.map((id) => wps.get(id));

// Critical path and priorities over the packages that are not done (see critical-path.mjs)
const cp = computeCriticalPath(list);
for (const id of cp.cycles) warnings.push(`dependency cycle at ${id}; the critical path ignores the edge that closes it`);
for (const w of list) {
  const i = cp.info.get(w.id);
  w.critical = i?.critical ?? false;
  w.priority = i?.priority ?? null;
  w.slack = i?.slack ?? null;
  w.downstream = i?.downstream ?? null;
}

// Gate reports merged on main (specs/gates/G<n>-report.md) and phase completion
const gateFiles = run("git", ["ls-tree", "--name-only", ref, "specs/gates/"]) ?? "";
const gatesMerged = [...gateFiles.matchAll(/G(\d+)-report\.md/g)].map((m) => `G${m[1]}`).sort();
const phases = {};
for (const w of list) {
  const p = (phases[w.phase] ??= { phase: w.phase, total: 0, done: 0 });
  p.total += 1;
  if (w.status === "done") p.done += 1;
}
for (const p of Object.values(phases)) p.complete = p.total > 0 && p.done === p.total;
const summary = {
  ready: list.filter((w) => w.status === "ready").map((w) => w.id),
  needsReview: list.filter((w) => w.status === "needs-review").map((w) => ({ wp: w.id, pr: w.pr })),
  changesRequested: list.filter((w) => w.status === "changes-requested").map((w) => ({ wp: w.id, pr: w.pr })),
  approved: list.filter((w) => w.status === "approved").map((w) => ({ wp: w.id, pr: w.pr })),
  blocked: list.filter((w) => w.status === "blocked").map((w) => ({ wp: w.id, pr: w.pr })),
  done: list.filter((w) => w.status === "done").map((w) => w.id),
  criticalPath: cp.criticalPath,
  criticalPathLength: cp.length,
  critical: list.filter((w) => w.critical).map((w) => w.id),
  launchOrder: cp.launchOrder,
  phases: Object.values(phases).sort((a, b) => Number(a.phase.slice(1)) - Number(b.phase.slice(1))),
  gatesMerged,
  openPlanPRs,
  openGatePRs,
};

if (asJson) {
  console.log(JSON.stringify({ ref, workPackages: list, summary, warnings }, null, 2));
} else {
  const rows = list.map((w) => [w.id, w.critical ? "*" : "", w.priority ?? "", w.phase, w.status, w.pr ? `#${w.pr}` : "", w.status === "waiting" ? w.waitingOn.join(", ") : "", w.title]);
  const head = ["WP", "CP", "Pri", "Phase", "Status", "PR", "Waiting on", "Title"];
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  const fmt = (r) => r.map((c, i) => String(c).padEnd(widths[i])).join("  ").trimEnd();
  console.log(fmt(head));
  console.log(widths.map((w) => "-".repeat(w)).join("  "));
  for (const r of rows) console.log(fmt(r));
  console.log("");
  console.log("CP: * on a longest remaining dependency chain. Pri: packages on the longest remaining chain starting here.");
  console.log(`critical path (${cp.length}): ${cp.criticalPath.join(" → ") || "none"}`);
  const others = summary.critical.filter((id) => !cp.criticalPath.includes(id));
  if (others.length) console.log(`also critical (tied chains): ${others.join(" ")}`);
  console.log(`ready: ${summary.ready.join(" ") || "none"}`);
  console.log(`needs review: ${summary.needsReview.map((x) => `#${x.pr}`).join(" ") || "none"}`);
  console.log(`changes requested: ${summary.changesRequested.map((x) => `#${x.pr}`).join(" ") || "none"}`);
  console.log(`approved: ${summary.approved.map((x) => `#${x.pr}`).join(" ") || "none"}`);
  console.log(`blocked: ${summary.blocked.map((x) => `#${x.pr}`).join(" ") || "none"}`);
  console.log(`phases: ${summary.phases.map((p) => `${p.phase} ${p.done}/${p.total}${p.complete ? " complete" : ""}`).join(", ") || "none planned"}`);
  console.log(`gates merged: ${gatesMerged.join(" ") || "none"}`);
  console.log(`open plan PRs: ${openPlanPRs.map((x) => `#${x.number}`).join(" ") || "none"}; open gate PRs: ${openGatePRs.map((x) => `#${x.number}`).join(" ") || "none"}`);
  for (const w of warnings) console.log(`warning: ${w}`);
}
