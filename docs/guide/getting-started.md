# A first route in 15 minutes

This tutorial builds a route on the local stack from nothing. You make a partner, two folder
channels, a CSV grammar, a mapping with one test case, a translation rule and a route. Then you
drop a CSV order into a folder and follow it until the JSON order is written to another folder.
Read [Concepts](concepts.md) first if the words are new.

Every step names the screen, the fields and the exact values. The values are invented. A stack
journey (`@getting-started`, in `apps/web/e2e/journeys/`) reads the tables on this page and does
the same steps in the console, so the page and the console stay in step. It also times itself:
from signing in to the delivered file must take less than 15 minutes.

## Before you start

- Node.js 24 and Corepack, as in the repository README.
- Podman or Docker with Compose, and about 12 GB of free memory for the stack and the console.
- A checkout of the repository with `pnpm install --frozen-lockfile` done.

## Start the stack

```sh
pnpm dev
```

`pnpm dev` starts the Compose stack, migrates and seeds the database, then runs the API, the
worker and the console until you press Ctrl+C. The seed creates the tenant `acme`, its own partner
`SELF`, the published JSON grammar `acme_order_v1` and a demo route. When the processes are up,
`pnpm dev` prints the demo folder in its "Drop … into …" line: the absolute path of `.data/demo`
in your checkout. In the tables below, `{demo}` stands for that path; type the full path in its
place.

In a second terminal, create the two folders the tutorial's channels use:

```sh
mkdir -p .data/demo/tutorial/in .data/demo/tutorial/out
```

The console is at http://localhost:3000. The clock starts when you open it.

## Step 1: sign in {#step-sign-in}

Open `/t/acme/` in the console. Spur asks for your email, then sends you to the local test
identity provider (mock-oauth2-server). There, type the user name and paste the claims below, then
submit. The claims give the seeded subject of the local admin, who has the Admin role in `acme`.

| Field | Value |
| --- | --- |
| Work email | `admin@spur.local` |
| Username | `admin@spur.local` |
| Claims | `claims.json` |

```json file=claims.json
{"sub":"00000000-0000-4000-8000-00000000a001","email":"admin@spur.local","email_verified":true,"name":"Local Admin","aud":["spur-web","spur-api"]}
```

