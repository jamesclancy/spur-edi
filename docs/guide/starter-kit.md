# Starter kit

The starter kit is one config bundle with a small, working configuration: three invented partners,
a partner group, an X12 envelope profile, `localdir` channels, six routes, the grammars and
mappings they use, translation rules and a code list. Import it into a new tenant, drop the sample
files into the inbound folders, and read the results in the outbound folders. Then change it into
your own configuration, or delete what you do not need.

Everything in the kit is invented: the partners, their identifiers, the order numbers and items.
It holds no EDIFACT grammar or code list and no ASC X12 transaction set. Every code the kit chooses
starts with `KIT-`, so it does not collide with what the tenant already has. Codes that Spur
derives from other fields, such as `KIT-SOUTH/x12` for an envelope profile or `json/kit_order_v1/1`
for a grammar, name kit partners or the kit's own message type, so they do not collide either.

## What is inside

Read the items in this order: each one uses the ones before it.

| Item | In the kit | What it teaches |
| --- | --- | --- |
| Partners | `KIT-HOME` (you, marked as self), `KIT-NORTH` and `KIT-SOUTH` (buyers) | A partner is found by its identifier: each has an X12 `ZZ` identifier that the demo X12 files carry in ISA06 and ISA08. If your tenant already has a self partner, `KIT-HOME` is a second one; delete it, or move its identifier to your own, once you have tried the kit. |
| Partner group | `KIT-BUYERS`: `KIT-NORTH` and `KIT-SOUTH` | A rule can name a group instead of each partner. |
| Envelope profile | `KIT-SOUTH/x12` | The X12 envelope Spur writes for `KIT-SOUTH`: sender and receiver ids, separators, and `functionalIds`, which gives the invented set `ZZ1` its GS01 `ZZ`. It is a complete profile for one partner, so it never changes a default X12 profile your tenant has. Settings a partner profile leaves out are inherited from the default; see [Envelopes](envelopes.md). |
| Channels | Twelve [local folders](channels/localdir.md), one inbound and one outbound folder per route | A route reads from one channel and writes to another. The outbound channels name files by order number, for example `{businessRef}.json`. |
| Grammars | `csv`, `fixed`, `json` and `xml` grammars of the message type `kit_order_v1`, and the X12 `ZZ_DEMO_ORDER` | One message in four formats; the X12 grammar is the real envelope around an invented transaction set (see [X12 definitions](grammars/x12.md)). |
| Mappings | `KIT-CSV-TO-JSON`, `KIT-JSON-TO-XML`, `KIT-FIXED-TO-CSV`, `KIT-JSON-TO-X12`, `KIT-X12-TO-JSON`, `KIT-X12-SOUTH-TO-JSON` | Reading and writing each format, one output document per order, dates, decimals, a code list lookup and sending to another partner. Each mapping but `KIT-JSON-TO-X12` has a test case you can run on the test bench; the test bench compares a whole X12 interchange, while a mapping writes only the transaction set. See [Mappings](mappings/index.md). |
| Code list | `KIT-ITEMS` | Turns `KIT-SOUTH`'s own item numbers into yours. See the [code lists recipe](mappings/recipes/code-lists/index.md). |
| Translation rules | Six: one each for `kit_order_v1` in CSV, fixed-width and JSON, a second one for `kit_order_v1` JSON sent to `KIT-SOUTH`, and two for `ZZ_DEMO_ORDER`. The XML passthrough route needs none | Which mapping runs for which partner, below. |
| Routes | Six, below | A route ties inbound folder, parsing, translation and outbound folder together. |

The routes:

| Route | Inbound folder | Sample file | Result |
| --- | --- | --- | --- |
| `KIT-CSV-JSON` | `csv-to-json/in` | `kit-orders.csv`, two orders from `KIT-NORTH` | `KN-1001.json` and `KN-1002.json`: one JSON document per order |
| `KIT-JSON-XML` | `json-to-xml/in` | `kit-order.json` | `KN-2001.xml` |
| `KIT-JSON-X12` | `json-to-x12/in` | `kit-order-south.json`, an order from `KIT-HOME` for `KIT-SOUTH` | `KS-6001.x12`: the demo X12 transaction set in an interchange to `KIT-SOUTH` |
| `KIT-FIXED-CSV` | `fixed-to-csv/in` | `kit-order.txt`, fixed-width, from `KIT-SOUTH` | `KS-3001.csv` |
| `KIT-XML-PASS` | `xml-passthrough/in` | `kit-order.xml` | `kit-order.xml`: a passthrough route checks the file against its grammar and forwards the document under the file's own name, with no mapping. Spur writes the document out again with the grammar, so the bytes can differ from the received file: here an XML declaration is added and the final line break dropped |
| `KIT-X12-JSON` | `x12-to-json/in` | `kit-north.x12` and `kit-south.x12` | `KN-5001.json` and `KS-5002.json` |

