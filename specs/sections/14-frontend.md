# 14. Frontend

The console is a Next.js 16 App Router app that talks only to the GraphQL API. It serves two audiences: operators who watch and fix flows, and developers who configure partners, grammars and mappings.

## Rules

- REQ-WEB-001 Server components fetch with the user’s access token from an encrypted, httpOnly session cookie. Client components use TanStack Query with the same typed documents from GraphQL Codegen.
- REQ-WEB-002 Sign-in is OIDC authorization code with PKCE in route handlers (`openid-client`), refresh handled server-side. Route protection runs in `proxy.ts`, the Next.js 16 successor to middleware.
- REQ-WEB-003 Tenant scope in the URL: `/t/[tenant]/...`, with a tenant switcher for users in several tenants.
- REQ-WEB-004 The UI hides or disables actions the role cannot perform. The API still enforces every check.
- REQ-WEB-005 Tables paginate on the server. Filters and sort live in URL search params so links can be shared.
- REQ-WEB-006 Monitoring lists refresh every 5 seconds while the tab is visible.
- REQ-WEB-007 WCAG 2.2 AA, full keyboard use, light and dark themes.
- REQ-WEB-008 Times show in the user’s time zone, with UTC on hover.
- REQ-WEB-009 Channel and envelope forms are generated from the Zod settings schemas (converted to JSON Schema), so a new channel type needs no new form code.
- REQ-WEB-010 A command palette (Cmd/Ctrl-K) searches artifacts by business reference, control number and filename, and jumps to any config item.

P8 additions (from the P8 backlog):

These P8 requirements follow the spec owner's decisions of 2026-12-28 on Q-954 to Q-970 and CR-087 to CR-093. CR-094 (the MCP payload setting, Q-957) was approved the same day.

- REQ-WEB-011 The grammar list has a "New grammar" action: blank, copy of an existing grammar, or import of an X12 template in the browser (REQ-GRM-020). Developer and Admin only.
- REQ-WEB-012 Partners, channels and routes have a "Clone" action that opens the create form filled from the source item, with codes, names, identifiers and hosts cleared for the user to enter and secrets never copied. A guided "New partner from a model partner" flow creates the partner, its identifiers, envelope profile, channels, route legs and translation rules from an existing partner in a fixed order with existing mutations, shows each step's result, and can resume or archive what it created after a failed step (Q-968). A Developer finishes everything except channel secrets, which the flow hands to an Admin.
- REQ-WEB-013 A partner's go-live checklist shows, from existing queries: each of its channels with a recent success (`Channel.lastSuccessAt`), an inbound test document from it parsed and translated without error, at least one test document exchanged in each direction its routes use, and no route leg still sending with the test indicator. Each item links to the screen that fixes it.
- REQ-WEB-014 Config screens offer archive and restore (REQ-API-012), show the where-used list before archiving, and have a "Show archived" filter. Users and keys show pending invitations and a remove-member action.
- REQ-WEB-015 Visual view (v1.2, from the WP-710 spike): the mapping studio has Code and Visual tabs over one draft. The Visual tab parses the script into an ordered graph in the browser and prints changes back into the script; untouched steps keep their source text and comments. Constructs the canvas cannot show are read-only code nodes edited only in the Code tab. Hooks and `@lib` modules stay code. Viewers see the canvas read-only. The canvas is fully usable from the keyboard (REQ-WEB-007).
- REQ-WEB-016 MCP payload access (Q-957, CR-094): the tenant security settings, beside the MFA policy, have an Admin-only toggle for MCP payload access, off by default. Turning it on needs a confirmation that states that document contents, which can hold personal and commercial data, will be sent to the assistant's model provider, outside the tenant's control.
- REQ-WEB-017 Payload viewer (spec owner, 2026-12-29; WP-842): wherever an artifact is shown, Operator and above can view a text payload inline, with Raw (decoded bytes, unchanged) and Format (one EDI segment per line, pretty-printed JSON and XML, CSV as a table). Partner content is rendered as text only; DTDs are never processed; binary payloads offer a download; at most 256 KiB is shown per load (Q-1001). A view resolves `downloadUrl`, so it is audited like a download (Q-1002, Q-1003).

P9 additions (spec owner, 2026-12-31): more drag and drop in the visual mapper (WP-921 to WP-924). The rules of REQ-WEB-015 hold for every drag: each edit goes through the graph library and the span-preserving printer, unchanged steps print byte-identical, saving runs the test cases, and Viewers stay read-only (REQ-WEB-004). Every drag has a single-pointer alternative that needs no drag and a keyboard alternative, and is announced to screen readers (REQ-WEB-007, WCAG 2.2 AA including 2.5.7 Dragging Movements).

