# WP-508: Trace view
Phase: P5 · Packages: apps/web (trace route), packages/ui · Depends on: WP-506
Requirements: REQ-API-011, REQ-WEB-004, REQ-WEB-007, REQ-WEB-008; section 14 screen Trace; section 3 Lineage, Artifact, Stage; section 15 role matrix

## Goal
From any artifact, a user opens `/t/[tenant]/trace/[artifactId]` and sees the whole lineage from inbound bytes to outbound files as a graph, plus a timeline of events. Every node shows its kind, stage, status and key references, and opens its details. The page reads `trace` and `artifact`, which come from the tracking store, so it shows current state even while lists lag (REQ-API-011).

## Inputs
- Section 14 Trace row, section 13 `trace`, `Trace`, `TraceEdge`, `Artifact`, `ArtifactEvent`, section 8 stages and statuses.
- WP-506: shell, typed documents, `Time`, `RoleGate`, Playwright and axe setup.
- React Flow (section 5 UI kit, ADR-009).

## Deliverables
- Route `apps/web/app/t/[tenant]/trace/[artifactId]/page.tsx` using `trace(artifactId)` for nodes and edges.
- Lineage graph with React Flow: automatic left-to-right layout by stage (received, parsed, translated, enveloped, sent). Node cards show kind, direction, stage, status (colour plus text, not colour alone), message type, partners, business and control reference, and ack state for outbound files. Superseded branches are visually distinct and can be collapsed. The artifact from the URL is highlighted.
- Node details panel on select: all `Artifact` metadata, the error with code, message and help, and links to the mapping version, route, channel and partners. Download (operator, through `downloadUrl`) and the tree view for documents (operator) follow the role matrix.
- Event timeline: the merged `events` of all nodes ordered by time, with level, code and message, filterable by node and level. Times use the shared `Time` component (REQ-WEB-008).
- Keyboard and screen-reader access: an equivalent list or tree view of the lineage for users who cannot use the graph canvas, with every node focusable (REQ-WEB-007).
- "Open trace" links from WP-507 lists already point here.

## Acceptance criteria
- [ ] AC1 For the mock lineage (inbound file, documents, translated documents, outbound files), the graph shows every node of `trace.nodes` and every edge of `trace.edges`, laid out by stage ("Lineage graph").
- [ ] AC2 Selecting a node opens its details, and "Open" on any node navigates to that node's trace ("Open any node").
- [ ] AC3 The timeline lists every event of every node in time order, and filters by node and level ("timeline").
- [ ] AC4 A superseded branch is drawn distinctly and can be collapsed and expanded.
- [ ] AC5 Download and tree controls are hidden for viewers and shown for operators (REQ-WEB-004).
- [ ] AC6 The lineage is fully usable by keyboard through the list view. The page has no serious or critical axe violations in light and dark themes (REQ-WEB-007).

## Test plan
- Component tests for layout and timeline ordering with mocked data (AC1, AC3, AC4).
- Playwright e2e against `pnpm api:mock` for AC2, AC5, AC6.
- Test names carry ids, for example `REQ-WEB-007 trace list view keyboard navigation`.

## Out of scope
- API changes. The trace walk and its limits belong to WP-504.
- Monitoring lists (WP-507).

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
