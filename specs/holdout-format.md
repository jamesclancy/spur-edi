# Holdout scenario format

> Approved by the spec owner (Clancy) on 2026-12-23, with the two outbound checks below added. Describes the format only, contains no scenarios.

Spec refs: section 1 rule 4; section 17 "Holdout scenarios", "Phase gates"; section 3 "Config bundle"; WP-522 (bundle format); WP-314 (the runner); Q-253.

Holdout scenarios live in the separate `spur-holdout` repository, which only the integrator and humans can read (section 17). This file defines how that repository is laid out, so `tools/holdout-runner` (WP-314) can read it. Builders may read this file. They never see a scenario.

## Repository layout

```text
<scenario root>/
  sets/
    A/                         one folder per holdout set: A (P3), B (P4), C (P5), D (P6)
      <scenario-name>/         one folder per scenario; the folder name is the scenario's name
        scenario.json          the manifest (below)
        bundle.zip             config bundle in the WP-522 export format
        inbound/               files to drop, referenced by the manifest
        expected/              expected outbound files, referenced by the manifest
    B/
    ...
```

- A scenario name is the folder name: lower-case letters, digits and `-`, unique within its set.
- Every path in a manifest is relative to the scenario folder and must stay inside it.

## Manifest: `scenario.json`

```json
{
  "format": 1,
  "set": "A",
  "tags": ["critical"],
  "description": "One line, shown in the report.",
  "bundle": "bundle.zip",
  "secrets": { "<channel code>": { "<field>": "<value>" } },
  "inbound": [
    { "channel": "<inbound channel code>", "file": "inbound/<name>", "name": "<remote name>", "afterSeconds": 0 }
  ],
  "expect": {
    "outbound": [
      { "channel": "<outbound channel code>", "name": "<file name or glob>", "file": "expected/<name>", "compare": "byte" }
    ],
    "artifacts": [
      { "match": { "kind": "file", "direction": "in", "filename": "<name>" }, "status": "ok", "stage": "parsed" }
    ],
    "acks": [
      { "match": { "direction": "out", "channel": "<code>" }, "ackState": "accepted" }
    ],
    "errors": [
      { "match": { "filename": "<name>" }, "code": "DUPLICATE_FILE" }
    ]
  },
  "timeBudgetSeconds": 60
}
```