- REQ-WEB-022 Drag to reorder steps: on the canvas and in the step list, a step can be dragged to a new place in its scope. Only the moves the step list already offers are drop targets (a variable stays before its use; no step crosses one it cannot swap with, `canMoveStep`); when moves are off for the script, dragging is off and says why.
- REQ-WEB-023 Function palette: every function node kind the graph library supports (the `ctx.fmt` date, decimal and pad formats, the `ctx.codes` lookups, `ctx.counters.next`, `ctx.state.get`) can be dragged onto an edge or an output field, and is inserted into that mapping line as compiling code after its settings are confirmed, with the value that fed the field as its input.
- REQ-WEB-024 Drop on a mapped field: dropping onto an output field that a step already sets, or mapping to it with the keyboard form, asks whether to replace the mapping or combine it (Q-1171: use the first value that is present, or join as text with a typed separator) and changes nothing until the choice is confirmed.
- REQ-WEB-025 Movable nodes: users drag canvas nodes to tidy the layout. Positions are saved in one structured `spur-layout` comment block after the script's default export (Q-1170), so they are shared, versioned and published with the mapping; the runtime never sees it. Moving a node rewrites only that block and is a draft change (unsaved mark, diff to published, tests on save). A malformed or hand-edited block is ignored with a visible warning and the computed layout; Reset removes the block. Viewers see the stored layout and cannot move nodes.

P10 additions (spec owner, 2026-12-31): a public landing page for people evaluating Spur. The spec owner decided Q-1160 to Q-1163 the same day.

- REQ-WEB-018 Landing page: the console serves one static landing page without sign-in, beside the guide under `/docs` (path per Q-1160). It holds no tenant data, sets the console's security headers, runs no script and makes no request outside the console's origin: no trackers, analytics, cookies, external fonts, styles, images or CDNs. It is built by `tools/docs-site` from sources in `docs/landing/` with no new dependency (Q-1123), meets REQ-WEB-007 in light and dark themes, and stays within a size budget (Q-1162).
- REQ-WEB-019 Landing page content, in this order: use cases (concrete scenarios such as retailer and supplier order, invoice and despatch flows, CSV or JSON to EDI and back, file drops over SFTP, AS2 and HTTP); who can use it (kinds of organisation, and the Admin, Developer, Operator and Viewer roles of section 15 with what each does); a feature tour (routes, mappings and the visual mapper, grammars, tracking and search, acknowledgements, the MCP server); how it works (a diagram of partners, channels, routes, mappings, delivery and acknowledgements); and get-started links into the guide (the first route in 15 minutes, the starter kit, the guide home). Every link resolves in the guide's page and anchor index.
- REQ-WEB-020 Landing page images and clips: screenshots (light and dark PNG stills) and a few short silent clips of key flows are taken by one script from the real console against invented data (the starter kit) and recorded in a manifest with their hashes; the build refuses an image or clip that is not in the manifest or does not match it. Clips are WebM recorded by Playwright, muted with no audio track, never autoplay, have a poster, a caption and a text alternative, and show the poster instead under `prefers-reduced-motion: reduce`, all without script (Q-1161). Pending CR-178 (proposed 2027-01-01, not yet approved): the clips become narrated walkthroughs of 45 to 90 seconds, WebM with VP9 video and Opus audio, voiced by a local text-to-speech engine from committed narration files that pass the same wording, invented-data and claims checks as the page, zoomed by the script to the part of the screen each step is about, with a WebVTT caption track and a transcript; they never autoplay and start with sound only when the visitor presses play. Until CR-178 is approved, the text above stands.
- REQ-WEB-021 Landing page claims: every statement about behaviour is backed by a test, a code path or a guide page, recorded in a claims register. Examples use invented partners and data only, with no ASC X12 transaction set (ADR-012) and no UNECE directory text (Q-1095). The page never calls the product released or production-ready (Q-1092).

## Screens

