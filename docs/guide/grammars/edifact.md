# UN/EDIFACT directories

A partner sends you orders in UN/EDIFACT. Before Spur can read them it needs a grammar for the
message type: which segments the message holds, in which order, and what each field may contain.
Those definitions come from a directory release that UNECE publishes, such as D.96A or D.01B.
Spur does not ship any directory content: no message definitions, no segment or element names, no
code lists. You download the release yourself, and the console turns the message type you need
into a grammar and its code lists. The zip is read in your browser and never uploaded, and what
the import makes stays in your tenant.

This page follows one message from the download to a JSON order delivered into a folder. Every
example uses an **invented** message, `ZZTEST`, from the invented test directory in Spur's
repository, laid out like a UNECE release. Its segments (`WGT` for a widget, `NTE` for a note),
names and codes are made up. In your own run, your release and its message types take its place:
where the page says `ZZTEST_D96A`, you use the message type you chose, such as your release's order
message.

## Before you start

- A role of Developer or Admin in the tenant. Only they see **New grammar** and can save code
  lists.
- The local stack and the tenant `acme` of the [tutorial](../getting-started.md#before-you-start):
  `pnpm dev`, the seeded own partner `SELF` and the seeded JSON grammar `acme_order_v1`. In the
  tables, `{demo}` is the demo folder `pnpm dev` prints.

## Step 1: download a directory release

Download the release from its UNECE directory page in a browser, and keep the zip as it is. You do
not need to unpack it: Spur reads the archives inside it, nested ones too.

Some releases lack the syntax rules or the service code list as text; D.01B is one. For such a
release, also download `PART4_D.ZIP` and `UNSL.ZIP` from the D.96A release: see
[Service files a release lacks](#service-files-a-release-lacks).

## Step 2: import the directory in the console

On **Config > Grammars**, select **New grammar** and, under **Start from**, choose **Import a
UN/EDIFACT directory**.

1. In **UN/EDIFACT directory files**, pick the zip you downloaded. You may pick several files at
   once, such as a D.01B zip with the D.96A `PART4_D.ZIP` and `UNSL.ZIP`.
2. If a part is missing, **Files needed** names it and the archive that usually holds it. Pick the
   file in **Add files**; Spur reads everything again.
3. If a part has several candidates, the dialog asks you to choose, for example **Choose the
   release**. Pick one and select **Use this choice**.
4. When the directory is read, the dialog shows the release, the number of messages and skipped
   ones, and notes on the checksums and on service files taken from another release. An
   **Ignored** list names what was left out, such as `PKUNZIP.EXE: a program, not opened`.
5. Find the message in **Search messages** and choose it under **Message type**. A skipped message
   is shown with the segments it misses and cannot be chosen.
6. Select **Create draft**. The dialog reports `Draft saved: edifact ZZTEST_D96A v1.`

If the tenant already has its own EDIFACT grammar of that message type, the dialog names it, saves
nothing and offers **Open the existing grammar**. An archived grammar does not count, and neither
does a shared pack of the same name.

The grammar checks its coded fields against code lists, so the dialog then names the code lists
the message uses. Select **Also save** to save them to the tenant too. If the tenant already has
one of them, the dialog shows how many entries differ and asks what to do with it: **Keep the
existing list**, **Replace it with the imported list** or **Skip**. Then select **Save code
lists**. You can also create the lists later on **Config > Code lists**.

Select **Open the draft** to go on in the grammar editor.

What the dialog reads from the zip, and why it may ask for more files, is explained under
[What Spur reads from a download](#what-spur-reads-from-a-download).

## Step 3: check and publish the grammar

Before routes use the grammar, check it against a real message. Here the message is one
interchange from the partner `WIDGETCO` to your own partner; save it as `input.edi`:

```text file=widget-mapping/cases/widgetco/input.edi
UNB+UNOC:3+WIDGETCO:ZZ+4000000000001:14+261231:1200+WG1'UNH+W-100+ZZTEST:D:96A:UN'WGT+A:Blue sprocket+4+BLU'NTE+A+Handle with care'UNS+S'UNT+5+W-100'UNZ+1+WG1'
```

In the grammar editor of `edifact ZZTEST_D96A`, under **Parse sample**, choose the file in
**Sample file** and select **Upload and parse**. The editor parses it with the draft and its code
lists, and reports `Parsed: 1 document, 0 issues.` An issue names the segment and field that do
not fit.

Then select **Publish** and confirm with **Publish version 1**. A published version never changes;
routes use it from then on, and a later change needs a new draft.

## Step 4: add the partner and its channels

Spur needs to know who sends the message and where files come in and go out.

### Add the partner

On **Config > Partners**, select **New partner**. Fill in the fields, select **Add identifiers**,
fill in **Identifiers 1**, then select **Save**. Spur finds the partner by the identifier the
interchange header carries; the receiver, `4000000000001` with qualifier `14`, is the seeded
EDIFACT identifier of `SELF`.

| Field | Value |
| --- | --- |
| Code | `WIDGETCO` |
| Name | `Widget Company (walkthrough)` |
| Standard | `edifact` |
| Qualifier | `ZZ` |
| Value | `WIDGETCO` |

### Add the channels

On **Config > Channels**, create the inbound folder channel, then the outbound one.

| Field | Value |
| --- | --- |
| Direction | `IN` |
| Type | `localdir` |
| Code | `widgets-in` |
| Name | `Widget messages in` |
| Folder | `{demo}/widgets/in` |
| Post action | `delete` |
| Min age seconds | `0` |

| Field | Value |
| --- | --- |
| Direction | `OUT` |
| Type | `localdir` |
| Code | `widgets-out` |
| Name | `Widget orders out` |
| Folder | `{demo}/widgets/out` |
| Filename template | `{businessRef}.json` |

## Step 5: map the message to JSON

The mapping turns each `ZZTEST` message into the JSON order `acme_order_v1`: one order per message,
one order line per widget.

### Add the mapping

On **Config > Mapping studio**, select **New mapping**, fill in the fields and select **Create
draft**.

| Field | Value |
| --- | --- |
| Code | `WIDGETS-TO-ORDER` |
| Name | `Widget message to JSON order` |
| From editype | `EDIFACT` |
| From message type | `ZZTEST_D96A` |
| To editype | `JSON` |
| To message type | `acme_order_v1` |

Replace the code in the editor with the mapping below and select **Save draft**. It takes the
order number from the message reference in `UNH`, the buyer from the partner that sent the
interchange, and one line from each `WGT` segment.

```ts file=widget-mapping/mapping.ts
import { defineMapping } from '@spur/mapping-sdk';

// The invented ZZTEST message of the repository's test directory to the JSON order: one order per
// message, one order line per widget.
export default defineMapping({
  from: { editype: 'edifact', messageType: 'ZZTEST_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const reference = inn.require('UNH', '0062');
    ctx.setBusinessRef(reference);
    const out = ctx.newDoc();
    out.set('header', {
      orderNumber: reference,
      orderDate: ctx.now().slice(0, 10),
      buyer: { id: ctx.partners.from.code, name: ctx.partners.from.name },
    });
    let lineNumber = 0;
    for (const group of inn.all('SG1')) {
      const widget = group.one('WGT');
      if (!widget) continue;
      lineNumber += 1;
      out.add('lines').add('line', {
        lineNumber,
        item: widget.get('Z901.9002') ?? widget.get('Z901.9001'),
        quantity: widget.get('9003'),
      });
    }
    return out;
  },
});
```

### Add the test case

A test case runs a message through the mapping and compares the result with the output you expect.
A mapping is published only when its test cases pass, unless an admin records an override. Select
**Add test case**, fill in the fields and select **Save test case**.

| Field | Value |
| --- | --- |
| Name | `widgetco` |
| Input file | `input.edi` |
| Expected output file | `expected.json` |
| Context fixture (JSON) | `ctx.json` |

`input.edi` is the message of step 3. The context fixture plays the sending partner and fixes the
clock, as the route does at run time:

```json file=widget-mapping/cases/widgetco/ctx.json
{
  "partners": { "from": { "code": "WIDGETCO", "name": "Widget Company (walkthrough)" } },
  "now": "2026-12-31T12:00:00Z"
}
```

The expected output:

```json file=widget-mapping/cases/widgetco/expected.json
{
  "header": {
    "orderNumber": "W-100",
    "orderDate": "2026-12-31",
    "buyer": { "id": "WIDGETCO", "name": "Widget Company (walkthrough)" }
  },
  "lines": [{ "lineNumber": 1, "item": "Blue sprocket", "quantity": 4 }]
}
```

### Test and publish

Select **Run tests**. The studio reports `Tests ran: 1 passed, 0 failed.`; select the case to see
its output, or the difference from the expected output when it fails. Then select **Publish**: the dialog runs the test cases again and
shows the diff from the published version. Fill in **Release notes** and select **Publish version
1**.

## Step 6: route the message

The translation rule says which mapping applies to this partner's message type; the route joins
the inbound channel to the outbound one.

### Add the translation rule

On **Config > Translations**, select **New rule**.

| Field | Value |
| --- | --- |
| From editype | `EDIFACT` |
| From message type | `ZZTEST_D96A` |
| From partner | `WIDGETCO` |
| Mapping | `WIDGETS-TO-ORDER` |

### Create the route

On **Config > Routes**, select **New route**, add one inbound and one outbound leg, then select
**Save**. The inbound leg needs no message type and no fixed partners: Spur reads both from the
interchange.

| Field | Value |
| --- | --- |
| Code | `WIDGETS` |
| Name | `Widget messages to JSON orders` |
| Inbound channel | `widgets-in` |
| Inbound editype | `EDIFACT` |
| Outbound channel | `widgets-out` |

## Step 7: drop a message and follow it

Copy `input.edi` from step 3 into `{demo}/widgets/in`. The worker sets up folder watches when it
starts, so start the route by hand: on **Runs**, choose the route and select **Run route now**, as
in the [tutorial](../getting-started.md#step-run). The worker reads the interchange, finds
`WIDGETCO` and `SELF` by their identifiers, picks the grammar from the message header
(`ZZTEST:D:96A` is `ZZTEST_D96A`), runs the mapping and writes `W-100.json` into
`{demo}/widgets/out`:

```json
{"header":{"orderNumber":"W-100","orderDate":"2026-12-31","buyer":{"id":"WIDGETCO","name":"Widget Company (walkthrough)"}},"lines":[{"lineNumber":1,"item":"Blue sprocket","quantity":4}]}
```

It holds the same order as the test case's expected output, written on one line. Its order date
is the day the message was translated; the test case fixes it with `now`.

**Inbound** lists the received file, **Documents** the parsed message and the translated order,
and **Outbound** the file sent. On **Trace**, search for `W-100` to follow the file from the
interchange to the order, as in the [tutorial](../getting-started.md#step-follow).

## When something goes wrong

- [`PARTNER_UNKNOWN`](../reference/errors.md#PARTNER_UNKNOWN): no partner has the sender or
  receiver identifier of the interchange header. Check the partner's identifier, standard
  `edifact`, against `UNB`.
- [`CONFIG_INVALID`](../reference/errors.md#CONFIG_INVALID) with "No published grammar for the
  message type": the tenant has no published grammar for the type in `UNH`. Publish the draft
  ([step 3](#step-3-check-and-publish-the-grammar)).
- [`PARSE_STRUCTURE`](../reference/errors.md#PARSE_STRUCTURE) or
  [`FIELD_INVALID`](../reference/errors.md#FIELD_INVALID): the message does not fit the grammar.
  Parse it under **Parse sample** in the grammar editor to see where.

See the [error reference](../reference/errors.md) for every code.

## What Spur reads from a download

### What Spur looks for

Spur decides which file is which from its name, whatever the release. It reads every member of the
download and fills these parts:

| Part | Member names | Usually in |
| --- | --- | --- |
| segment directory, composite directory, element directory | `TRSD`, `TRCD`, `TRED` (older releases) or `EDSD`, `EDCD`, `EDED` (newer), each ending in `.<release>`, such as `EDSD.01B` | `TRSD.ZIP` or `EDSD.ZIP`, and so on |
| message directory (optional) | `TRMD.<release>` or `EDMD.<release>` | `TRMD.ZIP` or `EDMD.ZIP` |
| message files | `<TYPE>_<version>.<release>`, such as `ZZTEST_D.96A` | the message directory's zip |
| code lists | `UNCL.<release>` or `UNCL-<n>.<release>` | `UNCL.ZIP` |
| syntax rules (for `UNH`, `UNT` and `UNS`) | `D422_<version>.<release>` | `PART4_D.ZIP` or `PART4.ZIP` |
| service code list | `UNSL.<release>` | `UNSL.ZIP` |

The release comes from the message files' names: `_D.96A` is release `D96A`, and its message types
are named like `ZZTEST_D96A`. The directories and code lists must carry the same ending.

Spur never reads the interactive directory (`IDSD`, `IDCD`, `IDED`, `IDMD`), and never opens or
runs a program: a download's `PKUNZIP.EXE` is left unread, and the console lists it as ignored. In
the console, any other `.EXE` that is not a zip archive stops the read.

### When a file is missing or ambiguous

Nothing is guessed. When a part has no file, Spur stops and names the part, the names it accepts
and the archive that usually holds it. When a part has two candidates, or the files hold two
releases (a whole D.96A download next to a D.01B one, say), Spur stops and lists the candidates and
where each came from. On the command line you add the missing file or choose with `--release`; in
the console the dialog asks for the file or the choice.

### Service files a release lacks

Some releases do not ship the syntax rules or the service code list as text. D.01B is one: its
syntax rules are only a PDF, and it has no service code list. Add the files of a release that has
them. For D.01B, take `PART4_D.ZIP` and `UNSL.ZIP` from the D.96A download and put them next to the
D.01B zip, or pick them together with it in the console. Spur uses exactly one such candidate from
another release, records which files supplied the service segments, and treats two candidates as
ambiguous, as above.

### Skipped messages

A message that uses a segment no file of the download defines is left out and listed as
`skipped`, with the segments it misses. The rest of the directory is imported. A message listed as
skipped cannot be chosen: the dialog shows it greyed out, with the missing segments. Adding the
file that defines them, as for the service files above, brings the message back.

### Why Spur ships no directory

The UNECE directory licence does not allow Spur to modify the directory and distribute it, and a
generated grammar copies the directory's names, descriptions and code meanings. So each user
generates what they need from their own download. A generated pack is never committed to the
repository, and a grammar imported into a tenant is that tenant's alone.

## Doing it by hand from the command line

The console covers the whole task. If you would rather work from a checkout of the Spur
repository, you can generate a directory pack on your machine, bring its grammar into a tenant as
a config bundle, and test mappings locally. You need `pnpm install --frozen-lockfile` done, as in
the [tutorial](../getting-started.md#before-you-start), and an Admin API key for the tenant import.
A generated pack stays in a folder on your machine.

### Generate a pack

Generate the pack from the download folder, or from the release zip itself:

```sh
pnpm --filter @spur/edifact-importer run import -- --source ~/unece/d96a --out ~/spur-packs/D96A
```

For the invented test directory, the first line printed reads:

```text
wrote 8 files to /home/you/spur-packs/D96A: D96A, 2 grammars, 5 code lists, 0 cut descriptions, 0 skipped messages
```

The pack holds one grammar file per message type, such as `ZZTEST_D96A.json`, a `codes` folder with
the code lists, and `manifest.json`. A second line names the files the service segments came from.
The options:

- `--source`: the download folder or zip (required).
- `--out`: the pack folder. Without it the pack goes to `packages/grammar-packs/edifact/<release>/`
  in the checkout, which git ignores.
- `--release`: the release to read, such as `D01B`, when the files hold more than one.
- `--accept-sources`: accept files whose checksums differ from the existing pack's manifest. On a
  first import Spur compares the files with the release's published checksums where it knows
  them, and only reports a difference or an unknown release.

`fetch-import` downloads a release Spur knows and imports it. UNECE's site often refuses automated
downloads; then download in a browser and use `import`.

```sh
pnpm --filter @spur/edifact-importer fetch-import -- --release D96A
pnpm --filter @spur/edifact-importer run import -- --help
```

### Where Spur looks for a pack

`spur mapping test` and the other local tools find a pack by its release. They look in
`packages/grammar-packs/edifact/<release>/` first, then in `$SPUR_EDIFACT_PACKS/<release>/` when
the variable `SPUR_EDIFACT_PACKS` names a folder of packs, one subfolder per release, each with its
`manifest.json`. Nothing is ever downloaded. With `--out ~/spur-packs/D96A` as above, set
`SPUR_EDIFACT_PACKS=~/spur-packs`.

### Bring the grammar into a tenant

The script `docs/guide/grammars/pack-to-bundle.ts` in the repository writes one grammar of a pack,
as a draft, and the code lists it uses into a config bundle. It uses only Node.js built-in modules,
and the bundle never deletes anything.

```sh
node docs/guide/grammars/pack-to-bundle.ts ~/spur-packs/D96A ZZTEST_D96A zztest.zip
spur config diff zztest.zip
spur config push zztest.zip --expect-hash <hash>
```

The script prints:

```text
wrote zztest.zip: grammar edifact/ZZTEST_D96A/1 (draft), 5 code lists
```

`spur config diff` needs the Admin API key in `SPUR_API_KEY`. It lists a create for the grammar,
a create for each code list the tenant does not have, and an update for one it has, which replaces
that list with the pack's; `spur config push` applies them only if the preview still has that
hash. The bundle can also be imported on **Admin > Config bundles**; see
[Configuration promotion](../promotion.md). Import a message type the tenant does not have yet,
then check and publish the draft as in [step 3](#step-3-check-and-publish-the-grammar).

### Test the mapping on your machine

The folder `docs/guide/grammars/widget-mapping/` holds the mapping and test case of step 5 in the
layout `spur mapping test` reads. Run it against your pack:

```sh
SPUR_EDIFACT_PACKS=~/spur-packs node apps/cli/src/bin.ts mapping test docs/guide/grammars/widget-mapping
```

```text
pass widgetco

1 passed, 0 failed
```

Without a pack for the release in either folder, the command exits with 2 and says that grammar
`edifact/ZZTEST_D96A` needs the UN/EDIFACT D96A pack, and how to generate it.
