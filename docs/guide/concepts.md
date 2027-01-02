# Concepts

Spur receives business documents from trading partners, checks them, translates them and sends
the results on. This page explains the parts you configure and the records Spur keeps of what it
did. The words match the console's labels and the [glossary](#glossary) at the end. When you have
read it, build your first route with [A first route in 15 minutes](getting-started.md).

```text
partner ──file──▶ inbound channel ─▶ route: parse ─▶ translate ─▶ envelope ─▶ outbound channel ──file──▶ partner
                                           │            │
                                        grammar    translation rule ─▶ mapping
```

## Tenants and roles

A [tenant](#glossary) is an isolated workspace: its partners, configuration and data are its own,
and no other tenant can read them. Console paths start with the tenant, as in `/t/acme/`. A person
belongs to a tenant through a membership with one role:

| Role | What the role adds |
| --- | --- |
| Viewer | Sees dashboards, lists, traces and metadata, and every config screen read-only. |
| Operator | Downloads payloads and views trees; retries, reprocesses, resends and discards; runs a route. |
| Developer | Edits partners, channels, routes, rules, grammars, mappings and code lists; publishes; archives and restores config items. |
| Admin | Users, roles and API keys; channel secrets; counter resets; config bundles; invitations, membership scopes and tenant sign-in; webhooks; the MCP payload setting. |

Each role can do everything the roles above it in the table can. The console hides or disables
what your role cannot do, and the API checks every request again. A membership may also be scoped
to some partners: a scoped member is an Operator or a Viewer who sees only those partners' files
and documents.

## Partners and identifiers

A [partner](#glossary) is a company you exchange documents with. Your own company is a partner
too, marked as self; the local seed calls it `SELF`. On **Config > Partners**, each partner has a
code, a name and its **Identifiers**: one per standard, a qualifier and a value. Spur reads the
sender and receiver from an X12 or EDIFACT interchange header and looks them up there. Files
without such a header, such as CSV or JSON, get their partners from the route's inbound leg (its
fixed from and to partners) or from the mapping. An outbound document goes to the partner that
sent the inbound one, as a reply would, unless the mapping names another receiver.

A partner group is a named set of partners, accepted wherever a partner filter is, for example in
a translation rule.

## Channels

A [channel](#glossary) is an endpoint that receives files (direction `IN`) or sends them
(direction `OUT`): an SFTP account, a mailbox, an S3 prefix, an HTTP endpoint, an AS2 partner or a
local folder. On **Config > Channels**, the form for each type is generated from its settings
schema, so the [settings reference](reference/index.md#channel-settings) lists the same fields.
Secrets, such as passwords and keys, are set by an Admin and never shown again. The
[channel guides](channels/index.md) explain each type.

## Routes

A [route](#glossary) is a flow from inbound channels to outbound channels, on **Config > Routes**.

- **Inbound legs** say which channel to collect from and, optionally, the editype and message type
  to expect, the fixed from and to partners, and what to do with an unknown partner (**Unknown
  partner policy**: `ERROR` or `ACCEPT`). Legs are tried in order.
- **Outbound legs** say which channel delivers the results and, optionally, for which partner,
  group or message type, with which envelope profile, and the **Merge policy**: one file per
  document, or documents to the same destination merged into one file per run or per time window.
- **Mode** `TRANSLATE` parses each file and runs a mapping. Mode `PASSTHROUGH` parses each file
  but skips translation: its documents are enveloped and sent on as they are, and a file sent on
  as one file keeps its name.

A route runs on the inbound channel's schedule, when a file arrives, or by hand with **Run route
now** on **Runs**.

## Grammars

A [grammar](#glossary) describes one message type of one editype (`edifact`, `x12`, `xml`,
`json`, `csv`, `fixed` or `raw`): its syntax, its structure tree and its record layouts. Spur
parses and validates input with it, and writes output with it. On **Config > Grammars**, a
grammar is a YAML document with versions: a draft is edited and tested against a sample file,
then published. A published version never changes.

Where grammars come from:

- **Samples**: invented grammars for each editype in `packages/grammar-packs/samples`, such as the
  CSV and JSON `acme_order_v1` orders the tutorial uses.
- **X12 definitions you supply**: Spur ships no X12 transaction sets. You import a definition
  you are licensed to use, with **New grammar > Import an X12 template** or
  `spur grammar import-x12`.
- **UN/EDIFACT directory packs you generate**: Spur ships no UN/EDIFACT directory content. You
  download a directory release from UNECE yourself and generate the grammars from it on your own
  machine.

The [grammars guide](grammars/index.md) explains each source, with pages for
[X12](grammars/x12.md) and [UN/EDIFACT](grammars/edifact.md).

## Mappings and test cases

A [mapping](#glossary) is a TypeScript script that reads one parsed document and writes zero or
more output documents. It is edited in the **Mapping studio**, in the **Code** tab or on the
**Visual** canvas, and runs in a sandbox with limits on memory and time. A mapping has a draft and
published versions; each translated document records the version that made it.

A test case holds an input file, a context fixture and the expected output. Saving the draft runs
every case, and publishing is blocked while any case fails, unless an Admin overrides it with a
recorded reason. See [Mappings](mappings/index.md) and the [cookbook](mappings/index.md#cookbook).

## Translation rules

A [translation rule](#glossary), on **Config > Translations**, chooses the mapping for a parsed
document. A rule matches on **From editype**, **From message type** and **Alt** (an optional extra
key, empty by default), and may filter on the sending and receiving partner or group. Of the rules
that match, Spur picks one by score:

| The rule names | Points |
| --- | --- |
| **From partner**, and it is the sender | 8 |
| **To partner**, and it is the receiver | 4 |
| **From group**, and it holds the sender | 2 |
| **To group**, and it holds the receiver | 1 |

The highest score wins, then the highest **Priority**. A tie after that is refused when you save
the rule, change a group, reactivate a partner or import a config bundle, with
[`AMBIGUOUS_TRANSLATION`](reference/errors.md#AMBIGUOUS_TRANSLATION). A document no rule matches
fails with [`NO_TRANSLATION`](reference/errors.md#NO_TRANSLATION). The **Which rule fires**
section of the screen shows the rule that would fire for the values you enter.

A rule uses the latest published version of its mapping unless it pins one (**Pinned version**).

## Artifacts, runs and traces

Spur records everything it handles as an [artifact](#glossary): a received file, each document
parsed from it, each translated document and each file sent. An artifact has a stage (`RECEIVED`,
`PARSED`, `TRANSLATED`, `ENVELOPED`, `SENT`) and a status, and links to the artifacts it came from
(its lineage). Stored payloads never change; a retry makes new artifacts.

A [run](#glossary) is one execution of the engine for one trigger: a schedule, an event such as a
file arriving, a manual run, a retry, a reprocess or a resend. **Runs** lists them with their
counts.

The monitoring screens show artifacts: **Inbound** for received files, **Documents** for parsed
and translated documents, **Outbound** for files sent, and **Errors** for what needs attention.
**Trace** finds an artifact by business reference, control reference, filename or id, and shows
its lineage from the file received to the file sent.

To see one partner's traffic, type the partner's code or name in the **Partner** filter of
Documents, Inbound, Outbound or Errors, pick the partner from the matches and choose **Apply
filters**. When the text matches several partners, pick one from the list first. The filter goes in
the page address, so a link or the Back button keeps it. A pasted partner id works too; if no
partner has that id, the filter says **Unknown partner id**. If the partner search itself fails, the
filter says so: choose **Retry**, or paste the partner's id, which still works. Each partner's page
links to its documents and files, and the search (Ctrl K) offers **Documents for** each partner it
finds.

## Acknowledgements

Spur generates acknowledgements itself, from the parse results: X12 functional acknowledgements
and EDIFACT `CONTRL` messages, accepted, accepted with errors or rejected. Partner settings choose
which to send, when, and on which outbound leg. When a partner acknowledges the files you send,
the acknowledgements that come back are matched to those files and set their **Ack state**; a file
whose acknowledgement does not arrive in time becomes overdue. See
[Acknowledgements](acknowledgements.md) and [Envelopes](envelopes.md).

## Newer features

- **Access management**: on **Admin > Users**, an Admin invites people by email, removes members,
  scopes a membership to some partners and can require MFA for the tenant. On **Admin > Sign-in**,
  an Admin connects the tenant's own identity provider and claims its email domains. API keys for
  scripts and the command line are on **Admin > API keys**. See [access management](admin/access.md) and [sign-in](admin/sign-in.md).
- **Event webhooks**: an Admin subscribes a URL to document events (received, translated, sent,
  acknowledged, failed) on **Admin > Webhooks**. Each delivery is signed and carries metadata
  only, never payload content. See [event webhooks](integrate/webhooks.md).
- **Synchronous API**: `POST /sync/{tenant}/validate` checks a body against a grammar and
  `POST /sync/{tenant}/translate` translates it, answering at once. They take an API key or a
  user token; validate is open to every role, translate to Operators and above. There is no
  screen; an Admin creates the key on **Admin > API keys**. See
  [the synchronous API](integrate/sync-api.md).
- **MCP server**: AI assistants call Spur through the Model Context Protocol, as the user or API
  key that connects them, with that role's rights. Reading payloads through it is off until an
  Admin turns on **Allow MCP payload access for Operators and above** on **Admin > Users**. See
  [the MCP server](integrate/mcp.md).
- **Visual view**: the **Visual** tab of the **Mapping studio** shows the mapping as a canvas and
  writes changes back into the script. Developers and Admins edit there; other roles see it
  read-only. See [the visual canvas](mappings/visual.md).

## Glossary

These are the terms as the console and this guide use them.

| Term | Meaning |
| --- | --- |
| Tenant | Isolated workspace with its own partners, configuration and data. |
| Partner | A trading partner, or the tenant itself (self). Has identifiers per standard (qualifier plus id). |
| Partner group | Named set of partners, accepted anywhere a partner filter is accepted. |
| Editype | A format family: `edifact`, `x12`, `xml`, `json`, `csv`, `fixed`, `raw`. |
| Message type | A named structure within an editype, for example `acme_order_v1`. |
| Grammar | Versioned definition of one editype and message type: syntax, structure tree, record layouts. |
| Interchange | One transmitted file. May hold an envelope and many documents. |
| Document | One business message, such as one XML or JSON root, or one CSV file. |
| Tree | The in-memory node tree of a parsed document. Mappings read and write trees. |
| Path | A string that selects nodes in a tree, for example `ORDER/LIN[2]`. |
| Mapping | A TypeScript script that reads one input tree and writes zero or more output trees. |
| Translation rule | Chooses the mapping for a document by editype, message type, partners and an optional `alt` key. |
| Channel | A configured endpoint that receives or sends files, such as an SFTP account, a mailbox or an S3 prefix. |
| Route | A flow: inbound legs that collect files, processing options, and outbound legs that deliver results. |
| Artifact | Any tracked item in the pipeline: inbound file, document, translated document, outbound file. |
| Stage | Where an artifact is in the pipeline: received, parsed, translated, enveloped, sent. |
| Lineage | Parent-child edges between artifacts. |
| Run | One execution of the engine for one trigger: schedule, event, manual, retry, reprocess, resend. |
| Envelope profile | How outbound documents are wrapped and numbered for a partner. |
| Merge policy | Whether outbound documents to the same destination share one interchange, and when it is closed. |
| Code list | Lookup table for code conversion and code validation, for example units of measure. |
| Counter | Named atomic sequence, for invoice numbers and control numbers. |
| State store | Key-value storage that mappings may read and write across runs. |
| Config bundle | Exported, versioned snapshot of a tenant's configuration, grammars and mappings. Secrets excluded. |
| Archived | A configuration item hidden from lists, pickers and the config snapshot, kept for traces and restorable. Not the same as inactive. |
| Invitation | A pending membership sent by email, accepted by signing in with the invited, verified email. |
| Membership scope | The partners a scoped member may see and act on; an unscoped membership covers the whole tenant. |
| Webhook subscription | A tenant URL that receives signed, metadata-only document events. |
| MCP server | The Model Context Protocol server through which AI assistants call Spur as a tenant principal. |
| Visual view | The canvas view of a mapping in the mapping studio, parsed from and printed back into the script. |