| Field | Required | Meaning |
| --- | --- | --- |
| `format` | yes | Manifest format version. This version is `1`. |
| `set` | yes | `A`, `B`, `C` or `D`; must equal the parent folder. |
| `tags` | yes | Exactly one of `critical` or `standard` (section 17). |
| `description` | yes | One line. Shown in the report, so it must not quote payload content. |
| `bundle` | yes | The config bundle, applied to a fresh tenant before the scenario runs. |
| `secrets` | no | Values for channels whose secrets the bundle leaves out (bundles never carry secrets, REQ-DB-006). Only twin credentials belong here. |
| `inbound` | yes | Files to drop, in order. `channel` is an inbound channel code from the bundle. `name` is the remote file name (default: the file's base name). `afterSeconds` is a delay from the scenario start (default 0). |
| `expect.outbound` | no | Files the twin of an outbound channel must hold when the scenario ends. `name` may be a glob (`*`, `?`) for names that carry generated values. `compare` is `byte` or `semantic`. |
| `expect.extraOutbound` | no | Name globs, each with its `channel`, for outbound files that may appear without being listed in `expect.outbound`. Any other extra file fails the scenario (see "Outbound checks"). |
| `expect.artifacts` | no | Artifact states, read through the tracking store (or the API on AWS). `match` filters on `kind`, `direction`, `filename`, `messageType`, `businessRef` or `controlRef`; `count` (default: at least one) pins how many must match. `status` and `stage` are checked on every match. |
| `expect.acks` | no | `ackState` of matching outbound artifacts (`expected`, `accepted`, `partial`, `rejected`, `overdue`). |
| `expect.errors` | no | Error codes on matching artifacts, from the section 8 catalogue; `tenantCode` may be given for `MAPPING_FAILED`. |
| `timeBudgetSeconds` | yes | Time from the first drop until every expectation holds. The scenario fails once this passes. |

### Format 2: `id` in `match` (Q-550)
In a format 2 manifest (CR-037), every `match` object may also give `id`, the artifact's id, but
only as a captured value: `"id": "{{capture:<name>}}"`, for example the `artifactId` an `http-in`
drop step was answered with (CR-037 section 7, `from.drop`). A literal id, or a capture that is not
defined before the `match` that uses it, is refused at load (exit 2), so scenarios never hold ids
(choice 7). Format 1 has no `id` field. The report shows the field as `id=(captured)`, never its
value.

## Twin channels

An inbound or outbound channel code in the manifest refers to a channel in the bundle. Its type picks the twin:

- `localdir`: a folder.
- `sftp`: the sftp container.
- `ftp` or `ftps`: the ftp container.
- `http-in` and `http-out`: the API route and the partner-simulator endpoint.
- `smtp`, `imap` and `pop3`: mailpit and greenmail.
- `s3`: the local S3 server.
- `as2`: the folder stub.

The runner drops inbound files into the twin and reads outbound files from it.

## Outbound checks

The runner makes these checks on every scenario:

1. **No unexpected files.** Once every expectation holds and no artifact of the tenant is `queued` or `processing`, each file in an outbound twin must match an entry of `expect.outbound` or `expect.extraOutbound`. Each `expect.outbound` entry matches exactly one file, so a file delivered twice fails. Acknowledgements Spur sends are outbound files too and must be listed.
2. **No repeated control numbers.** Among the EDI files sent to one receiver, an interchange control number (ISA13, UNB 0020) appears once per standard. Within one interchange, group and message control numbers do not repeat.

## Compare rules

`byte`: the produced file equals the expected file exactly.

`semantic`: the produced and expected files are parsed with the grammar the outbound leg uses (from the bundle) and compared as trees, ignoring the values below:

| Editype | Ignored values |
| --- | --- |
| `x12` | ISA09 and ISA10 (date and time), ISA13, GS04 and GS05, GS06, ST02 and SE02, GE02 and IEA02. Counts are still checked. |
| `edifact` | UNB date and time (S004), UNB 0020, UNG 0048 and UNG date and time, UNH 0062 and UNT 0062, UNE and UNZ references. Counts are still checked. UNA presence follows the profile and is compared. |
| `json` | Key order. Numbers are compared as decimals (`1.0` equals `1.00`). |
| `xml` | Attribute order, insignificant whitespace between elements, namespace prefixes (namespace URIs are compared). |
| `csv`, `fixed` | Nothing beyond the tree compare. Records are compared in order. |
| `raw` | Not supported; use `byte`. |

A manifest may list extra ignored values per expected file with `ignore`, an array of node paths with field addresses in section 9 path syntax, for values the scenario's mapping generates from the run clock.

## Running

- The runner takes the scenario root as an argument, `--scenarios <path>`, or from the `SPUR_HOLDOUT_DIR` environment variable. The path must be outside this repository; the runner refuses a path inside its own checkout.
- `--set <A|B|C|D>` picks the set and `--target <local|aws>` the stack. `local` is the default; `aws` (staging) is for G6.
- Each scenario runs in its own fresh tenant. Scenarios of one set may run in parallel; scenarios never share a tenant.

## Report

The runner prints, and writes as JSON with `--report <file>`, for each set:

- total, passed and failed counts;
- the pass rate overall and for `critical` scenarios;
- whether the set meets its gate threshold (section 17: G3 and G4 100% critical and 95% overall, G5 100% critical, G6 100% critical and 98% overall).

Each failure is reported by scenario name and symptom only, for example:
- `retailco-orders-basic: expected outbound file on channel retail-out not found within 60 s`
- `chaos-duplicate: artifact filename=x status expected ok, got error (DUPLICATE_FILE)`

A report never contains payload content, file contents, expected values or diffs of payload fields. This keeps builders fixing behaviour rather than fitting a test (section 17).

Exit code 0 when every chosen set meets its threshold, 1 otherwise, 2 for usage errors or an invalid scenario.

## Choices made where section 17 is silent (approved 2026-12-23)

1. One manifest file per scenario (`scenario.json`), JSON rather than YAML, with a `format` version.
2. Sets as top-level folders `sets/A` to `sets/D`; the scenario name is its folder name.
3. Exactly one tag per scenario, `critical` or `standard`.
4. The bundle is the WP-522 export zip, applied to a fresh tenant through preview and apply. Channel secrets, which bundles never carry, come from the manifest's `secrets` field, and only twin credentials go there.
5. The semantic compare ignores control numbers and envelope dates and times, and compares counts. The per-editype rules are as listed above, plus `ignore` paths per expected file.
6. Outbound file names may be globs.
7. The artifact, acknowledgement and error expectations match by artifact fields (kind, direction, filename, message type, business or control reference) rather than by ids, because ids are generated. Format 2 may match an `id` only by a captured value (Q-550).
8. The time budget runs from the first drop until every expectation holds.
9. The scenario path comes from `--scenarios` or `SPUR_HOLDOUT_DIR` and must be outside the repository.
10. Report format, failure symptom wording and exit codes 0, 1 and 2.
11. An unexpected outbound file fails the scenario unless `expect.extraOutbound` allows it.
12. Control numbers must not repeat, although the semantic compare ignores their values.
