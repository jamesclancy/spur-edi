# Q-1211: Which node keys a position rewrite keeps, when the library cannot list the canvas's nodes

- Raised by: Builder (WP-924), 2026-12-31
- Spec: REQ-WEB-025; WP-924 deliverables 2, 4, 5 and 6 ("positions whose key no node has are
  dropped whenever the block is rewritten"; a rewrite over the cap "drops the positions of the
  nodes furthest down the step order"; `setPositions(graph, changes)`); Q-1170
- Status: answered

## Question

The canvas's nodes (reads, targets, functions, context values and so on) are made in
`apps/web/src/lib/mappings/canvas.ts`, which `packages/mapping-graph` must not import (WP-924 AC7).
The library therefore cannot tell by itself which node keys exist, or their step order. How do the
rewrite's pruning and the cap know them?

## Facts

- WP-924b's canvas computes each node's key with `nodeKey` while it builds its nodes, in step
  order.
- The library prints the block without `original` too (deliverable 4), where nothing says which
  keys exist.
- Other edits (a step removed, a field dropped) keep `graph.positions` as it is, and never rewrite
  the block (deliverable 4).

## Options

1. `setPositions(graph, changes, keys)`: the caller passes every node key of the canvas in step
   order. The rewrite keeps only those keys, in that order, and the cap drops from the end. The
   library-style print writes the stored positions as they are (nothing is lost).
2. Copy the canvas's node walk into the library so it lists the keys itself. Two walks that must
   agree node for node, or positions are dropped by mistake.

## Conservative reading taken

Option 1. One walk makes the nodes (the canvas), the library only hashes and stores; positions of
removed nodes go at the next move or reset, as the WP says, and never at an unrelated edit or a
library-style print. `nodeKey` also takes an optional `within` (the variable, target or action a
value's node feeds), so the same read in two steps gets two keys that a step move never swaps.
Marked `Q-1211` (decided) in `packages/mapping-graph/src/layout.ts` (`setPositions`).

## Decision needed

Before WP-924b is built.

## Decision

Decided by the spec owner on 2027-01-01: option 1, the reading taken, as written ("Accept").
`setPositions(graph, changes, keys)` takes the canvas's node keys in step order; positions of keys
not in that list are dropped, and over the 64 KiB cap the last keys in the list are dropped first.
