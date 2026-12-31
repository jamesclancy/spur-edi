# Q-1170: Where the visual mapper keeps node positions that users drag

- Raised by: Planner (P9 visual mapper drag and drop), 2026-12-31
- Spec: REQ-WEB-025 (new), REQ-WEB-015 ("the script stays the only stored form"), REQ-WEB-004,
  REQ-WEB-007; WP-833 deliverable 4 ("computed layout; no stored positions"); WP-924; Q-968;
  AGENTS.md frozen contracts (`packages/db/schema`, `apps/api/schema.graphql`); spec owner's
  decision of 2026-12-31 (movable nodes)
- Status: open

## Question

The spec owner asked for nodes that users can drag to tidy the canvas. The script is the only stored
form of a mapping (REQ-WEB-015) and the graph is never stored; WP-833 computes the layout fresh each
time. Dragged positions need a home. Where should they live, and may Viewers move nodes?

## Facts

- Canvas node ids are built from kind and step path, so they change when steps move; positions need a
  key of their own (kind, label and occurrence), whatever the store.
- The span-preserving printer (WP-831) keeps the preamble and comments byte for byte. A comment block
  would survive edits, but any position change would then change the draft: it marks it unsaved, runs
  the test cases on save, shows in "diff to published", needs Developer to save, and makes a new
  version on publish. Config bundles and promotion would carry it.
- The console already keeps per-user state in `localStorage` for the "new partner from a model
  partner" flow, keyed by user and tenant (Q-968, `progressKey`).
- A server-side store needs a table (frozen `packages/db/schema`) and a query and mutation (frozen
  `apps/api/schema.graphql`): a change request, RLS, bundle rules and audit decisions.

## Options

- **(a) A structured comment block in the script**, for example a trailing
  `/* @spur-layout {"v":1,…} */` that the printer keeps and the runtime ignores. Shared with every
  user and travels with versions and bundles; every move is a script change with the costs above, and
  Viewers can never move nodes.
- **(b) Per-user browser storage** (`localStorage`), one entry per user, tenant, mapping and version
  (`draft` starts from its base version's layout), node keys hashed so no script text, path or value
  is stored, validated with Zod on read, at most 256 KB per user and tenant with the least recently
  used mappings dropped first, and a "Reset layout" action. No script, schema or API change. Not
  shared between users or browsers.
- **(c) A server-side layout store**: a tenant-scoped table and a query and mutation. Shared and
  durable, but needs CR-156 (db schema and GraphQL schema), RLS and cross-tenant tests, and a decision
  on bundles and audit.
- **(d) No persistence**: positions last until the page is left; reload restores the computed layout.

## Reading taken (recommended)

Option (b). It keeps REQ-WEB-015 exactly (the script is the only stored form and moves never touch
it), touches no frozen contract, follows the Q-968 precedent and fits one package. Viewers stay
read-only: under this reading they cannot move nodes either (moving would be harmless, but
REQ-WEB-004 and the brief say Viewers stay read-only; the spec owner may allow it). The 256 KB limit
is a proposal. WP-924 is planned around this reading and is re-planned if the spec owner chooses
another option; (c) would start with CR-156.

## Decision needed

Before WP-924 is built.
