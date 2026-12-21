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
- A visual drag-and-drop mapper; v1 is script-first.
- Bundling licensed X12 implementation guides.
- Real-time push to the browser; the UI polls.
- Multi-region active-active deployment.