The CSV, JSON and fixed-width files carry no partner, so their routes name the partners on the
inbound leg. The X12 route finds them in the envelope.

### Rule specificity

Two rules match an X12 `ZZ_DEMO_ORDER` from `KIT-SOUTH`: the group rule for `KIT-BUYERS`, which
picks `KIT-X12-TO-JSON`, and the partner rule for `KIT-SOUTH`, which picks `KIT-X12-SOUTH-TO-JSON`.
A rule naming the sending partner scores 8 and one naming the sending group scores 2, so the
partner rule wins: `KS-5002.json` has `KIT-SOUTH`'s item `S-100` turned into `KIT-0100` through
the code list, while `KN-5001.json` from `KIT-NORTH` uses the group rule. Two rules that would tie
are refused when you save them or import them, with `AMBIGUOUS_TRANSLATION`.

The same goes for the receiver: a JSON order addressed to `KIT-SOUTH` matches both the catch-all
rule for `kit_order_v1`, which picks `KIT-JSON-TO-XML`, and the rule for receiver `KIT-SOUTH`,
which scores 4 and picks `KIT-JSON-TO-X12`.

### Sending X12

A mapping's output goes back to the partner that sent the input, unless the mapping names another
one. `KIT-JSON-TO-X12` sends its output to the order's receiver, `KIT-SOUTH`. It writes the
transaction set from ST to SE; Spur adds the ISA and GS segments from the `KIT-SOUTH/x12` envelope
profile, numbers the interchange, group and transaction set, and counts the segments. The functional
group code in GS01 normally follows from the transaction set; for an invented set like `ZZ1`, the
profile's `functionalIds` names it.

## Build the bundle

The bundle is built from a checkout of the repository:

```sh
pnpm install
pnpm --filter @spur/starter-kit build
```

This writes `packages/starter-kit/dist/spur-starter-kit.zip`. The build is deterministic: the same
kit gives the same bytes, with a fixed bundle id and export time. The sample files are in
`packages/starter-kit/samples/`, and what each route should deliver is in
`packages/starter-kit/expected/`.

## Import it

The kit is a bundle of scope `selected`: importing it creates and updates the kit's items and never
deletes anything in the tenant. Import it as an Admin, in one of two ways:

- **Config bundles screen.** Upload `spur-starter-kit.zip`. The preview lists every item the
  import creates; into a tenant without the kit, every line is a create. Apply it.
- **`spur config diff` and `spur config push`.** With an admin API key in `SPUR_API_KEY`,
  `spur config diff spur-starter-kit.zip` prints the changes and their diff hash, and
  `spur config push spur-starter-kit.zip --expect-hash <hash>` applies them only if the preview
  still has that hash (`--yes` applies whatever it previews). See
  [Configuration promotion](promotion.md).

Importing the kit again into a tenant that already has it changes nothing: its preview is empty.

## Try it

The channels watch folders under `/tmp/spur-starter-kit/`, for example
`/tmp/spur-starter-kit/csv-to-json/in`, on the machine that runs the local worker (`pnpm dev` or
`pnpm dev:lite`). Copy a sample file into its route's inbound folder. The worker picks it up,
deletes it from the folder once it is stored, and writes the result into the route's `out` folder.
Compare it with the file of the same name under `packages/starter-kit/expected/`. The runs, files
and documents also appear in the console, and each mapping's test case runs on the test bench of
the mapping studio.

## After the import

The kit runs only on the local stack. To use it for real:

1. **Folders.** Change each channel's `folder` to a folder of your machine, or replace the channel.
2. **Real channels.** `localdir` is never deployed. Replace the inbound and outbound channels of a
   route with the channels your partners use, such as SFTP, AS2 or S3, with their real hosts.
3. **Secrets.** The kit holds no secret. An Admin sets the passwords and keys of the new channels
   in the console; they go to the secret store, never into a bundle.
4. **Partners.** Rename the partners and replace their identifiers with the ones your partners send.
5. **Envelope values.** Set the X12 sender and receiver ids and application codes you agreed with
   each partner.
6. **Grammars and mappings.** Import your own message definitions and write mappings for them. For
   EDIFACT, see [EDIFACT definitions](grammars/edifact.md).

Delete or deactivate the kit items you no longer use. A later import of the kit would create them
again.
