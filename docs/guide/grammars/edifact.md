# UN/EDIFACT directories

Spur reads and writes UN/EDIFACT, but it ships no UN/EDIFACT directory: no message definitions, no
segment or element names, no code lists. You download a directory release from UNECE yourself, and
Spur turns the message types you need into grammars and code lists. What Spur makes from your
download stays yours: in your tenant when you import in the console, or in a folder on your machine
when you use the command line.

This page walks through the whole task in three steps: get a directory pack, make the grammar
available to your tenant, then translate an inbound message with it. Every example follows one
**invented** message, `ZZTEST`, from the invented test directory in Spur's repository, in the same
file layout as a UNECE release. Its segments (`WGT` for a widget, `NTE` for a note), names and codes
are made up. In your own run, your release's files and message types take its place: where the page
says `ZZTEST_D96A`, you use the message type you chose, such as the order message of your release.

## Before you start

- For the console: a role of Developer or Admin in the tenant. Only they see **New grammar** and can
  save code lists.
- For the command line: a checkout of the Spur repository with `pnpm install --frozen-lockfile`
  done, as in [A first route in 15 minutes](../getting-started.md#before-you-start), and for the
  import into a tenant an Admin API key.
- Step 3 uses the local stack and the tenant `acme` of the tutorial: `pnpm dev`, the seeded own
  partner `SELF` and the seeded JSON grammar `acme_order_v1`. In the tables, `{demo}` is the demo
  folder `pnpm dev` prints.

## Step 1: get a directory pack

Download the release from its UNECE directory page in a browser, and keep the zip as it is. You do
not need to unpack it: Spur reads the archives inside it, nested ones too.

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
skipped cannot be chosen.

### Why Spur ships no directory

The UNECE directory licence does not allow Spur to modify the directory and distribute it, and a
generated grammar copies the directory's names, descriptions and code meanings. So each user
generates what they need from their own download. A generated pack is never committed to the
repository, and a grammar imported into a tenant is that tenant's alone.

### On the command line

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

The options of `import`:

- `--source`: the download folder or zip (required).
- `--out`: the pack folder. Without it the pack goes to `packages/grammar-packs/edifact/<release>/`
  in the checkout, which git ignores.
- `--release`: the release to read, such as `D01B`, when the files hold more than one.
- `--accept-sources`: accept files whose checksums differ from the existing pack's manifest.

Checksums: when the output folder already holds a pack, its `manifest.json` must match the files
unless you add `--accept-sources`. On a first import Spur compares the files with the release's
published checksums where it knows them, and only reports a difference or an unknown release.

To let the importer download a release Spur knows, use `fetch-import` with `--release`. UNECE's site
often refuses automated downloads; then download in a browser and use `import`.

```sh
pnpm --filter @spur/edifact-importer fetch-import -- --release D96A
pnpm --filter @spur/edifact-importer run import -- --help
```

#### Where Spur looks for a pack

The command line (`spur mapping test`) and the other local tools find a pack by its release. They
look in `packages/grammar-packs/edifact/<release>/` first, then in `$SPUR_EDIFACT_PACKS/<release>/`
when the variable `SPUR_EDIFACT_PACKS` names a folder of packs, one subfolder per release, each with
its `manifest.json`. Nothing is ever downloaded. With `--out ~/spur-packs/D96A` as above, set
`SPUR_EDIFACT_PACKS=~/spur-packs`.

### In the browser

On **Config > Grammars**, select **New grammar** and, under **Start from**, choose **Import a
UN/EDIFACT directory**. The files are read in your browser and never uploaded.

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
   is shown but cannot be chosen.
6. Select **Create draft**.

If the tenant already has its own EDIFACT grammar of that message type, the dialog names it, saves
nothing and offers **Open the existing grammar**. An archived grammar does not count, and neither
does a shared pack of the same name.

Otherwise the draft is saved, and the dialog names the code lists the message uses. Select **Also
save** to save them to the tenant too. For a code list the tenant already has, choose **Keep the
existing list**, **Replace it with the imported list** or **Skip**; the dialog shows how many
entries differ. Then select **Open the draft**.

## Step 2: make the grammar available to the tenant

### After a browser import

The import has already saved the grammar as a draft in the tenant, and the code lists if you saved
them. Check and publish the draft as below.

### From a generated pack

A generated pack is a set of files on your machine. To bring one grammar and the code lists it uses
into a tenant, write them into a config bundle and import it with `spur config`. The script below
does this; it is `docs/guide/grammars/pack-to-bundle.ts` in the repository and uses only Node.js
built-in modules. The grammar goes in as a draft, and the bundle never deletes anything.

```sh
node docs/guide/grammars/pack-to-bundle.ts ~/spur-packs/D96A ZZTEST_D96A zztest.zip
spur config diff zztest.zip
spur config push zztest.zip --expect-hash <hash>
```

The script prints:

```text
wrote zztest.zip: grammar edifact/ZZTEST_D96A/1 (draft), 5 code lists
```

`spur config diff` needs an Admin API key in `SPUR_API_KEY`. It prints the changes and their diff
hash: a create for the grammar, a create for each code list the tenant does not have yet, and an
update for one it has, which replaces that list's name, columns and entries with the pack's; `spur config push` applies them only
if the preview still has that hash. See [Configuration promotion](../promotion.md). Import a
message type the tenant does not have yet; to change a grammar the tenant has, open it in the
grammar editor.

```ts file=pack-to-bundle.ts
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';

// Usage: node pack-to-bundle.ts <pack folder> <message type> <bundle.zip>
// Writes a config bundle holding one grammar of a generated UN/EDIFACT directory pack, as a draft,
// and the code lists its fields name. The bundle is of scope `selected`: importing it creates or
// updates these items and never deletes anything. It uses Node.js built-in modules only.

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** The entity files of a bundle, in archive order. */
const FILES = {
  partners: 'partners.json',
  partnerGroups: 'partner-groups.json',
  envelopeProfiles: 'envelope-profiles.json',
  channels: 'channels.json',
  routes: 'routes.json',
  rules: 'rules.json',
  grammars: 'grammars.json',
  mappings: 'mappings.json',
  codeLists: 'code-lists.json',
};

/** JSON with keys sorted at every level: two-space indent for bundle files, compact for checksums. */
function sortedJson(value: Json, indent?: number): string {
  const sort = (v: Json): Json => {
    if (Array.isArray(v)) return v.map(sort);
    if (v !== null && typeof v === 'object') {
      const keys = Object.keys(v).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      return Object.fromEntries(keys.map((k) => [k, sort(v[k] as Json)]));
    }
    return v;
  };
  return JSON.stringify(sort(value), null, indent);
}

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

/** Every code list the fields under `value` name in `codes`. */
function codesOf(value: Json, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const v of value) codesOf(v, found);
  else if (value !== null && typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) {
      if (key === 'codes' && typeof v === 'string') found.add(v);
      else codesOf(v, found);
    }
  }
  return found;
}

/** A zip archive of stored (uncompressed) files. */
function zip(files: [string, Buffer][]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of files) {
    const nameBytes = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // file names are UTF-8
    local.writeUInt16LE(0x21, 12); // 1980-01-01
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt16LE(0x21, 14);
    entry.writeUInt32LE(crc32(data), 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    parts.push(local, nameBytes, data);
    central.push(entry, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

const [pack, messageType, out] = process.argv.slice(2);
if (pack === undefined || messageType === undefined || out === undefined) {
  console.error('Usage: node pack-to-bundle.ts <pack folder> <message type> <bundle.zip>');
  process.exit(2);
}
const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as Json;
const grammar = readJson(join(pack, `${messageType}.json`)) as { [key: string]: Json };
if (grammar.editype !== 'edifact' || grammar.messageType !== messageType) {
  console.error(`${messageType}.json is not the EDIFACT grammar ${messageType}`);
  process.exit(1);
}

const content: Record<keyof typeof FILES, Json[]> = {
  partners: [],
  partnerGroups: [],
  envelopeProfiles: [],
  channels: [],
  routes: [],
  rules: [],
  grammars: [
    {
      code: `edifact/${messageType}/${grammar.version}`,
      editype: 'edifact',
      messageType,
      version: grammar.version as number,
      status: 'draft',
      extends: null,
      body: grammar,
      checksum: sha256(sortedJson(grammar)),
    },
  ],
  mappings: [],
  // A list the pack does not hold, such as one of a shared pack, is left out.
  codeLists: [...codesOf(grammar.records ?? null)]
    .sort()
    .filter((code) => existsSync(join(pack, 'codes', `${code}.json`)))
    .map((code) => {
      const list = readJson(join(pack, 'codes', `${code}.json`)) as {
        name: string;
        columns: string[];
        entries: Record<string, Json>;
      };
      const entries = Object.entries(list.entries).map(([key, values]) => ({ key, values }));
      return { code, name: list.name, columns: list.columns, entries };
    }),
};

const files: [string, Buffer][] = [];
const counts: Record<string, number> = {};
const sums: Record<string, string> = {};
for (const [type, name] of Object.entries(FILES) as [keyof typeof FILES, string][]) {
  const data = Buffer.from(`${sortedJson(content[type], 2)}\n`, 'utf8');
  files.push([name, data]);
  counts[type] = content[type].length;
  sums[name] = sha256(data);
}
// A bundle id and export time fixed by the content, so the same pack gives the same bytes.
const digest = sha256(files.map(([name, data]) => `${name}:${sha256(data)}`).join('\n'));
const bundleId = [
  digest.slice(0, 8),
  digest.slice(8, 12),
  `5${digest.slice(13, 16)}`,
  `8${digest.slice(17, 20)}`,
  digest.slice(20, 32),
].join('-');
const manifest = {
  formatVersion: 1,
  bundleId,
  sourceTenant: 'edifact-pack',
  sourceEnv: 'local',
  exportedAt: '2000-01-01T00:00:00.000Z',
  scope: 'selected',
  counts,
  files: sums,
};
files.push(['manifest.json', Buffer.from(`${sortedJson(manifest, 2)}\n`, 'utf8')]);
writeFileSync(out, zip(files));
console.log(
  `wrote ${out}: grammar edifact/${messageType}/${grammar.version} (draft), ` +
    `${content.codeLists.length} code lists`,
);
```

### Check and publish the grammar

On **Config > Grammars**, open the draft `edifact ZZTEST_D96A`. Under **Parse sample**, choose a
message file in **Sample file**: the grammar editor parses it with the draft and lists any issue.
Then select **Publish** and confirm with **Publish version 1**. A published version never changes;
routes use it from then on.

## Step 3: use it

### Test the mapping on your machine

The mapping below turns each `ZZTEST` message into the JSON order `acme_order_v1`: one order per
message, one order line per widget. Its folder, `docs/guide/grammars/widget-mapping/`, has the
layout `spur mapping test` reads, with one test case. Run it against your pack:

```sh
SPUR_EDIFACT_PACKS=~/spur-packs node apps/cli/src/bin.ts mapping test docs/guide/grammars/widget-mapping
```

```text
pass widgetco

1 passed, 0 failed
```

Without a pack for the release in either folder, the command exits with 2 and says that grammar
`edifact/ZZTEST_D96A` needs the UN/EDIFACT D96A pack, and how to generate it.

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

The test case's input is one interchange from the partner `WIDGETCO` to your own partner:

```text file=widget-mapping/cases/widgetco/input.edi
UNB+UNOC:3+WIDGETCO:ZZ+4000000000001:14+261231:1200+WG1'UNH+W-100+ZZTEST:D:96A:UN'WGT+A:Blue sprocket+4+BLU'NTE+A+Handle with care'UNS+S'UNT+5+W-100'UNZ+1+WG1'
```

The context fixture plays the sending partner and fixes the clock, as the route does at run time:

```json file=widget-mapping/cases/widgetco/ctx.json
{
  "partners": { "from": { "code": "WIDGETCO", "name": "Widget Company (walkthrough)" } },
  "now": "2026-12-31T12:00:00Z"
}
```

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

### Add the mapping

On **Config > Mapping studio**, select **New mapping**, fill in the fields and select **Create
draft**. Replace the code with `mapping.ts` above, add the test case (`input.edi`, `expected.json` and `ctx.json` above)
with **Add test case**, select **Save draft**, then publish.

| Field | Value |
| --- | --- |
| Code | `WIDGETS-TO-ORDER` |
| Name | `Widget message to JSON order` |
| From editype | `EDIFACT` |
| From message type | `ZZTEST_D96A` |
| To editype | `JSON` |
| To message type | `acme_order_v1` |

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

### Drop the message and follow it

Copy the test case's `input.edi` into `{demo}/widgets/in`, then start the route with **Run route
now** on **Runs**, as in the [tutorial](../getting-started.md#step-run). The worker reads the
interchange, finds `WIDGETCO` and `SELF` by their identifiers, picks the grammar from the message
header (`ZZTEST:D:96A` is `ZZTEST_D96A`), runs the mapping and writes `W-100.json` into
`{demo}/widgets/out`:

```json
{"header":{"orderNumber":"W-100","orderDate":"2026-12-31","buyer":{"id":"WIDGETCO","name":"Widget Company (walkthrough)"}},"lines":[{"lineNumber":1,"item":"Blue sprocket","quantity":4}]}
```

It holds the same order as the test case's expected output, written on one line. Its order date
is the day the message was translated; the test case fixes it with `now`. **Documents** and **Outbound** show the
message and the file, and **Trace** follows the file from the interchange to the order.

## When something goes wrong

- [`PARTNER_UNKNOWN`](../reference/errors.md#PARTNER_UNKNOWN): no partner has the sender or
  receiver identifier of the interchange header. Check the partner's identifier, standard
  `edifact`, against `UNB`.
- [`CONFIG_INVALID`](../reference/errors.md#CONFIG_INVALID) with "No published grammar for the
  message type": the tenant has no published grammar for the type in `UNH`. Publish the draft
  (step 2).
- [`PARSE_STRUCTURE`](../reference/errors.md#PARSE_STRUCTURE) or
  [`FIELD_INVALID`](../reference/errors.md#FIELD_INVALID): the message does not fit the grammar.
  Parse it under **Parse sample** in the grammar editor to see where.

See the [error reference](../reference/errors.md) for every code.
