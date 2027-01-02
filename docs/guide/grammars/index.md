# Getting grammars

A grammar describes one message type of one editype: its syntax, its structure and its records
(see [Grammars](../concepts.md#grammars)). Spur parses and validates with it, and writes with it.
This page says where grammars come from and how a grammar moves from a draft to the version your
routes use. Two pages cover the standards whose definitions Spur does not ship:

- [X12 definitions](x12.md): you describe each transaction set you are licensed to use in a JSON
  template, and Spur imports it.
- [UN/EDIFACT directories](edifact.md): you download a directory release from UNECE, and Spur
  makes grammars and code lists from it, in the console or on the command line. That page walks
  from the download to a translated message.

## Samples

Spur comes with one invented sample grammar for each editype that has a grammar, in
`packages/grammar-packs/samples` in the repository. They are for learning and testing, not for
production traffic:

- `acme_order_v1`, the same small order as `csv`, `fixed`, `json`, `xml` and `xlsx`. The
  [tutorial](../getting-started.md) and the [mapping cookbook](../mappings/index.md) use them.
- `ZZ_DEMO_ORDER`, an invented X12 transaction set inside the real X12 envelope.
- `ZZDEMO_1` for TRADACOMS and `ZZDEMO01` for SAP IDoc, both invented.
- `acme_letter_v1`, a text template that writes a letter.
- An invented EDIFACT order in Spur's own wording, which the tests use.

Every sample's manifest entry says it is original work. Copy a sample with **New grammar > Copy
of an existing grammar** to start your own, or read it to see how a grammar is written.

## Tenant grammars and shared packs

A grammar is either the tenant's own or part of a **shared pack** that every tenant can read. The
grammar list marks each shared pack as such. A tenant cannot change a shared pack, but it can copy one, or
extend it with an overlay (below). When the tenant has a grammar with the same message type as a
shared pack, Spur uses the tenant's, at every version, and looks up the shared one only for a
message type the tenant does not have.

Grammars you import, from an X12 template or a UN/EDIFACT directory, are always the tenant's own:
they are your data and stay in your tenant. Configuration promotion carries them to another
environment in a [config bundle](../promotion.md).

## Drafts, versions and publishing

On **Config > Grammars**, **New grammar** saves a **draft** and opens it in the grammar editor. It
starts from a blank grammar, a copy of an existing one, an X12 template or one message of a
UN/EDIFACT directory. The server numbers the version: a new message type starts at 1, and a new
draft of an existing one gets the next free number. A message type has at most one draft at a time.

In the editor you change the grammar's YAML and save the draft. Under **Parse sample**, pick a
sample file: the editor parses it with the saved draft and lists each issue with its place in the
tree, so you can check the grammar before anyone depends on it. **Publish** makes the draft a
published version. A published version never changes: to change a grammar, save a new draft and
publish it as the next version. Routes use the newest published version of a message type.

Only a Developer or an Admin can create, edit and publish grammars; every role can read them.

## Overlays for a partner

A partner often sends a variant of a standard message: a segment it never sends, a field it
requires, a note on how it fills a code. An **overlay** is a grammar whose `extends` names a base
grammar. It holds only what differs:

- `syntax` settings are merged key by key;
- a record in the overlay replaces the base record with the same id;
- a `structure` in the overlay replaces the base structure whole.

An overlay may also add or replace documentation alone, without touching structure, so a partner's
implementation notes live in the partner's overlay while the base stays as imported. The grammar
editor shows which layer each note came from. A copy of an overlay keeps its base. A base must be
published before an overlay of it can be.

## Documentation in a grammar

Any grammar, group, record, composite or field may carry help text for whoever writes a mapping:

| Property | What it holds |
| --- | --- |
| `title` | A short name. |
| `description` | Markdown, up to 4,000 characters, shown sanitised. |
| `usage` | `required`, `recommended`, `optional` or `not-used`: implementation-guide advice, separate from `req` and `min`, which the parser enforces. |
| `example` | An example value. |
| `notes` | Implementation notes. |
| `seeAlso` | Links. |
| `deprecated` | `{ reason }` for something no longer to be used. |

The mapping studio shows this text when you hover a node or a field, and in completion lists.
Documentation never changes parsing or output. The UN/EDIFACT import copies the directory's own
names and descriptions into the grammar you make from your download; an X12 template carries
whatever documentation you write into it.

## Code lists

A **code list** is a table with a key and named value columns, kept per tenant on **Config > Code
lists**. You can edit it there, or import and export it as CSV, and every change is in the audit
log. A grammar field names a code list in `codes`, and the parser checks each value against the
list's keys. The grammar's `strictness.codes` decides whether an unknown code is an error or a
warning; the imported grammars use `warn`. A mapping reads a list with `ctx.codes.lookup`, as in
the [code lists recipe](../mappings/recipes/code-lists/index.md).

The grammar imports bring their code lists with them: an X12 template's `codeLists`, and for a
UN/EDIFACT message the lists its fields name, made from your directory's code lists. The console
offers to save them after the draft; see [X12 definitions](x12.md#save-the-templates-code-lists)
and [UN/EDIFACT directories](edifact.md#step-2-import-the-directory-in-the-console). On the
command line, the code lists are files beside the grammar, in its `codes/` folder.