| Screen | Path under `/t/[tenant]` | Purpose | Key actions | Minimum role |
| --- | --- | --- | --- | --- |
| Dashboard | `/` | Volumes in and out by partner, errors, overdue acks, channel health, recent runs | Drill into any number | Viewer |
| Errors | `/errors` | Work queue grouped by error code and partner | Bulk retry, discard with reason, open mapping at the failing line | Operator |
| Inbound | `/inbound` | Files received | Download, reprocess, open trace | Viewer (download: Operator) |
| Documents | `/documents` | Parsed and translated documents | Tree, raw and output views; retry; discard | Viewer |
| Outbound | `/outbound` | Files sent, acknowledgement state | Resend, resend to another channel | Viewer (resend: Operator) |
| Trace | `/trace/[artifactId]` | Lineage graph from inbound bytes to outbound files, with event timeline | Open any node | Viewer |
| Runs | `/runs` | Runs with counts and duration | Run route now | Viewer (run: Operator) |
| Partners | `/config/partners`, `/config/partners/[id]` | Partners, identifiers, groups, envelope profiles, ack SLA | CRUD (Developer) | Viewer |
| Channels | `/config/channels`, `/config/channels/[id]` | Endpoints by type | CRUD, set secret, test connection, show egress IPs | Viewer (edit: Developer; secrets: Admin) |
| Routes | `/config/routes`, `/config/routes/[id]` | Inbound legs, outbound legs, merge policy, schedule | CRUD, dry run with a sample file (Developer) | Viewer |
| Translations | `/config/translations`, `/config/translations/[id]` | Translation rules | CRUD, which-rule-fires tester (Developer) | Viewer |
| Grammars | `/config/grammars`, `/config/grammars/[id]` | Packs and tenant grammars | YAML editor with schema validation, tree preview, parse sample, publish (Developer) | Viewer |
| Mapping studio | `/config/mappings/[id]` (`?version=<n>` opens a version) | Write and test mappings | Monaco with SDK and grammar types, test cases, run tests, diff to published, history, publish (Developer) | Viewer |
| Code lists | `/config/code-lists`, `/config/code-lists/[id]` | Lookup tables | Grid edit, CSV import and export (Developer) | Viewer |
| Counters and state | `/config/counters` | Current values | Reset counter (Admin) | Viewer (reset: Admin) |
| Users and keys | `/admin/users`, `/admin/api-keys` | Access | Invite, change role, create and revoke keys | Admin |
| Config bundles | `/admin/bundles` | Promotion between environments | Export, upload, preview diff, apply | Admin |
| Audit log | `/admin/audit` | Who changed what | Filter, export | Admin |
| Alert rules | `/admin/alert-rules` | Tenant alert rules (section 16, CR-042) | Add, edit, remove; set or replace a webhook URL, never shown | Admin |
| Webhooks | `/admin/webhooks` | Event webhook subscriptions and their delivery log (P8, REQ-API-016) | Add, edit, archive; rotate the signing secret (shown once); send a test event | Admin |
| Sign-in | `/admin/sign-in` | The tenant's own identity provider and email domains (P8, REQ-SEC-016) | Add or replace a SAML or OIDC provider, verify a domain, turn on | Admin |
| Invitation | `/invite/[token]` (outside tenant scope) | Accept an invitation (P8, REQ-SEC-014) | Sign in, accept | Signed-in user |

Config screens (Partners, Channels, Routes, Translations, Grammars, Mapping studio, Code lists) open for every role and appear in every role's navigation. Below Developer they are read-only: create, edit, save, parse, test, publish, secret and reset controls are hidden (REQ-WEB-004), and the API enforces every check (Q-151, Q-147).

Every config item has its own path: `/config/partners/[id]`, `/config/channels/[id]`, `/config/routes/[id]`, `/config/translations/[id]` (translation rules), `/config/code-lists/[id]`, `/config/grammars/[id]` and `/config/mappings/[id]`. The command palette (REQ-WEB-010), Trace node details and every other cross-screen link use these paths; a mapping version links to `/config/mappings/[mappingId]?version=<n>` (Q-140, Q-143, CR-020).

## Mapping studio behaviour

- Three panes: input tree with grammar field names, code editor, output tree or rendered output.
- Test cases run on save against the draft. Failing cases show a structural diff, and runtime errors highlight the source line.
- Path and field completion come from the grammar-generated types (REQ-GRM-013).
- Publishing shows the diff from the current published version and requires all test cases to pass (REQ-SCR-011).

* Grammar hints: hovering a node in the input or output tree, or a path or field in the code, shows its title, usage, description, example, code meanings and partner notes (REQ-GRM-015 to 018). Completion lists show the same text.
* The test bench warns when the mapping never sets an output field marked `usage: required`, and when it reads an input field marked `not-used`.
