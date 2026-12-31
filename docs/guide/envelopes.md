# Envelopes and control numbers

An envelope is the wrapper around the business documents in an EDI file: who sends it, who receives
it, when it was written, whether it is a test, and the control numbers that let both sides count
and acknowledge what was sent. Spur writes the envelope itself when it sends X12, EDIFACT, TRADACOMS
and IDoc files. Your mappings produce the documents; the envelope comes from an envelope profile.

This page explains where envelope settings live and how they combine, how control numbers are
allocated and checked, and how documents are merged into files. Every field is described in the
generated [envelope profile reference](reference/envelopes.md); this page links each field it
mentions to its row there.

## Envelope profiles

An envelope profile holds the envelope settings of one editype. The editypes with envelopes are:

| Editype | Envelope | Field reference |
| --- | --- | --- |
| X12 | ISA, GS, ST and their trailers | [X12 settings](reference/envelopes.md#x12) |
| EDIFACT | UNA, UNB, optional UNG, UNH and their trailers | [EDIFACT settings](reference/envelopes.md#edifact) |
| TRADACOMS | STX, optional BAT, and their trailers | [TRADACOMS settings](reference/envelopes.md#tradacoms) |
| IDoc | the control record | [IDoc settings](reference/envelopes.md#idoc) |

A profile either belongs to a partner or to no partner. A partner's profiles are on the
**Envelope profiles** tab of the partner, under **Config > Partners**. A profile without a partner
is shared by every partner of that editype; you create one through the API
(`upsertEnvelopeProfile` with no partner), a config bundle, or the starter kit. An outbound route
leg can name a profile in its **Envelope profile** field.

Every field of a profile is optional. A profile sets only what differs from the layer below it, so
a partner's profile usually holds little more than the partner's own identifiers.

## How profiles inherit

When Spur writes an envelope for a document, it merges up to three profiles of the document's
editype, lowest first ([inheritance in the reference](reference/envelopes.md#inheritance)):

1. **Tenant default**: the oldest profile of the editype that has no partner.
2. **Editype default**: the profile the outbound leg names, when that profile has no partner.
3. **Partner override**: the receiving partner's own profile of the editype. A leg may also name
   the receiving partner's profile directly.

The merge goes key by key: a key a higher layer sets replaces the lower value, and a key it leaves
out keeps the lower value. A nested object is replaced as a whole, not merged. If the partner's
profile sets [`separators`](reference/envelopes.md#x12-separators), all three separators come from
it; if it sets [`controlNumberLimits`](reference/envelopes.md#x12-controlNumberLimits), only the
limits it lists apply.

The merged settings must be complete, or the document fails with `CONFIG_INVALID` and no control
number is used. The document also fails with `CONFIG_INVALID` when there is no profile of its
editype at all, or when its leg names a profile of another partner or another editype.

## Example: an X12 interchange

This example sends one invented demo order. `ZZ_DEMO_ORDER` is a fictional transaction set used
throughout this guide: its segments `ZHD`, `ZLN` and `ZTT` are invented, and only the envelope
around them follows X12. The three layers are a tenant default with our identifiers and
separators, the profile the leg names, which changes our application code for one region, and the
partner's override with the partner's identifiers.

```json example=x12 layer=tenant
{
  "editype": "x12",
  "authorizationQualifier": "00",
  "authorizationInformation": "NONE",
  "securityQualifier": "00",
  "securityInformation": "NONE",
  "senderQualifier": "ZZ",
  "senderId": "SPURDEMO",
  "version": "00501",
  "repetitionSeparator": "^",
  "acknowledgementRequested": false,
  "separators": { "element": "*", "component": ":", "segment": "~" },
  "applicationSenderCode": "SPURDEMO",
  "gsVersion": "005010",
  "functionalIds": { "ZZ1": "ZZ" }
}
```

```json example=x12 layer=leg
{
  "editype": "x12",
  "applicationSenderCode": "SPURDEMO-EU"
}
```

```json example=x12 layer=partner
{
  "editype": "x12",
  "receiverQualifier": "ZZ",
  "receiverId": "DEMOPARTNER",
  "applicationReceiverCode": "DEMOPARTNER",
  "acknowledgementRequested": true
}
```

The document is a test document, its inbound file arrived at 09:30 UTC on 21 December 2026, and
the partner's counters gave these numbers:

```json example=x12 run
{
  "receivedAt": "2026-12-21T09:30:00Z",
  "test": true,
  "numbers": { "isa": "000000042", "gs": "17", "st": "0007" }
}
```

Spur writes this interchange, byte for byte:

```text example=x12 output
ISA*00*NONE      *00*NONE      *ZZ*SPURDEMO       *ZZ*DEMOPARTNER    *261221*0930*^*00501*000000042*1*T*:~GS*ZZ*SPURDEMO-EU*DEMOPARTNER*20261221*0930*17*X*005010~ST*ZZ1*0007~ZHD*DEMO-1*20261221~ZLN*1*SKU:ACME-42*3~ZTT*1~SE*5*0007~GE*1*17~IEA*1*000000042~
```

The same interchange with a line break after each segment, for reading:

```text example=x12 lines
ISA*00*NONE      *00*NONE      *ZZ*SPURDEMO       *ZZ*DEMOPARTNER    *261221*0930*^*00501*000000042*1*T*:~
GS*ZZ*SPURDEMO-EU*DEMOPARTNER*20261221*0930*17*X*005010~
ST*ZZ1*0007~
ZHD*DEMO-1*20261221~
ZLN*1*SKU:ACME-42*3~
ZTT*1~
SE*5*0007~
GE*1*17~
IEA*1*000000042~
```

What to notice:

- ISA02 and ISA04 are padded with spaces to ten characters, and ISA06 and ISA08 to fifteen. Every
  ISA element is required, so [`authorizationInformation`](reference/envelopes.md#x12-authorizationInformation)
  and [`securityInformation`](reference/envelopes.md#x12-securityInformation) need at least one
  character even when their qualifier is `00`.
- GS02 is `SPURDEMO-EU`: the leg's profile replaced the tenant default's
  [`applicationSenderCode`](reference/envelopes.md#x12-applicationSenderCode).
- ISA14 is `1` because the partner's profile sets
  [`acknowledgementRequested`](reference/envelopes.md#x12-acknowledgementRequested), which asks the
  partner for a TA1. It does not make Spur expect one; see
  [Acknowledgements](acknowledgements.md#acknowledgements-the-partner-sends-us).
- ISA15 is `T` because the document is a test document. Production documents get `P`. There is no
  profile field for it.
- ISA09, ISA10, GS04 and GS05 are the time the inbound file was received, in UTC, so a re-run after
  a crash writes the same bytes.
- The writer fills the counts (SE01, GE01, IEA01) and repeats the control numbers in the trailers.
- GS01 is `ZZ` because the tenant default's
  [`functionalIds`](reference/envelopes.md#x12-functionalIds) gives `ZZ` to the demo set `ZZ1`.
  Spur derives GS01 from the transaction set only for the sets in the table below. Any other set,
  including a set you invent, takes it from that map, keyed by the transaction set id (three
  upper-case letters or digits, the ST01 value), with GS01 as the value (two upper-case letters or
  digits). A set with no GS01 fails with `CONFIG_INVALID` before any control number is used.
- The map cannot change a derived GS01: a profile that lists one of the sets in the table is
  refused. `FA` is never allowed as a value, because it marks a group of acknowledgements, and
  Spur never acknowledges those.
- The map is a nested object, so a higher layer that sets it replaces it whole. To add one set on
  the partner's profile, repeat the entries it should keep.

| Transaction set | GS01 |
| --- | --- |
| 850 | PO |
| 810 | IN |
| 856 | SH |
| 997 | FA |
| 999 | FA |

## Example: an EDIFACT interchange

The EDIFACT example wraps one invented message, `ZZDEMO`, with the same invented segments. Only the
service segments UNA, UNB, UNH, UNT and UNZ follow EDIFACT. Real messages come from a directory pack
you generate yourself; see [Grammars](grammars/edifact.md).

```json example=edifact layer=tenant
{
  "editype": "edifact",
  "unaEmission": "always",
  "syntaxIdentifier": "UNOC",
  "syntaxVersion": "3",
  "sender": { "id": "SPURDEMO", "qualifier": "DM" },
  "testIndicator": false
}
```

```json example=edifact layer=partner
{
  "editype": "edifact",
  "recipient": { "id": "DEMOPARTNER", "qualifier": "DM" },
  "applicationReference": "DEMOAPP",
  "acknowledgementRequest": true
}
```

```json example=edifact run
{
  "receivedAt": "2026-12-21T09:30:00Z",
  "test": false,
  "numbers": { "unb": "1042", "unh": "57" }
}
```

```text example=edifact output
UNA:+.? 'UNB+UNOC:3+SPURDEMO:DM+DEMOPARTNER:DM+261221:0930+1042++DEMOAPP++1'UNH+57+ZZDEMO:1:1:ZZ'ZHD+DEMO-1+20261221'ZLN+1+SKU:ACME-42+3'ZTT+1'UNT+5+57'UNZ+1+1042'
```

```text example=edifact lines
UNA:+.? '
UNB+UNOC:3+SPURDEMO:DM+DEMOPARTNER:DM+261221:0930+1042++DEMOAPP++1'
UNH+57+ZZDEMO:1:1:ZZ'
ZHD+DEMO-1+20261221'
ZLN+1+SKU:ACME-42+3'
ZTT+1'
UNT+5+57'
UNZ+1+1042'
```

What to notice:

- [`unaEmission`](reference/envelopes.md#edifact-unaEmission) is `always`, so the UNA is written
  even though the separators are the syntax defaults. With `when-non-default` it would be left out
  here; with `never`, the separators must be the defaults.
- The date has six digits because the syntax version is 3; version 4 writes the century too.
- An optional UNB element that is not set is left empty: the recipient reference between the
  interchange reference and the application reference, and the processing priority before the
  acknowledgement request. Empty elements at the end are not written.
- [`acknowledgementRequest`](reference/envelopes.md#edifact-acknowledgementRequest) writes `1` and
  asks the partner for a CONTRL. As with X12, it does not make Spur expect one.
- The test indicator is written when the profile's
  [`testIndicator`](reference/envelopes.md#edifact-testIndicator) is on or the document is a test
  document, so a test document never goes out as production. Here neither is, so it is left out.
- The UNH and UNT references are the message counter's number, whatever the mapping put there.
- A password for the recipient reference or the group is never stored in the profile: the profile
  holds a SecretStore reference in
  [`recipientReferenceRef`](reference/envelopes.md#edifact-recipientReferenceRef) or
  [`groups.applicationPasswordRef`](reference/envelopes.md#edifact-groups-applicationPasswordRef),
  and the value is read when the file is written. Trial writes (route dry runs and the sync
  translate API) write `PLACEHOLDER` in its place, never the stored value.
- With [`groups`](reference/envelopes.md#edifact-groups) set, each run of consecutive messages of
  one type is wrapped in its own UNG..UNE group.

## Control numbers

Spur takes control numbers from counters, one counter per standard, level and receiving partner, so
each partner sees its own unbroken sequence (REQ-ENV-003):

| Standard | Element | Counter key |
| --- | --- | --- |
| X12 | ISA13 interchange control number | `ctl:x12:isa:<partnerId>` |
| X12 | GS06 group control number | `ctl:x12:gs:<partnerId>` |
| X12 | ST02 transaction set control number | `ctl:x12:st:<partnerId>` |
| EDIFACT | UNB interchange reference | `ctl:edifact:unb:<partnerId>` |
| EDIFACT | UNH message reference | `ctl:edifact:unh:<partnerId>` |
| TRADACOMS | STX transmission reference | `ctl:tradacoms:transmission:<partnerId>` |
| IDoc | DOCNUM, the IDoc number | `ctl:idoc:document:<partnerId>` |

`<partnerId>` is the id of the receiving partner. An EDI document without a receiving partner fails
with `PARTNER_UNKNOWN`, because there is no counter to number it from.

How the numbers are written:

- ISA13 is always nine digits, filled with zeros: counter value 42 is `000000042`.
- ST02 has at least four digits: 7 is `0007`.
- GS06, the UNB and UNH references and the STX transmission reference are written without leading
  zeros. The IDoc number is filled with zeros to sixteen digits.
- The numbers belong to the file. A re-run of the same file after a crash gets the same numbers and
  writes the same bytes; it does not use new ones. A document that fails before its envelope is
  written, for example on an invalid profile or a failing override hook, uses no number.
- A merged file (see below) has one interchange number, one group number per functional group, and
  one message number per document, taken from the counters as one range.

### Limits and wrap-around

Each level wraps around: after its limit the next number is 1 again. Unset, the limit is the highest
number the element holds:

| Level | Default limit | Profile field |
| --- | --- | --- |
| ISA13, GS06, ST02 | `999999999` | [`controlNumberLimits.isa`](reference/envelopes.md#x12-controlNumberLimits-isa), [`controlNumberLimits.gs`](reference/envelopes.md#x12-controlNumberLimits-gs), [`controlNumberLimits.st`](reference/envelopes.md#x12-controlNumberLimits-st) |
| UNB and UNH references | `99999999999999` | [`controlNumberLimits.unb`](reference/envelopes.md#edifact-controlNumberLimits-unb), [`controlNumberLimits.unh`](reference/envelopes.md#edifact-controlNumberLimits-unh) |
| STX transmission reference | `99999999999999` | [`controlNumberLimits.transmission`](reference/envelopes.md#tradacoms-controlNumberLimits-transmission) |
| IDoc DOCNUM | `9999999999999999` | [`controlNumberLimits.document`](reference/envelopes.md#idoc-controlNumberLimits-document) |

Set a lower limit when a partner's system cannot take numbers that long, for example ST02 at
`9999`. A limit changes only the number written: the counter itself keeps counting, so changing a
limit never resets a counter, and the width stays the same (with an ST02 limit of `9999`, the
number after `9999` is `0001`).

### Viewing and resetting counters

**Config > Counters** lists every counter of the tenant with its current value; filter by key
prefix, for example `ctl:x12:` or `ctl:edifact:unb:`. Every role can read it (REQ-CNT-002).

Only an admin can reset a counter. The reset dialog asks for the new value and for the counter key,
typed exactly, as confirmation. The next number written is the new value plus one: reset to `0` to
start again at 1. Every reset is audited.

Resetting is rarely needed and can make the next control numbers repeat ones the partner has
already received, which many partners refuse as duplicates. Agree the new start with the partner
first. When a partner asks for shorter numbers, a limit is usually the better fix.

## Duplicate control numbers from partners

Spur records the control numbers of every inbound EDI file under the sending partner (REQ-ENV-004):
the interchange number (ISA13, the UNB reference, the STX transmission reference), the group number
(GS06, the UNG reference) and the message number (ST02, the UNH reference). Group and message
numbers are recorded together with the numbers above them, so a partner that starts its group and
message numbers at 1 in every interchange does not repeat itself.

When a partner sends a number it has used before, the partner's
[`duplicateControlNumberPolicy`](reference/partner-attributes.md#attributes-duplicateControlNumberPolicy)
decides what happens:

| Policy | A repeated interchange or group number | A repeated message number |
| --- | --- | --- |
| `warn` (default) | the file is processed; one `DUPLICATE_CONTROL_NUMBER` warning on the file lists the repeats | the same warning |
| `error` | the file fails with `DUPLICATE_CONTROL_NUMBER` | that document fails with `DUPLICATE_CONTROL_NUMBER`; the others go on |

A re-run, retry or reprocess of the same file finds its own numbers and reports nothing. The same
number from another partner is never a repeat.

## Merging documents into files

Each outbound route leg has a merge policy, set in the leg's **Merge policy** field on the route.
It decides how many documents share one file and one interchange (section 8):

| Policy | What it does |
| --- | --- |
| `none` | Each document becomes a file of its own, written straight away. This is the default and the fastest path. |
| `per-run` | The documents of one run for the same leg, partner, editype, message type and test flag wait in a merge batch, and become one file when the run has finished. |
| `window` | The same, but the batch collects documents for a time window instead of a run, and becomes one file when the window ends. `windowSeconds` sets its length, from 1 to 86,400 seconds (one day). Windows follow the clock: with 900 seconds, a window runs from 10:00 to 10:15, the next from 10:15. |

A merge batch has two caps:

- `maxDocuments`: at most 5,000 documents, the platform limit; a leg may set fewer.
- `maxBytes`: at most 40 MB of serialized documents, the platform limit, which leaves room for the
  envelope below the 50 MB file cap; a leg may set less.

A document that would take a batch over either cap closes the batch, which is written at once,
before its run or window ends. The document starts the next batch with the same merge key, so one
run or window can produce several files. A single document larger than `maxBytes` fails with
`FILE_TOO_LARGE`; the other documents still merge. TRADACOMS documents of one file (a header, its
details and its trailers) always stay together in one batch.

Everything in a batch goes into one interchange: one ISA or UNB, and for X12 one group per
functional id. The envelope settings are read when the batch is written, not when the first
document joined it.

## Envelope override hooks

Sometimes an envelope value depends on the document, for example a different receiver id per
delivery location. An envelope override hook is a small script, kept in one of your mappings, that
returns values for chosen envelope fields. The profile names the mapping in
[`overrideHook`](reference/envelopes.md#x12-overrideHook) (the latest published version runs) and
lists the fields the hook may set in
[`overridableFields`](reference/envelopes.md#x12-overridableFields). For EDIFACT, use the same
fields of the EDIFACT profile:
[`overrideHook`](reference/envelopes.md#edifact-overrideHook) and
[`overridableFields`](reference/envelopes.md#edifact-overridableFields).

- X12 hooks may set ISA01 to ISA08, GS02 and GS03. EDIFACT hooks may set the UNB and UNG party
  parts and UNB 0026, 0029 and 0032. Control numbers, counts, dates, times and the test indicator
  can never be overridden.
- A value for a field the profile does not list fails the document. So does a value the settings
  would refuse, or an error in the hook.
- The hook runs before any control number is taken, so a failing hook uses no number.
- In a merged file, the hook runs once for the whole batch, on its first document, when the batch
  is written. Every document in the file shares the one envelope.
- A UNG value applies only when the profile has
  [`groups`](reference/envelopes.md#edifact-groups). Otherwise it is ignored with a warning that
  names the field, and no UNG..UNE is written.
- Generated 997, 999 and CONTRL acknowledgements get the hook's values too; a TA1 does not run the
  hook.

How to write and test the script is in the cookbook recipe
[Shared modules and hooks](mappings/recipes/lib-and-hooks/index.md).
