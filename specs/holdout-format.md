# Holdout scenario format

> Approved by the spec owner on 2026-12-23, with the two outbound checks below added. Describes the format only, contains no scenarios.
>
> Amended by CR-065 (approved 2026-12-27; applied 2026-12-27), with the spec owner's decisions on Q-891 and Q-892 of the same day: twin values from the target, status faults, `s3` and `as2` twins and reads on `--target aws`, clean-up and the offline check.
>
> Amended by CR-065 Amendment 1 (approved 2026-12-27; applied 2026-12-27): `s3` credential tokens.
>
> Amended by CR-093 (approved by the spec owner on 2026-12-28, include MCP; applied 2026-12-30): holdout set E for Gate G7, with webhook subscriptions and `expect.webhooks`, `sync` steps and `mcp` steps.

Spec refs: section 1 rule 4; section 17 "Holdout scenarios", "Phase gates"; section 3 "Config bundle"; WP-522 (bundle format); WP-314 (the runner); Q-253.

Holdout scenarios live in the separate `spur-holdout` repository, which only the integrator and humans can read (section 17). This file defines how that repository is laid out, so `tools/holdout-runner` (WP-314) can read it. Builders may read this file. They never see a scenario.

## Repository layout

```text
<scenario root>/
  sets/
    A/                         one folder per holdout set: A (P3), B (P4), C (P5), D (P6), E (P8)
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
| `set` | yes | `A`, `B`, `C` or `D`; must equal the parent folder. Format 2 may also give `E` (CR-093). |
| `tags` | yes | Exactly one of `critical` or `standard` (section 17). |
| `description` | yes | One line. Shown in the report, so it must not quote payload content. |
| `bundle` | yes | The config bundle, applied to a fresh tenant before the scenario runs. |
| `secrets` | no | Values for channels whose secrets the bundle leaves out (bundles never carry secrets, REQ-DB-006). Only twin credentials belong here. In format 2 a value may be exactly a twin token (see "Twin values from the target"). |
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

## Set E: webhooks, synchronous calls and MCP (CR-093)

Gate G7 judges the P8 behaviour an outside system sees. These additions are format 2 only; format 1
and existing format 2 manifests keep their meaning.

1. **Set E.** `set` may be `E` (format 2 only).
2. **Webhook twin.** A bundle cannot carry webhook subscriptions (they are tenant settings, not bundle
   items), so a format 2 manifest may give `webhooks`: a list of `{ "name", "events", "partnerCodes"?,
   "messageTypes"? }`. Before the first step the runner creates each subscription through the API,
   points it at the partner-simulator's webhook endpoint, keeps the returned secret in memory only,
   and deletes the subscriptions when the scenario ends.
3. **`expect.webhooks`.** A list of `{ "subscription", "match": { "event", "kind"?, "direction"?,
   "filename"?, "businessRef"?, "messageType"?, "id"? }, "count"? }`: the twin must have received
   matching events, each in a request whose signature verifies with the subscription's secret
   (REQ-SEC-017). A request with a bad signature fails the scenario. Symptom names the subscription,
   the event type and counts only.
4. **`sync` step.** `{ "do": "sync", "endpoint": "validate" | "translate", "file", "grammar"? ,
   "route"?, "as"?: "<role>", "expectStatus"?: 200, "expect"?: { "issues"?: [{ "code" }], "outputs"?:
   [{ "file", "compare": "byte" | "semantic" }] } }`. Calls the endpoint with a key of the given role
   (default `developer`) and compares the answer with the format 1 compare rules. Symptom names the step,
   endpoint, status and codes only, never response content.
5. **`mcp` step** (added by the spec owner's decision). The runner acts as a scripted MCP client, with
   no assistant: `{ "do": "mcp", "tool": "<tool name>", "arguments": { ... }, "as": "<role>",
   "transport"?: "stdio" | "http", "elicitation"?: "accept" | "decline" | "unsupported", "expect": {
   "error"?: "<code>", "fields"?: { "<result field path>": "<value or {{capture:...}}>" },
   "noPayload"?: true } }`.
   - It starts the MCP server over stdio with a key of the given role (default `operator`), or uses the
     hosted transport with a user token of that role when the target deployment turns it on
     (`transport: "http"`; a scenario asking for it on a deployment without it fails at load, exit 2).
   - It calls the named tool with the given arguments (substitution of captures as in section 7 of
     CR-037), declaring elicitation support as `elicitation` says (default `unsupported`) and answering
     an elicitation with accept or decline.
   - Expectations: the tool result's error code, or matching result fields; refusal for a role below
     the tool's minimum; a write tool refused when the client declares no elicitation support;
     `noPayload` asserts that no payload field (tree, file content) appears in the result, used when the
     tenant setting of CR-094 is off; and, for every `mcp` step, exactly one `mcp.tool_call` audit entry
     for the call, read through the API.
   - A manifest may give `tenantSettings: { "mcpPayloadAccess": true }`, which the runner sets through
     the API before the first step.
   - Symptoms name the step, the tool and codes only, never result content.

Set E's gate is G7: 100% critical and 95% overall (section 17, CR-093 decision).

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

### Twins on `--target aws` (CR-065 section 3)

On `--target aws`, the twins are those the target config names. Two rows gain an `aws` meaning:

| Type | Drop (inbound) | Outbound read |
| --- | --- | --- |
| `s3` | Put at `<prefix><name>` in the twin bucket of the target config, with the operator's AWS credentials. | Objects under the outbound key prefix of the twin bucket. |
| `as2` | The file is put in the twin's staging prefix and sent by the partner connector to the channel's server; before the first step the runner makes the agreement `{twin.agreementId}` that writes into the channel's inbox (REQ-CH-010), and deletes it when the scenario ends. | Files the partner twin's AS2 server stored under its received prefix for this scenario. |

On `aws`, a drop, read or clean-up on `s3` touches only keys under a prefix that contains the scenario token, so scenarios never share or empty another's keys. Other rows keep their meaning.

## Format 2 on the targets (CR-065)

Format 2 is defined by CR-037 as approved. This section amends its section 5 (tokens) and choice 17, section 6 (twin rules, above), section 11 and decision point 5 (faults on `aws`), and section 13 (observations).

### Twin values from the target (CR-065 section 1 and Amendment 1, Q-891)

These tokens each name a value the target supplies for the channel's twin: on `local`, the compose twin's own values (Q-886); on `aws`, the target config's entry for the channel's type. They join `{scenario}` and `{twin.url}` of CR-037 section 5.

| Token | Types | Value |
| --- | --- | --- |
| `{twin.host}`, `{twin.port}` | `sftp`, `ftp`, `ftps`, `s3`, `smtp`, `imap`, `pop3` | Host and port at which the product reaches the twin. On `aws`, from the target config; when the config gives none, the bundle's own value (Q-520). With a fault proxy active (local), the proxy. |
| `{twin.user}` | `sftp`, `ftp`, `ftps`, `smtp`, `imap`, `pop3` | The twin account's user name. |
| `{twin.hostKeys}` | `sftp` | The twin's host-key fingerprints. Allowed only as the whole value of `hostKeys`, which it replaces with a list. |
| `{twin.ca}` | `ftps`, `smtp`, `imap`, `pop3` | The PEM CA certificate that signs the twin's TLS certificate (a public value), for `caCertificate`. |
| `{twin.bucket}`, `{twin.region}` | `s3` | The twin bucket and its region. |
| `{twin.connectorId}` | `as2` (out) | The Transfer Family connector that sends to the AS2 partner twin. |
| `{twin.serverId}`, `{twin.agreementId}` | `as2` (in) | The server that receives from the partner twin, and the agreement the runner makes for this scenario's channel (see "Twins on `--target aws`"). |
| `{twin.password}` | `sftp`, `ftp`, `ftps`, `smtp`, `imap`, `pop3` | The twin account's password. Allowed only in `secrets` (below). |
| `{twin.accessKeyId}`, `{twin.secretAccessKey}` | `s3` | The access key id and secret access key of the IAM principal whose access is limited to the twin bucket (CR-065 Amendment 1). Allowed only in `secrets` (below). |

Where tokens may appear:
- `channels.<code>.settings` and `prepare`, with every token above but `{twin.password}`, `{twin.accessKeyId}` and `{twin.secretAccessKey}`.
- `secrets.<channel code>.<field>`, whose value may be exactly `{twin.password}` and nothing else, with one exception: in `smtp`, `imap` and `pop3` channels, whose user name is a secret field, `secrets.<code>.username` may be exactly `{twin.user}` (Q-891). In `s3` channels, `secrets.<code>.accessKeyId` may be exactly `{twin.accessKeyId}` and `secrets.<code>.secretAccessKey` exactly `{twin.secretAccessKey}`, each only in the field of its own name (CR-065 Amendment 1); an `s3` channel whose `secrets` use one of the two uses both. Those are the only other places a token may appear in a secret field. A value that mixes text and a token is refused.
- Format 1 manifests may not use tokens in `secrets` (unknown-token rule, exit 2).

A token outside its row's types, or `{twin.password}`, `{twin.accessKeyId}` or `{twin.secretAccessKey}` outside the secret fields allowed above, is an invalid scenario (exit 2). A token the target has no value for fails the scenario's setup, before any tenant is made, with `channel <code>: <token> has no value on target <target>`. The report never shows a token's value.

### Status faults on `--target aws` (CR-065 section 2)

A `fault` step with `fault: channel`, `mode: status` (with `status`, and `times` or none for always) or `mode: clear`, on an `http-out` channel, is available on `--target aws`: the runner sets the behaviour of the staging HTTP twin on that channel's capture path, and clears it when the scenario ends, pass or fail. Every other `fault` step, and `clock` and `housekeeping` steps, stay local only and fail on `aws` with `step <n> (<do>): not available on target aws`. A status fault on a channel whose `url` is not on the configured HTTP twin fails the step.

### Observations on `--target aws` (CR-065 section 6)

- `expect.runs`: read through the API's `runs`.
- `expect.channels`: `lastSuccess` from the channel's `lastSuccessAt`; `failures` and `errorCode` from the channel's `consecutiveFailures` and `lastErrorCode` (CR-065 decision point 2, option a).
- `expect.archives`: read from the scenario tenant's archive prefix (`t/<tenantId>/archive/`) in the staging payload bucket with the operator's own AWS credentials, read-only (CR-065 decision point 3, option a).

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
- `--set <A|B|C|D|E>` picks the set and `--target <local|aws>` the stack. `local` is the default; `aws` (staging) is for G6.
- Each scenario runs in its own fresh tenant. Scenarios of one set may run in parallel; scenarios never share a tenant.
- **Every target refuses before setup.** A scenario that needs something the target cannot offer fails before its tenant is made.
- **Offline check.** `spur-holdout check --scenarios <path> [--set <id>] --target <local|aws> [--target-config <file>]` loads the scenarios and the config, and lists, one line per scenario the target cannot run, `<set>/<name>: <reason>`, then a count line. It makes no network call, creates no tenant and runs nothing. The reasons are those `run` would fail the scenario's setup with. Exit code 0 when every scenario can run, 1 when one cannot, 2 for usage errors or an invalid scenario.
- **Clean-up on `aws`.** When a scenario ends, pass, fail or interrupted, the runner deactivates every channel of its tenant (`active: false`), clears its faults, deletes its agreements and twin keys, and revokes the tenant's API keys, the admin key last. A clean-up step that fails does not change the scenario's result; the report lists it by scenario name and what remained (Q-883).

### Target config (CR-065 section 5 and Amendment 1, Q-892)

Described for the scenario author; it is no manifest field. The `--target aws` config gives per twin type the values of "Twin values from the target", plus, for secrets, a reference: `{ "env": "<variable>" }` or `{ "file": "<absolute path>" }`. A literal secret in the config is refused (exit 2). The file must be outside the runner's checkout and outside the scenario root.

- The `mailbox` entry serves `imap` and `pop3` channels. Its `port` is the port of `imap` channels; an optional `mailbox.pop3Port` is the port of `pop3` channels. Without it, a `pop3` channel's `{twin.port}` is the bundle's own (Q-520), as for any value the config leaves out (Q-892).
- On `--target local`, which takes no config, `{twin.ca}` of an `ftps` channel comes from the PEM file that the `SPUR_HOLDOUT_FTPS_CA_FILE` environment variable names. Without it, that token has no value on `local`, and the scenario fails before its tenant is made (Q-892).
- `twins.s3` may give `accessKeyId` and `secretAccessKey`, both or neither, each a secret reference under the rules above (a regular file of at most 64 KiB, read as UTF-8 with one trailing newline removed). They are the keys of an IAM principal whose only access is to the twin bucket, provisioned once per staging environment (`docs/runbooks/g6-verification.md` G6-09), and they go only into the secrets of `s3` channels bound to the twin bucket. The runner's own drops and reads on that bucket keep using the operator's credentials. On `--target aws` the access key id must not be a temporary key (`ASIA…`) or the operator's own `AWS_ACCESS_KEY_ID`; otherwise the scenario fails before its tenant is made, naming the field only. Both values are scrubbed from every report and log as `(secret)` (CR-065 Amendment 1).
- On `--target local`, `{twin.accessKeyId}` and `{twin.secretAccessKey}` are the local S3 twin's test credentials, `SPUR_AWS_ACCESS_KEY_ID` and `SPUR_AWS_SECRET_ACCESS_KEY` with the dev-only defaults of `docker/compose.yaml` (CR-065 Amendment 1).

## Report

The runner prints, and writes as JSON with `--report <file>`, for each set:

- total, passed and failed counts;
- the pass rate overall and for `critical` scenarios;
- whether the set meets its gate threshold (section 17: G3 and G4 100% critical and 95% overall, G5 100% critical, G6 100% critical and 98% overall, G7 for set E 100% critical and 95% overall).

Each failure is reported by scenario name and symptom only, for example:
- `retailco-orders-basic: expected outbound file on channel retail-out not found within 60 s`
- `chaos-duplicate: artifact filename=x status expected ok, got error (DUPLICATE_FILE)`

A report never contains payload content, file contents, expected values or diffs of payload fields. This keeps builders fixing behaviour rather than fitting a test (section 17).

Exit code 0 when every chosen set meets its threshold, 1 otherwise, 2 for usage errors or an invalid scenario.

## Choices made where section 17 is silent (approved 2026-12-23)

1. One manifest file per scenario (`scenario.json`), JSON rather than YAML, with a `format` version.
2. Sets as top-level folders `sets/A` to `sets/D`, and `sets/E` from CR-093; the scenario name is its folder name.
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

Choices 13 to 18 are CR-037's (approved 2026-12-24). Added by CR-065 (approved 2026-12-27):

19. Twin values come from the target; scenarios name them by token, and `secrets` may hold only `{twin.password}` as a token, `{twin.user}` as the `username` of a mail channel (Q-891), or `{twin.accessKeyId}` and `{twin.secretAccessKey}` as the fields of the same name of an `s3` channel (CR-065 Amendment 1).
20. Status faults on `http-out` run on `aws`; other faults stay local.
21. On `aws`, each scenario's tenant is closed down when it ends: channels inactive, keys revoked.
22. `spur-holdout check` reports, by scenario name and reason only, what a target cannot run.