Any role from Developer up can do steps 2 to 9; an Operator can do the run in step 10
([roles](concepts.md#tenants-and-roles)).

## Step 2: create the partner {#step-partner}

On **Config > Partners** (`/t/acme/config/partners`), select **New partner**, fill in the fields,
then select **Save**. The orders come from this partner; they go to your own partner, `SELF`.

| Field | Value |
| --- | --- |
| Code | `LANTERN` |
| Name | `Lantern Hardware (tutorial)` |

The route in step 9 names both partners, so the partner needs no identifiers here. A partner
whose files carry interchange headers gets them on its detail page
([partners and identifiers](concepts.md#partners-and-identifiers)).

## Step 3: create the inbound folder channel {#step-channel-in}

On **Config > Channels** (`/t/acme/config/channels`), select **New channel**, fill in the fields
in this order, then select **Save**. A `localdir` channel watches a folder on your machine; it is
for development only. The fields are described in the
[localdir reference](reference/channels/localdir.md#localdir-in).

| Field | Value |
| --- | --- |
| Direction | `IN` |
| Type | `localdir` |
| Code | `tutorial-in` |
| Name | `Tutorial inbox` |
| Folder | `{demo}/tutorial/in` |
| Post action | `delete` |
| Min age seconds | `0` |

[Post action](reference/channels/localdir.md#localdir-in-postAction) `delete` removes a file
once Spur has stored it. [Min age seconds](reference/channels/localdir.md#localdir-in-minAgeSeconds)
`0` picks a file up at once; keep the default of 60 when files may still be being written.

## Step 4: create the outbound folder channel {#step-channel-out}

Still on **Config > Channels** (`/t/acme/config/channels`), select **New channel** again.

| Field | Value |
| --- | --- |
| Direction | `OUT` |
| Type | `localdir` |
| Code | `tutorial-out` |
| Name | `Tutorial outbox` |
| Folder | `{demo}/tutorial/out` |
| Filename template | `{businessRef}.json` |

The [filename template](reference/channels/localdir.md#localdir-out) names each delivered file
after the document's business reference, the order number the mapping sets in step 6.

## Step 5: add the CSV grammar {#step-grammar}

The JSON grammar `acme_order_v1` is already published by the seed. The CSV grammar comes from the
invented samples in `packages/grammar-packs/samples` ([where grammars come from](concepts.md#grammars)).

On **Config > Grammars** (`/t/acme/config/grammars`), select **New grammar**, fill in the fields
and select **Create draft**. The grammar editor opens on the draft. Replace everything in the
**YAML** editor with the content of the file named below, then select **Save draft**, then
**Publish** and **Publish version 1**.

| Field | Value |
| --- | --- |
| Start from | `Blank grammar` |
| Editype | `CSV` |
| Message type | `acme_order_v1` |
| YAML | `packages/grammar-packs/samples/csv/acme_order_v1.sample.yaml` |

The header shows `csv · acme_order_v1 v1 · published`. The grammar reads one `HDR` line per
order, then one `LIN` line per item.

## Step 6: write the mapping {#step-mapping}

On **Config > Mapping studio** (`/t/acme/config/mappings`), select **New mapping**, fill in the
fields and select **Create draft**. The studio opens on the draft. Replace everything in the
**Code** editor with the mapping below.

| Field | Value |
| --- | --- |
| Code | `TUTORIAL-ORDER-JSON` |
| Name | `Tutorial CSV order to JSON` |
| From editype | `CSV` |
| From message type | `acme_order_v1` |
| To editype | `JSON` |
| To message type | `acme_order_v1` |
| Code editor | `mapping.ts` |

```ts file=mapping.ts
import { defineMapping } from '@spur/mapping-sdk';

// One CSV order (an HDR line, then LIN lines) to one JSON order: the header once, a line per LIN.
export default defineMapping({
  from: { editype: 'csv', messageType: 'acme_order_v1' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
    const hdr = inn.one('ORDER/HDR');
    if (!hdr) return ctx.fail('NO_HEADER', 'the file holds no HDR line');
    const orderNumber = hdr.get('orderNumber') ?? '';
    // The order number names the documents and the delivered file.
    ctx.setBusinessRef(orderNumber);
    const out = ctx.newDoc();
    out.set('header', {
      orderNumber,
      orderDate: ctx.fmt.date(hdr.get('orderDate'), 'CCYYMMDD', 'ISO'),
      buyer: { id: ctx.partners.from.code, name: hdr.get('buyer.name') },
    });
    for (const lin of inn.all('ORDER/LIN')) {
      out.add('lines').add('line', {
        lineNumber: lin.get('lineNumber'),
        item: lin.get('item'),
        quantity: lin.get('quantity'),
      });
    }
    ctx.emit(out, { businessRef: orderNumber });
  },
});
```

The cookbook's [header and line loops](mappings/recipes/header-and-lines/index.md) recipe
explains each call. This version also sets the business reference, so the order number shows on
the monitoring screens and names the delivered file.

## Step 7: add a test case and publish {#step-test-case}

A mapping is published only when its test cases pass. Save the two files below on your machine.
In the studio, select **Add test case**, fill in the fields and select **Save test case**.

| Field | Value |
| --- | --- |
| Name | `Two lines` |
| Input file | `lantern-order.csv` |
| Expected output file | `expected.json` |
| Context fixture (JSON) | `ctx.json` |

```csv file=lantern-order.csv
HDR,PO-7001,20261221,Lantern Hardware|Riverside
LIN,1,HINGE-40,24
LIN,2,LATCH-12,6
```

```json file=expected.json
{
  "header": {
    "orderNumber": "PO-7001",
    "orderDate": "2026-12-21",
    "buyer": { "id": "LANTERN", "name": "Lantern Hardware" }
  },
  "lines": [
    { "lineNumber": 1, "item": "HINGE-40", "quantity": 24 },
    { "lineNumber": 2, "item": "LATCH-12", "quantity": 6 }
  ]
}
```

The context fixture plays the sending partner, which the route supplies at run time:

```json file=ctx.json
{"partners":{"from":{"code":"LANTERN"}}}
```

Select **Save draft**. The studio runs the case and shows `Tests ran: 1 passed, 0 failed.` Then
select **Publish**, fill in the release notes and select **Publish version 1**.

| Field | Value |
| --- | --- |
| Release notes | `First version, from the tutorial` |

## Step 8: add the translation rule {#step-rule}

A translation rule chooses the mapping for each parsed document
([how a rule is chosen](concepts.md#translation-rules)). On **Config > Translations**
(`/t/acme/config/translations`), select **New rule**, fill in the fields, then select **Save**.

| Field | Value |
| --- | --- |
| From editype | `CSV` |
| From message type | `acme_order_v1` |
| Mapping | `TUTORIAL-ORDER-JSON` |

The rule has no partner filter, so it matches a CSV `acme_order_v1` document from any partner.

## Step 9: create the route {#step-route}

On **Config > Routes** (`/t/acme/config/routes`), select **New route** and fill in the code and
the name.

| Field | Value |
| --- | --- |
| Code | `TUTORIAL-ORDERS` |
| Name | `Tutorial: CSV orders to JSON` |

Select **Add inbound legs** and fill in **Inbound legs 1**. The fixed partners say who sends and
who receives, because a CSV file carries no interchange header to read them from.

| Field | Value |
| --- | --- |
| Channel | `tutorial-in` |
| Editype | `CSV` |
| Message type | `acme_order_v1` |
| Fixed from partner | `LANTERN` |
| Fixed to partner | `SELF` |

Select **Add outbound legs** and fill in **Outbound legs 1**, then select **Save**.

| Field | Value |
| --- | --- |
| Channel | `tutorial-out` |

## Step 10: drop the file and run the route {#step-run}

Copy `lantern-order.csv` from step 7 into the inbound folder:

| Field | Value |
| --- | --- |
| File | `lantern-order.csv` |
| Folder | `{demo}/tutorial/in` |

The worker sets up folder watches when it starts, so it does not yet watch a channel you created
while it runs (restarting `pnpm dev` would). Start the route by hand instead: on **Runs**
(`/t/acme/runs`), choose the route and select **Run route now**.

| Field | Value |
| --- | --- |
| Route | `TUTORIAL-ORDERS · Tutorial: CSV orders to JSON` |

The screen reports `Run … ended OK` with the counts of the run.

## Step 11: follow the order {#step-follow}

Each monitoring screen lists what the run made. Find the row that holds every value in the second
column; it shows the values in the third.

| Screen | Find the row with | It shows |
| --- | --- | --- |
| Inbound | `lantern-order.csv` | `tutorial-in` |
| Documents | `PO-7001` `PARSED` | `LANTERN` `OK` |
| Documents | `PO-7001` `TRANSLATED` | `SELF` `OK` |
| Outbound | `PO-7001.json` | `LANTERN` `tutorial-out` `SENT` |

The outbound file's partner is `LANTERN`: unless the mapping names another receiver, an outbound
document goes to the partner that sent the inbound one, as a reply would
([partners and identifiers](concepts.md#partners-and-identifiers)).

On **Outbound** (`/t/acme/outbound`), select the **Trace** link on the file's row (its full
name, for screen readers, is "Open trace for PO-7001.json"). The trace shows the
lineage from the received file through the parsed and translated documents to the file sent.
The **Trace** screen also finds it by the order number `PO-7001`.

## Step 12: the delivered file {#step-delivered}

The outbound folder holds the JSON order:

| Field | Value |
| --- | --- |
| Folder | `{demo}/tutorial/out` |
| File | `PO-7001.json` |
| Content | `expected.json` |

Its content is the same JSON as the test case's expected output.

## When something goes wrong

- The run ends in error: open **Errors** (`/t/acme/errors`). Each row names an error code; the
  [error reference](reference/errors.md) says what it means. A CSV line the grammar does not know
  gives [`PARSE_STRUCTURE`](reference/errors.md#PARSE_STRUCTURE); a missing or inactive rule
  gives [`NO_TRANSLATION`](reference/errors.md#NO_TRANSLATION).
- Saving a channel fails on the folder: the folder must be an absolute path.
- Dropping the same file twice in 30 days: the second is skipped, refused with
  [`DUPLICATE_FILE`](reference/errors.md#DUPLICATE_FILE) or allowed, depending on the channel's
  [duplicate policy](reference/channels/localdir.md#localdir-in-duplicatePolicy) (`error` by
  default). To run the tutorial again, change the order number.

## Running the journey

The journey starts its own isolated stack, as the other stack journeys do:

```sh
pnpm test:e2e:stack --grep @getting-started
```

It creates the values above, so against a stack that already has them (`E2E_STACK_URL`), run it
once per fresh database.

## Next steps

- [Channels](channels/index.md): the other channel types and their settings.
- [Mappings](mappings/index.md) and the [cookbook](mappings/index.md#cookbook).
- [Getting grammars](grammars/index.md): X12 definitions you supply and UN/EDIFACT directory
  packs you generate locally.
- [Envelopes](envelopes.md) and [acknowledgements](acknowledgements.md).
