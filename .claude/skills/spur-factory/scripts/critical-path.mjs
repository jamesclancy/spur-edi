// Critical path and priorities over the work packages that are not done yet.
//
// Only remaining packages (status other than "done") count, and only dependencies on remaining
// packages count: a dependency that is done, or that no work-package file defines, is ignored.
// Lengths are measured in packages.
//
// For each remaining package:
// - priority:   packages on the longest remaining chain that starts at this package, itself included.
//               The higher it is, the more work waits behind it.
// - depth:      packages on the longest remaining chain that ends at this package, itself included.
// - slack:      length of the critical path minus the longest chain through this package
//               (depth + priority - 1). Zero means it is on a longest chain.
// - critical:   slack is zero. When several chains tie for longest, all of them are critical.
// - downstream: remaining packages that depend on it, directly or indirectly.
// - criticalDownstream: how many of those are critical.
//
// criticalPath is one longest chain, from a package with no remaining dependencies to one that nothing
// remaining depends on. Where chains tie, it takes the package with the most critical downstream
// packages (the most critical work waiting behind it), then the lowest id. Downstream packages with
// slack are not counted: they do not move the finish.
//
// launchOrder sorts remaining packages for scheduling: critical first, then priority (high first),
// then criticalDownstream, then downstream (high first), then id.

// Work package ids sort by number, then suffix: WP-101 < WP-301 < WP-301b < WP-1001.
export const byId = (a, b) => {
  const [, na = "", sa = ""] = /^WP-(\d+)([a-z]?)/.exec(a) ?? [];
  const [, nb = "", sb = ""] = /^WP-(\d+)([a-z]?)/.exec(b) ?? [];
  return Number(na) - Number(nb) || (sa < sb ? -1 : sa > sb ? 1 : 0) || (a < b ? -1 : a > b ? 1 : 0);
};

/**
 * @param {Iterable<{id: string, deps: string[], status: string}>} packages
 * @returns {{
 *   criticalPath: string[],
 *   length: number,
 *   info: Map<string, {priority: number, depth: number, slack: number, critical: boolean, downstream: number, criticalDownstream: number}>,
 *   launchOrder: string[],
 *   cycles: string[],
 * }}
 */
export function computeCriticalPath(packages) {
  const remaining = new Map();
  for (const p of packages) if (p.status !== "done") remaining.set(p.id, p);

  const deps = new Map();
  const dependents = new Map();
  for (const id of remaining.keys()) dependents.set(id, []);
  for (const [id, p] of remaining) {
    const ds = [...new Set(p.deps)].filter((d) => d !== id && remaining.has(d)).sort(byId);
    deps.set(id, ds);
    for (const d of ds) dependents.get(d).push(id);
  }
  for (const list of dependents.values()) list.sort(byId);

  const cycles = [];
  // Longest chain from each node along `edges`, memoised; a cycle is cut where it is found.
  function longest(edges) {
    const memo = new Map();
    const onStack = new Set();
    const walk = (id) => {
      if (memo.has(id)) return memo.get(id);
      if (onStack.has(id)) {
        if (!cycles.includes(id)) cycles.push(id);
        return 0;
      }
      onStack.add(id);
      let best = 0;
      for (const next of edges.get(id)) best = Math.max(best, walk(next));
      onStack.delete(id);
      memo.set(id, best + 1);
      return best + 1;
    };
    for (const id of [...remaining.keys()].sort(byId)) walk(id);
    return memo;
  }
  const priority = longest(dependents);
  const depth = longest(deps);

  const length = Math.max(0, ...priority.values());
  const info = new Map();
  for (const id of remaining.keys()) {
    const through = depth.get(id) + priority.get(id) - 1;
    info.set(id, {
      priority: priority.get(id),
      depth: depth.get(id),
      slack: length - through,
      critical: length > 0 && through === length,
      downstream: 0,
      criticalDownstream: 0,
    });
  }

  // Transitive dependents
  for (const id of remaining.keys()) {
    const seen = new Set();
    const stack = [...dependents.get(id)];
    while (stack.length) {
      const next = stack.pop();
      if (seen.has(next) || next === id) continue;
      seen.add(next);
      stack.push(...dependents.get(next));
    }
    info.get(id).downstream = seen.size;
    info.get(id).criticalDownstream = [...seen].filter((d) => info.get(d).critical).length;
  }

  // One longest chain: start at a critical root, then step to a critical dependent whose priority
  // is one less, until the end of the chain. Ties go to most critical downstream, then lowest id.
  const best = (ids) =>
    ids.sort((a, b) => info.get(b).criticalDownstream - info.get(a).criticalDownstream || byId(a, b))[0];
  const criticalPath = [];
  let current = best([...remaining.keys()].filter((id) => info.get(id).critical && info.get(id).depth === 1));
  while (current) {
    criticalPath.push(current);
    const want = info.get(current).priority - 1;
    current = best(dependents.get(current).filter((d) => info.get(d).critical && info.get(d).priority === want));
  }

  const launchOrder = [...remaining.keys()].sort((a, b) => {
    const x = info.get(a);
    const y = info.get(b);
    return (
      Number(y.critical) - Number(x.critical) ||
      y.priority - x.priority ||
      y.criticalDownstream - x.criticalDownstream ||
      y.downstream - x.downstream ||
      byId(a, b)
    );
  });

  return { criticalPath, length, info, launchOrder, cycles };
}
