# CR-037: Holdout format 2: steps, user actions, faults, clock, bindings, observations and compare rules

Raised by: Planner (holdout tooling) · Date: 2026-12-24 · Status: approved (decision point 1 deferred)
Changes: `specs/holdout-format.md` (approved 2026-12-23). This CR proposes the text. It does not edit that file, which the spec owner owns.
Frozen contracts: none changed by this CR. Decision points 1 and 6 below name the frozen contracts a later change would need; both are deferred. Point 2 is a test-only hook in the product, and point 3 is a dependency approval.
Unblocked by the decision: WP-314f, WP-314g, WP-314h, WP-314i, WP-314j, WP-314k, WP-314l, WP-314m, WP-314n, WP-314o, WP-310c, WP-408c. Each says "CR-037 was approved on 2026-12-24." in its first lines. WP-522b applies decision point 7.
Spec refs: section 1 rule 4; section 4 "Local topology", "Ports" (`Clock`, `JobQueue`); section 8 run modes, "Idempotency and leases", deliver stage and backoff; section 11 (channel types, local twins, REQ-CH-002, REQ-CH-003, REQ-CH-008, REQ-CH-009, REQ-CH-011, REQ-CH-012); section 12 (REQ-ACK-002, REQ-ACK-004, REQ-ACK-005); section 13 (REQ-API-009, REQ-API-010; `retryArtifacts`, `reprocessArtifacts`, `resendArtifacts`, `discardArtifacts`, `runRoute`, `publishMapping`); section 14 (screens, REQ-WEB-004, REQ-WEB-007); section 15 role matrix; section 17 "Holdout scenarios", "Digital twins", "Phase gates" (G4, G5); `specs/holdout-format.md`; Q-253, Q-287; WP-314, WP-522, ADR-011

## Problem
After the first run of the holdout sets on 2026-12-24, the scenario writer reported, in general terms, what format 1 cannot express. Set A passed. Set C (console journeys, gate G5) can only check end states, and parts of set B (channels, gate G4) cannot be written at all:

1. **User actions.** There is no console or operator step: retry, reprocess, resend, discard, publish, run a route, edit a form. There are no roles and no accessibility checks. G5 needs both: "Holdout set C: 100% critical; accessibility audit has no serious issues", and section 17's end-to-end journeys ("retry an error, publish a mapping").
2. **Faults.** A scenario cannot stop a worker, or make a channel slow or failing and then recover (section 17 "Load and chaos": "killed workers, slow channels"; the Chaos Partner's "slow and flaky SFTP").
3. **Time.** There is no clock control, so deadlines (REQ-ACK-004 overdue acknowledgements) and delivery backoff can only be tested in real time. The overdue sweep runs every 15 minutes.
4. **Sequence.** A drop can wait only a fixed `afterSeconds` from the start, not for an earlier result (for example, drop the partner's 997 once our 850 has been sent).
5. **Observations.** A scenario cannot assert that an acknowledgement was not sent or not expected, artifact events and warnings, archive copies (REQ-CH-012), transport receipts and AS2 MDNs (REQ-ACK-005), what happened to the remote file after pickup (REQ-CH-002 post-actions), http-in status codes, headers and idempotency (REQ-CH-008), http-out requests (REQ-CH-009), or refused inbound logins (REQ-CH-005, REQ-CH-011).
6. **Generated values.** An inbound file cannot refer to a value the product generates, such as the interchange control number of the file a partner acknowledges (REQ-ACK-003).
7. **Bindings.** Bundles carry absolute hosts, folders and paths, so every scenario that applies a bundle shares its remote folders, and nothing prepares a remote folder before a scenario starts (Q-287 point 2).
8. **Bundle settings.** Some configuration cannot travel in a WP-522 bundle: the leg that delivers an acknowledgement (REQ-ACK-002, `acknowledgement.outboundLegId`), and tenant settings such as the default deadline (`defaultAckSlaMinutes`, REQ-ACK-004). Automatic format detection on an inbound leg (`auto`, section 8 stage 2) was also reported; it is deferred by decision point 1 and is not part of this CR.
9. **Compare.** Merged files cannot be compared without regard to message order. An `ignore` entry cannot name a value that may be absent. XML, CSV and fixed-width files cannot be compared semantically by the runner yet (Q-287 point 3).
10. **Isolation.** On the local target, scenarios share the stack's job queues, so scenarios that run in parallel interfere with each other, and a fault in one would reach the others.

## Principles
- **Backward compatible.** Every format 1 manifest stays valid and keeps its meaning. A manifest that uses anything new says `"format": 2`. A format 1 manifest with a format 2 field is still rejected as an unknown field (exit 2), as today, so a scenario never silently loses a check.
- **No payload in reports.** Every new symptom names scenarios, step numbers, channels, match fields, codes and states only. Values from files, captures, headers, event data and console text are never printed (section 17 reporting rule).
- **Fails, never passes.** A feature that a target cannot provide fails the scenario with a named symptom (as Q-287 did for missing twins). It never counts as a pass.
- **Product untouched where possible.** The runner gets its control from composition: it hosts the worker and API for its scenarios in its own process, as the same code (REQ-ARC-005), with its own queues, proxies and twin clients. The decision points name the few places where that is not enough.

## Proposed changes to `specs/holdout-format.md`

### 1. Format version
In "Manifest", the `format` row becomes:

| Field | Required | Meaning |
| --- | --- | --- |
| `format` | yes | `1` or `2`. A manifest that uses any field or step marked "format 2" below says `2`. Format 1 manifests keep their meaning. |

### 2. Folder layout
In "Repository layout", a scenario folder gains two optional folders:

```text
      <scenario-name>/
        scenario.json
        bundle.zip
        inbound/
        expected/
        remote/                  format 2: files placed on a remote twin before the scenario starts (section 5)
        templates/               format 2: inbound files with capture tokens (section 7)
```
Every path stays relative to the scenario folder and inside it. `remote/` and `templates/` are conventions only; any relative path inside the folder is allowed.

### 3. Steps (format 2)
A format 2 manifest gives either `inbound` (format 1 meaning) or `steps`, never both. `steps` is an ordered list. Each step starts when the one before it has finished, after its own optional `delaySeconds` (default 0). The time budget runs from the start of the first step. Each step may carry an `id` (lower-case letters, digits and `-`, unique in the manifest) so later steps and expectations can refer to it. `do` names the kind:

| `do` | Fields | Meaning |
| --- | --- | --- |
| `drop` | `channel`, `file`, `name`, `substitute`, `http` | Drops a file into the twin of an inbound channel, as an `inbound` entry does. `substitute: true` replaces capture tokens first (section 7). `http` applies to `http-in` only (section 8). |
| `wait` | `until`, `timeoutSeconds` | Waits until one expectation holds. `until` holds exactly one key of `expect` (`artifacts`, `acks`, `errors`, `outbound`, `events`, `runs`, `channels`, `remote`, `archives`) with a one-entry list. `timeoutSeconds` defaults to the rest of the time budget. Symptom: `step <n>: wait did not hold within <s> s`. |
| `capture` | `name`, `from` | Reads a generated value for later steps (section 7). |
| `action` | `action`, `target`, `as`, `via`, `expect`, plus per-action fields | An operator action through the API (section 9). |
| `console` | `as`, `input`, `theme`, `journey` | A console journey in the web app (section 10). |
| `fault` | `fault`, plus per-fault fields | Starts or clears a fault (section 11). Local target only. |
| `clock` | `advanceSeconds` | Moves the stack's clock forward (section 12). Local target only. |
| `housekeeping` | none | Runs the 15-minute housekeeping pass now (section 12). Local target only. |

A step that fails (an action refused when it should succeed, a journey that cannot find an element, a drop the twin refuses) fails the scenario with `step <n> (<do>): <symptom>`, and no later step runs. Expectations are still read once, so the report also lists what did not hold.

A format 2 manifest may also give `settleSeconds` (default 0): once every expectation holds and no artifact of the tenant is `queued` or `processing`, the runner waits this long and reads every expectation again. It must still hold. This is how absence is asserted: an expectation with `count: 0` that holds at the start would otherwise pass at once.

### 4. Isolation (format 2 field, runner rule for every format)
New text under "Running":

- On the local target, each scenario has its own job queues and its own API and worker instances, which the runner hosts. Jobs of one scenario are never handled by another scenario's worker or by the `pnpm dev` worker, and a fault or clock step in one scenario reaches no other. Scenarios still share the compose services (databases, object store, twin containers), and are kept apart there by tenant and by bindings (section 5).
- `exclusive: true` (format 2, default `false`) runs the scenario with no other scenario of the run at the same time, for scenarios that change something shared.

Decision point 4 records the cost of this rule.

### 5. Bindings and preparation (format 2)
New manifest fields:

```json
"tenant": { "settings": { "defaultAckSlaMinutes": 60 } },
"channels": {
  "<channel code>": {
    "settings": { "inboundPath": "/upload/{scenario}/in", "moveTo": "/upload/{scenario}/done" },
    "prepare": {
      "folders": ["/upload/{scenario}/in", "/upload/{scenario}/done"],
      "files": [{ "file": "remote/left-over.edi", "name": "left-over.edi" }]
    }
  }
}
```

| Field | Meaning |
| --- | --- |
| `tenant.settings` | Tenant settings applied to the scenario's fresh tenant before the bundle, validated with the tenant settings schema (`packages/domain`, `tenant.settings`). Only keys that schema defines are accepted. Decision point 6 covers the AWS target. |
| `channels.<code>.settings` | Values that replace the named keys of that channel's settings after the bundle is applied and before the first step. Each value must pass the channel type's settings schema, as `upsertChannel` checks it. Secret keys are refused (REQ-DB-006); secrets stay in `secrets`. |
| `channels.<code>.prepare.folders` | Remote folders the runner creates on the channel's twin before the first step, and removes when the scenario ends. |
| `channels.<code>.prepare.files` | Files placed on the channel's twin before the first step: `file` in the scenario folder, `name` the remote name, in the channel's own folder (inbound path, outbound path, mailbox or prefix) unless `folder` names a prepared folder. |

String values in `channels.<code>.settings` and `prepare` may hold these tokens, and only these:

| Token | Value |
| --- | --- |
| `{scenario}` | A token unique to this scenario in this run: lower-case letters, digits and `-`. Use it in paths so parallel scenarios never share a folder. |
| `{twin.host}`, `{twin.port}` | Host and port at which the product reaches this channel's twin. With a channel fault active (section 11) they name the fault proxy, so a scenario that injects faults binds `host` and `port` to these tokens. |
| `{twin.url}` | Base URL of the HTTP twin, for `http-out` channels (section 8). |

A token that is not in the table is an invalid scenario (exit 2).

Bindings replace the folder claims of Q-287 point 2 for channels they bind: a scenario whose bound folders contain `{scenario}` never waits for another scenario's folders.

**Acknowledgement legs.** See decision point 7: this CR proposes no manifest field for them.

### 6. Twin rules (clarifies format 1, no new field)
"Twin channels" gains a table that says what a drop and an outbound read are for each type, so the scenario writer knows what a `name` means:

| Type | Drop (inbound) | Outbound read |
| --- | --- | --- |
| `localdir` | Written aside and renamed into the channel's `folder`. | Files in `folder`, without temporary names. |
| `sftp` | Uploaded to a temporary name in `inboundPath` and renamed, as the channel's own username with the manifest's secret. | Files in `outboundPath`, without temporary names. |
| `ftp`, `ftps` | As `sftp`, in passive mode, with the channel's TLS mode for `ftps`. | As `sftp`. |
| `s3` | Put at `<prefix><name>` in the channel's bucket on the local S3 server. | Objects under the outbound key prefix. |
| `http-in` | `POST /inbound/{tenant}/{channel}?filename=<name>` on the API, authenticated with the channel's secret (API key or HMAC, REQ-CH-008). Anything but `202` fails the drop, unless `http.expectStatus` says otherwise (section 8). | Not an outbound type. |
| `http-out` | Not an inbound type. | Requests the partner-simulator HTTP twin captured on the path of the channel's `url`; the file name is the `filename` query parameter, else the `Content-Disposition` file name, else the request number (`1`, `2`, ...). |
| `smtp` | Not an inbound type. | Mail in Mailpit addressed to the channel's `to`; each attachment is one file, named by its file name. |
| `imap`, `pop3` | One message, from the scenario token's address, with the file as its only attachment, appended to the channel's mailbox in GreenMail. | Not outbound types. |
| `as2` | Written aside and renamed into `<stub root>/inbox/<channel id>/`. | Files the stub wrote under `<stub root>/outbox/<connectorId>/`, without its `manifest.json`. |

Twins of types not in this table (`sftp-server`, `ses-in`, `database`) fail the setup with `channel <code>: the <target> target has no twin for type <type>` (Q-339).

A pull channel (`sftp`, `ftp`, `ftps`, `s3`, `imap`, `pop3`) receives a dropped file on its schedule (`scheduleCron` in the bundle). A scenario that wants it received at once adds an `action` step with `action: runRoute` (Q-336).

### 7. Generated values: captures and substitution (format 2)
A `capture` step reads one value once and keeps it under `name` (lower-case letters, digits and `-`) for the rest of the scenario:

```json
{ "do": "capture", "name": "our-icn", "from": { "outbound": { "channel": "bigbox-out", "name": "*.x12" }, "field": "ISA:13" } }
{ "do": "capture", "name": "order-ref", "from": { "artifact": { "kind": "document", "direction": "out" }, "field": "businessRef" } }
```

| `from` | Meaning |
| --- | --- |
| `outbound` + `field` | The one outbound file that matches (`channel`, `name` glob); `field` is a node path with field address, in the syntax the `ignore` entries use (`ISA:13`, `UNB:5`, a JSON key path). More or fewer than one matching file, or no value at the address, fails the step. |
| `artifact` + `field` | The one artifact that matches (`match` fields of "Manifest"); `field` is `controlRef`, `businessRef`, `filename` or `messageType`. |
| `drop` + `field` | The `artifactId` that an earlier `http-in` drop step (by `id`) was answered with. |

Captured values are used by:
- a `drop` step with `substitute: true`, which replaces every `{{capture:<name>}}` in the file's bytes (read as UTF-8; a file that is not valid UTF-8 cannot be substituted and fails the step) before it drops them;
- any string field of a `match` object, which may be exactly `{{capture:<name>}}`.

A token whose capture has not run yet fails the step. The report never shows a captured value; a `match` field given by a capture is shown as `(captured)`.

### 8. HTTP steps and checks (format 2)
A `drop` step on an `http-in` channel may give `http`:

| Field | Meaning |
| --- | --- |
| `http.auth` | `secret` (default: the channel's API key or HMAC signature from `secrets`), `none` (no credentials), or `wrong` (a key or signature that does not match). |
| `http.headers` | Extra request headers. `Content-Type` defaults to `application/octet-stream`. Headers the runner sets for authentication cannot be given. |
| `http.idempotencyKey` | Sent as `Idempotency-Key` (REQ-CH-008). |
| `http.expectStatus` | The status the drop must get (default `202`). Anything else fails the step with `step <n> (drop): http-in answered <status>, expected <status>`. |
| `http.sameArtifactAs` | The `id` of an earlier `http-in` drop step whose answer's `artifactId` this one must equal (idempotent repeat). |

An `expect.outbound` entry on an `http-out` channel may give `http`: `method` (`POST` or `PUT`) and `headers` (header name to glob, compared case-insensitively on the name). Header values are never printed.

The partner-simulator HTTP twin captures every request under its capture prefix, on any path, with `POST` or `PUT` (WP-408b), so `http-out` channels may use any path below `{twin.url}`.

### 9. Operator actions and roles (format 2)
```json
{ "do": "action", "action": "retry", "target": { "match": { "kind": "file", "direction": "out", "channel": "retail-out" } }, "as": "operator" }
{ "do": "action", "action": "discard", "target": { "match": { "filename": "bad.edi" } }, "reason": "holdout", "as": "viewer", "expect": "forbidden" }
{ "do": "action", "action": "publishMapping", "target": { "mapping": "orders-to-json" }, "as": "developer" }
```

| Field | Meaning |
| --- | --- |
| `action` | `retry`, `reprocess`, `resend` (with optional `channel`, the code to resend to), `discard` (with required `reason`), `runRoute`, `publishMapping` or `testChannel`. Each is the section 13 mutation of that name (`retryArtifacts`, `reprocessArtifacts`, `resendArtifacts`, `discardArtifacts`, `runRoute`, `publishMapping`, `testChannel`). |
| `target` | `match` (artifact match fields; every matching artifact, at least one, or `count` of them) for artifact actions; `route` (code) for `runRoute`; `mapping` (code) for `publishMapping`; `channel` (code) for `testChannel`. |
| `as` | `admin` (default), `developer`, `operator` or `viewer` (section 15 roles). The runner acts as a member of the scenario's tenant with that role. |
| `via` | `api` (default). Console actions are `console` steps (section 10). |
| `expect` | `ok` (default): no `errors` and, for actions that return a `Run`, the run reaches `ok`; for `testChannel`, the result's `ok` is true. `test-failed`: `testChannel` answers `ok: false`, with optional `code` for its `errorCode`. `forbidden`: the API refuses with `FORBIDDEN`. `refused`: a `UserError`, with optional `code`. `run-error`: the run ends `error`. |

### 10. Console journeys and accessibility (format 2)
```json
{
  "do": "console", "as": "operator", "input": "keyboard", "theme": "dark",
  "journey": [
    { "goto": { "screen": "errors" } },
    { "see": { "role": "row", "name": "*DUPLICATE_FILE*", "count": 1 } },
    { "click": { "role": "button", "name": "Retry" } },
    { "fill": { "label": "Reason", "text": "holdout" } },
    { "audit": {} },
    { "goto": { "trace": { "match": { "kind": "file", "direction": "in" } } } },
    { "notSee": { "role": "button", "name": "Discard" } }
  ]
}
```

The runner signs in to the web console as a member of the scenario's tenant with the role in `as`, and runs `journey` in order. Elements are found by accessible role and name, or by label, as a user or assistive technology finds them, never by CSS selector or test id, so the scenarios do not depend on markup the builders choose.

| Journey item | Meaning |
| --- | --- |
| `goto` | `{ "screen": "<name>" }` for a section 14 screen path under `/t/[tenant]` (`dashboard`, `errors`, `inbound`, `documents`, `outbound`, `runs`, `config/partners`, `config/channels`, `config/routes`, `config/translations`, `config/grammars`, `config/code-lists`, `config/counters`, `admin/users`, `admin/api-keys`, `admin/bundles`, `admin/audit`); `{ "item": { "type": "<partner|channel|route|translation|grammar|mapping|code-list>", "code": "<code>" } }` for a config item path; `{ "trace": { "match": {...} } }` for the trace of the one matching artifact. |
| `click` | `{ "role", "name" }`: activates the one matching element. |
| `fill` | `{ "label", "text" }`: replaces the text of the field with that label. |
| `select` | `{ "label", "option" }`: picks an option by its visible name. |
| `check`, `uncheck` | `{ "label" }`. |
| `press` | A key name (`Enter`, `Escape`, `Tab`). |
| `see`, `notSee` | `{ "role", "name", "count" }`: the element is (or is not) on the page within the step's wait. `name` may be a glob. `count` defaults to at least one. |
| `audit` | Runs an automated WCAG 2.2 AA check of the current page (REQ-WEB-007). Any violation of impact `serious` or `critical` fails the step; the symptom names the rule ids and counts only. |

| Step field | Meaning |
| --- | --- |
| `as` | Role, as in section 9. |
| `input` | `pointer` (default) or `keyboard`. With `keyboard`, `click` moves focus with `Tab` and `Shift+Tab` only and activates with `Enter` or `Space`, and fails if the element cannot be reached that way (REQ-WEB-007 full keyboard use). |
| `theme` | `light` (default) or `dark`, for audits in both themes (REQ-WEB-007). |

Each journey item waits up to 10 seconds for its element (monitoring lists refresh every 5 seconds, REQ-WEB-006). A symptom names the step, the item number, the item kind and the role and label it looked for, never page text.

Set C scenarios that only check end states remain valid.

### 11. Faults (format 2, local target only)
```json
{ "do": "fault", "fault": "worker", "state": "stopped" }
{ "do": "fault", "fault": "channel", "channel": "retail-sftp", "mode": "slow", "latencyMs": 2000 }
{ "do": "fault", "fault": "channel", "channel": "flatfile-out", "mode": "status", "status": 503, "times": 3 }
{ "do": "fault", "fault": "channel", "channel": "retail-sftp", "mode": "clear" }
```

| Fault | Fields | Meaning |
| --- | --- | --- |
| `worker` | `state`: `stopped` or `running` | Kills the scenario's worker at once, as a crash would, without waiting for jobs in flight (their leases then expire, section 8), or starts it again. Only this scenario's worker is affected (section 4). |
| `channel` | `channel`, `mode`, mode fields | Changes how the twin of one channel answers the product: `down` (connections refused), `slow` (`latencyMs` added per read and write, optional `bytesPerSecond`), `cut` (connections dropped after `afterBytes`), `status` (`http-out` only: answer `status` to the next `times` requests, then recover), `mdn` (`as2` only: `positive`, `negative`, `failed` or `none` for the next sends), `clear` (back to normal). |

Faults on `sftp`, `ftp`, `ftps`, `s3`, `smtp`, `imap` and `pop3` go through a TCP proxy that the runner puts between the product and the twin. The scenario routes the channel through it by binding `host` and `port` to `{twin.host}` and `{twin.port}` (section 5); a channel fault on a channel not so bound is an invalid scenario (exit 2). `status` faults are served by the HTTP twin (WP-408c). `mdn` faults set the AS2 stub's MDN mode for the scenario's worker. `localdir` has no faults. Every fault ends when the scenario ends.

### 12. Clock (format 2, local target only)
`{ "do": "clock", "advanceSeconds": 3600 }` moves the clock of the scenario's worker and API forward. Delays the worker asks the queue for are cut so that they end when the moved clock says they would. `{ "do": "housekeeping" }` runs the 15-minute housekeeping pass (stuck leases, queued net, overdue acknowledgements, section 16) once now, on the scenario's worker. Together they let a scenario reach an acknowledgement deadline or the next backoff step without waiting in real time. Decision point 2 covers how the product lets the runner do this.

### 13. Observations (format 2 additions to `expect`)
| Field | Meaning |
| --- | --- |
| `expect.acks[].ackState` | Gains `none` (no acknowledgement expected), a value the product already has. |
| `expect.events` | `{ match, level, code, count, data }`: artifact events of matching artifacts. `level` is `info`, `warn` or `error`; `code` is a catalogue or event code (for example `AS2_MDN`, a send receipt, a warning); `data` maps keys of the event's data to globs, values never printed. Covers warnings, transport receipts and MDNs (REQ-ACK-005). |
| `expect.archives` | `{ channel, name, count, file, compare }`: archive copies of a channel's files (REQ-CH-012), found under the tenant's archive prefix by file name glob, optionally compared with an expected file. |
| `expect.remote` | `{ channel, name, state, folder }`: after pickup, a remote file on an inbound channel's twin is `present` or `absent` in the channel's folder, or in `folder` (a bound or prepared folder, for `moveTo`) (REQ-CH-002 post-actions). |
| `expect.runs` | `{ match, count, status }`: runs of the tenant; `match` filters on `trigger` (`schedule`, `event`, `manual`, ...) and `route` (code); a run carries no channel. `status` is `running`, `ok` or `error`. |
| `expect.channels` | `{ channel, failures, lastSuccess, errorCode }`: channel health (REQ-CH-011). `failures` is the consecutive failure count, as a number or `{ "min": n }`; `lastSuccess` is `set` or `unset`; `errorCode` is the code of the latest failure. Covers refused logins on pull channels (`CHANNEL_AUTH`, REQ-CH-005). Refused logins on `http-in` are drop steps with `http.auth` and `http.expectStatus: 401`. |

### 14. Compare rules (format 2 additions to `expect.outbound` entries)
| Field | Meaning |
| --- | --- |
| `order` | `strict` (default) or `unordered`. `unordered` compares, as multisets, the messages within each functional group (X12 ST to SE, EDIFACT UNH to UNT), the records of `csv` and `fixed` files, and the child elements of the XML root; envelope segments and counts are still compared in place. For merged files (section 8 merge batches). |
| `ignore` | An entry ending in `?` names a value that may be absent: where it is present on either side it is removed from both, and its presence is not compared. Entries without `?` keep their meaning. |
| `grammar` | The grammar to parse with, as the bundle keys grammars (`<editype>/<messageType>/<version>`), a tenant grammar in the bundle or a shared pack. Required for `semantic` on `csv` and `fixed`; optional for `x12`, `edifact`, `json` and `xml`, which the runner can read without one. |

The `semantic` rules for `xml`, `csv` and `fixed` stay as format 1 gives them. With this CR the runner implements them (WP-314j); until then such a compare fails with the Q-287 symptom.

### 15. Report
"Report" gains: symptoms of steps name the step number and `do`, and for journeys the item number and kind. Captured values, header values, event data values, console text and accessibility node details are never printed. The JSON report gains, per failed scenario, `step` (number) when a step failed.

### 16. Choices made (to be appended to the approved list)
13. Format 2 is opt-in per manifest; format 1 keeps its meaning.
14. Steps run in order; `wait` replaces fixed delays where order matters; `settleSeconds` makes absence checkable.
15. Operator actions go through the section 13 mutations as a member with a section 15 role; console journeys find elements by accessible role and name only.
16. Faults, clock and housekeeping steps are local target only.
17. Bindings and preparation make remote folders per scenario; `{scenario}`, `{twin.host}`, `{twin.port}` and `{twin.url}` are the only tokens.
18. Each local scenario has its own queues, API and worker instances.

## Decision points for the spec owner

1. **`auto` on an inbound leg (frozen contract).** Section 8 stage 2 says "`auto` sniffs the first bytes", but `EDITYPES` in `packages/domain/src/vocab.ts`, the `Editype` enum in `apps/api/schema.graphql` (frozen) and the bundle import (`packages/db/src/repositories/bundle-import.ts`) do not accept `auto`, so no tenant can configure it and no bundle can carry it. This is a product gap, not a format gap, and this CR adds no manifest field for it. Options: (a) a change request adds `AUTO` to the frozen `Editype` enum (or a separate inbound-leg enum) and `auto` to the inbound leg's domain schema and the bundle; (b) section 8 drops `auto`. Raised as **Q-337**. Suggested: (a), as its own CR, since sniffing exists in the engine (WP-302).

2. **Clock control on the local stack (test-only hook in the product).** The runner hosts the worker and API for its scenarios (section 4), but the clock is fixed when the adapter set is built: `buildLocalRuntime` (`apps/worker/src/local/runtime.ts`) and the local API adapters take the `SystemClock` from `createAdapters` and `createLocalStackAdapters`, and the stores capture it. Proposed hook (WP-310c): `buildLocalRuntime`, `startLocalWorker` and the API's local adapter factory accept an optional `clock: Clock` that every adapter they build uses, and `startLocalWorker` returns the housekeeping pass so a caller can run it now. In-process callers only: no environment variable, no change to `pnpm dev`, the Lambda entries or the AWS adapters. Queue delays need no product change: the runner wraps the `JobQueue` in the adapter set it passes and cuts `delaySeconds` by the clock's advance. Alternatives: (b) no clock control, so overdue and backoff scenarios wait in real time (an overdue check takes at least one minute of SLA plus up to 15 minutes to the next sweep); (c) an environment-driven offset clock in the product, which would be reachable in `pnpm dev` and is not suggested. Suggested: the hook.

3. **Browser dependencies in the runner (dependency approval).** Console journeys and audits need `@playwright/test` (or `playwright`) and `@axe-core/playwright` in `tools/holdout-runner`. Both are in the workspace catalog. ADR-011's table lists `@axe-core/playwright` (MPL-2.0, unmodified) for `apps/web` end-to-end tests only, and ADR-001 lists Playwright for tests. Suggested: add `tools/holdout-runner` to the `@axe-core/playwright` row of ADR-011 and allow both as runner dependencies in WP-314m. Alternative: run journeys as a Playwright project inside `apps/web` that reads scenarios from `SPUR_HOLDOUT_DIR`, which keeps the dependency where it is but splits the runner in two and its report in two.

4. **Isolation by hosting the stack's processes in the runner (no product change, a cost).** Section 4 above requires each local scenario to have its own queues, API and worker. The runner already hosts a worker per scenario (Q-287 point 1). It would move that worker into a child Node process it starts (so a `worker` fault can kill it as a crash would), host an API instance per scenario in its own process, from `apps/api` (same code, REQ-ARC-005), and point both at a queue set of its own (`SPUR_SQS_*_URL`, created by the existing bootstrap and deleted at the end). The `http-in` drops and operator actions then go to the scenario's API, so their jobs reach only its worker. Cost: about 1 second and a few hundred MB per running scenario, and `--concurrency` is capped by memory; the runner needs the compose stack and migrations, not a running `pnpm dev`. Alternatives: (b) per-tenant queue routing in the product (a change to `JobQueue` in the frozen `packages/ports/src`, not suggested); (c) a separate compose project per run, as `apps/web/e2e/stack-run.ts` does, which isolates runs from developers but not scenarios from each other. Suggested: the in-process instances.

5. **Local-only steps on `--target aws`.** `fault`, `clock` and `housekeeping` steps cannot run on staging. Suggested: on `aws`, a scenario with such a step fails with `step <n> (<do>): not available on target aws`, so set D scenarios do not use them. Alternative: such scenarios are skipped and reported as skipped, which the gate thresholds would then have to define.

6. **Tenant settings on `--target aws` (frozen contract).** The API has no mutation that sets tenant settings, so the local target writes `tenant.settings` when it creates the tenant row, as it creates the row today (`createScenarioTenant`). On staging, a later change request would add such a mutation to the frozen `apps/api/schema.graphql`, together with the tenant creation Q-287 point 5 already needs for G6. Suggested: local now, the CR for G6 later.

7. **Acknowledgement legs in bundles (product gap).** A partner's `acknowledgement.outboundLegId` (`packages/domain/src/config/partner.ts`) holds the id of a `route_outbound` row. A bundle carries partner attributes as they are (`packages/db/src/repositories/bundles.ts`), so in the scenario's fresh tenant, and in any tenant a bundle is promoted to, the id names no leg, and the acknowledgement goes to the reply leg or nowhere. That breaks WP-522's round trip (REQ-API-009, "configuration equals A's by entity code"). Options: (a) the bundle writes the leg as `<route code>#<seq>` and the import resolves it back (a WP-522 follow-up in `packages/db`, no frozen contract); (b) a manifest field `partners.<code>.ackLeg: { route, seq }` that the runner writes after the bundle. Raised as **Q-338**. Suggested: (a), and no manifest field, so bundles stay the one carrier of configuration.

## Compatibility
- Format 1 manifests are unchanged, valid and mean the same. The runner keeps reading them with the WP-314 rules, apart from section 4 (isolation), which changes how the runner runs them, not what they check.
- No product behaviour changes, except the hook of decision point 2 if approved (in-process callers only).
- Builders may read the format and this CR; neither holds a scenario.

## Who applies it
The spec owner, by editing `specs/holdout-format.md` with sections 1 to 16 as approved (or a planner on request). WP-522b fixes acknowledgement legs in bundles (decision point 7). The runner packages implement it: WP-314f (format 2 schema, steps, captures, settle), WP-314g (bindings, preparation, tenant settings), WP-314h (observations), WP-314i (HTTP steps and checks), WP-314j (compare), WP-314k (isolation), WP-314l (operator actions and roles), WP-314m (console journeys and audits), WP-408c and WP-314n (faults), WP-310c and WP-314o (clock and housekeeping).

## Alternatives
1. **YAML or a scripting language for scenarios.** Rejected: format 1 chose JSON with a version (choice 1), and a script would let scenarios depend on runner internals.
2. **Selectors or test ids for console journeys.** Rejected: builders would have to keep markup the scenarios rely on, without seeing them, and accessible roles and names are what REQ-WEB-007 requires anyway.
3. **Faults by stopping compose containers.** Rejected: containers are shared by every scenario and by developers; a per-scenario proxy reaches only one scenario.

## Decision
Decided by the spec owner (Clancy) on 2026-12-24.
- Approved: sections 1 to 16 of the proposed changes, and decision points 2 to 7 on their suggested options:
  - 2: a test-only injected `Clock` for in-process callers, with no environment variable and no change to `pnpm dev` or AWS (WP-310c);
  - 3: Playwright and `@axe-core/playwright` in `tools/holdout-runner`; the ADR-011 dependency table gains a row for them, edited with this decision (WP-314m);
  - 4: per-scenario isolation: queues, an in-process API and a worker child process per scenario (WP-314k);
  - 5: `fault`, `clock` and `housekeeping` steps are local only and fail on `--target aws`;
  - 6: tenant settings on `--target aws` are deferred to Gate G6;
  - 7: acknowledgement legs are fixed in bundles (WP-522b, Q-338); the manifest gets no `ackLeg` field.
- Deferred: decision point 1, `auto` on an inbound leg, until a tenant needs it. No frozen-contract change is made, and neither this CR nor its packages add or test `auto` (Q-337).

## Note (2026-12-24)
Decided by the spec owner (Clancy): a message the runner drops into an imap or pop3 mailbox comes from a fixed runner address, as WP-314e and Q-336 say. This supersedes the line above that says it comes from the scenario token's address.
