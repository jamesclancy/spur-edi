# 3. Glossary

These terms are used with exactly these meanings in code, UI and docs.

| Term | Meaning |
| --- | --- |
| Tenant | Isolated workspace with its own partners, configuration and data. Every tenant-owned row carries `tenant_id`. |
| Partner | A trading partner, or the tenant itself (`is_self`). Has identifiers per standard (qualifier plus id). |
| Partner group | Named set of partners, accepted anywhere a partner filter is accepted. |
| Editype | A format family: `edifact`, `x12`, `xml`, `json`, `csv`, `fixed`, `raw`. |
| Message type | A named structure within an editype, for example `ORDERS_D96A` or `X12_850_004010`. |
| Grammar | Versioned definition of one editype and message type: syntax, structure tree, record layouts. |
| Interchange | One transmitted file. May hold an envelope and many documents. |
| Document | One business message: one UNH..UNT, one ST..SE, one XML or JSON root, or one CSV file. |
| Tree | The in-memory node tree of a parsed document. Mappings read and write trees. |
| Path | A string that selects nodes in a tree, for example `SG25/LIN[1082=10]`. |
| Mapping | A TypeScript script that reads one input tree and writes zero or more output trees. |
| Translation rule | Chooses the mapping for a document by editype, message type, partners and an optional `alt` key. |
| Channel | A configured endpoint that receives or sends files, such as an SFTP account, a mailbox or an S3 prefix. |
| Route | A flow: inbound legs that collect files, processing options, and outbound legs that deliver results. |
| Artifact | Any tracked item in the pipeline: inbound file, document, translated document, outbound file. |
| Stage | Where an artifact is in the pipeline: received, parsed, translated, enveloped, sent. |
| Lineage | Parent-child edges between artifacts. |
| Run | One execution of the engine for one trigger: schedule, event, manual, retry, reprocess, resend. |
| Envelope profile | How outbound documents are wrapped and numbered for a partner (UNB/UNZ, ISA/GS). |
| Merge policy | Whether outbound documents to the same destination share one interchange, and when it is closed. |
| Code list | Lookup table for code conversion and code validation, for example units of measure. |
| Counter | Named atomic sequence, for invoice numbers and control numbers. |
| State store | Key-value storage that mappings may read and write across runs. |
| Config bundle | Exported, versioned snapshot of a tenant’s configuration, grammars and mappings. Secrets excluded. |
| Holdout scenario | End-to-end test kept away from builder agents, used to judge a phase. |
| Digital twin | A simulated partner or server used in tests. |
| Archived | A configuration item hidden from lists, pickers and the config snapshot, kept for traces and restorable (P8, REQ-API-012). Not the same as inactive. |
| Invitation | A pending membership sent by email, accepted by signing in with the invited, verified email (P8, REQ-SEC-014). |
| Membership scope | The partners a scoped member may see and act on; an unscoped membership covers the whole tenant (P8, REQ-SEC-015). |
| Webhook subscription | A tenant URL that receives signed, metadata-only document events (P8, REQ-API-016). |
| MCP server | The Model Context Protocol server through which AI assistants call Spur as a tenant principal (P8, REQ-MCP-001). |
| Visual view | The canvas view of a mapping in the mapping studio, parsed from and printed back into the script (P8, REQ-WEB-015). |
