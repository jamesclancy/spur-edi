# 2. Product scope

Spur v1 MUST provide the capabilities below. Each maps to a feature defined later in this spec and to the phase that delivers it.

## Capability catalogue

| Capability | Spur feature | Phase |
| --- | --- | --- |
| Translate between any supported formats: EDIFACT, X12, XML, JSON, CSV, fixed-width; later SAP IDoc, TRADACOMS, Excel and text templates | Editypes `edifact`, `x12`, `xml`, `json`, `csv`, `fixed`, `raw` in v1; `idoc`, `tradacoms`, `xlsx`, `template` in v1.1 | P1, P7 |
| Describe any message structure declaratively | Grammar documents (YAML or JSON, validated by JSON Schema): syntax, structure tree, records | P1 |
| Ready-made definitions for common standards | EDIFACT packs generated from UNECE directories, D96A first; X12 from customer-supplied definitions (section 20) | P1 |
| Map data with code, not only configuration | TypeScript mapping scripts in a WebAssembly sandbox, versioned, with test cases | P2 |
| Define flows from where files arrive to where results go, including pass-through without translation | Routes with inbound legs and outbound legs; passthrough mode | P3 |
| Choose a mapping per partner, and chain translations | Translation rules chosen by specificity; chaining from inside a mapping | P3 |
| Handle partner-specific variations of a standard | Envelope profiles per partner and grammar overlays (`extends`) | P1, P3 |
| Convert codes between partner and internal values | Code lists | P2 |
| Generate unique numbers and remember values between runs | Counters and a key-value state store | P2 |
| Send and match functional acknowledgements | Generated CONTRL, 997 and 999; matching of inbound acks; overdue alerts | P3 |
| Combine documents into interchanges with correct envelopes | Envelope profiles and merge policies | P3 |
| Exchange files over common protocols, including AS2 and connections to VANs | `s3`, `localdir`, `sftp`, `sftp-server`, `ftp`, `ftps`, `http-in`, `http-out`, `smtp`, `imap`, `pop3`, `ses-in`, `as2` (AWS Transfer Family); `database` in v1.1 | P4, P7 |
| Configure everything from a web console | Next.js console | P5 |
| Monitor every file and document, and trace any output to its input | Inbound, Documents, Outbound, Errors, Runs views and a lineage trace | P5 |
| Retry failures, resend outputs, reprocess inputs | Scheduled and event runs, retry, resend, reprocess | P3 |
| Promote configuration from test to production | Config bundles: export, diff, import, promote between environments | P6 |
| Run at high volume | Design point 10 million documents a day, peaks of 1,000 a second (section 16) | P6 |
| Start new grammars from the product: customer-supplied X12 definitions and more EDIFACT releases (P8 backlog, entry 1) | `spur grammar import-x12`, a console "New grammar" action with X12 import, more UN/EDIFACT directory packs (REQ-GRM-020, REQ-GRM-021) | P8 |
| Onboard the next partner like the last one (P8 backlog, entry 2) | Clone partners, channels and routes; a guided "new partner from a model partner" flow; a go-live checklist (REQ-WEB-012, REQ-WEB-013) | P8 |
| Retire configuration and people (P8 backlog, entry 3) | Archive and restore with a where-used check; remove a member (REQ-API-012, REQ-API-013) | P8 |
| Manage access (P8 backlog, entry 4) | Email invitations, partner-scoped memberships, tenant-managed single sign-on (REQ-SEC-014 to REQ-SEC-016) | P8 |
| Validate or translate a document on request (P8 backlog, entry 5) | Synchronous validate and translate endpoints (REQ-API-015) | P8 |
| Tell tenant systems about document events (P8 backlog, entry 6) | Signed event webhooks carrying metadata only (REQ-API-016, REQ-SEC-017) | P8 |
| Map without writing code (P8 backlog, entry 7; v1.2) | A visual view of the mapping studio over the same script (REQ-WEB-015) | P8 |
| Let AI assistants work with Spur on a tenant's behalf (P8 backlog, entry 8) | An MCP server over the GraphQL API, local and hosted (REQ-MCP-001 to REQ-MCP-010) | P8 |
| Learn Spur without reading the build spec (P9 backlog, entry 1) | A user guide with a reference generated from the settings schemas and error catalogue, contextual help links from the console, and a starter kit config bundle (REQ-WEB-009) | P9 |
| Import a UN/EDIFACT directory the user downloaded, in the console (moved from the P7 backlog by the spec owner, 2026-12-31) | "New grammar" reads the UNECE zip in the browser, never uploads it, and saves a grammar draft and its code lists in that tenant only (REQ-WEB-011, REQ-GRM-021, Q-1095) | P9 |
| Map by dragging more than fields (spec owner, 2026-12-31) | Drag and drop in the visual mapper: reorder steps, a function palette, replace or combine on a mapped field, and movable nodes, each with a keyboard and single-pointer alternative (REQ-WEB-022 to REQ-WEB-025) | P9 |
| Show people evaluating Spur what it is for and how to start (spec owner, 2026-12-31) | A public landing page served by the console beside `/docs`: use cases, who can use it, a feature tour with scripted screenshots, how it works, and get-started links into the guide (REQ-WEB-018 to REQ-WEB-021) | P10 |

## Further goals

- Serverless by default: nothing always-on in AWS except the database and NAT.
- Local first: every feature runs offline on a laptop with Docker.
- Traceability: one click from an outbound file back to the inbound bytes that produced it.
- Safe scripting: mappings cannot reach the network, the file system or another tenant.
- Mapping engineering: immutable versions, diffs, test cases with golden outputs, publish blocked on failing tests.
- Config as code: the whole configuration exports to a Git-friendly folder.
- Search by business reference (PO number, invoice number) and control number.

## Non-goals for v1

- Writing an AS2 server; AS2 uses AWS Transfer Family.
- Operating a VAN.
- A visual drag-and-drop mapper; v1 is script-first. v1.2 (P8) adds a visual view over the mapping script, which stays the only stored form (REQ-WEB-015), and P9 adds drag and drop to it: reordering steps, a function palette, replace or combine on a mapped field, and movable nodes whose positions are a comment in the script (REQ-WEB-022 to REQ-WEB-025). The graph is still never stored.
- Bundling licensed X12 implementation guides.
- Real-time push to the browser; the UI polls.
- Multi-region active-active deployment.
