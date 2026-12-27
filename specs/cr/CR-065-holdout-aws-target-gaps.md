# CR-065: Holdout format for set D on `--target aws`: twin values, status faults, twins, reads and clean-up

Raised by: Planner (P6, holdout runner) · Date: 2026-12-27 · Status: approved; applied to `specs/holdout-format.md` on 2026-12-27; Amendment 1 (s3 credential
tokens) approved and applied 2026-12-27
Changes: `specs/holdout-format.md` as amended by CR-037 (approved 2026-12-24): section 5 (tokens),
section 6 (twin rules), section 11 and decision point 5 (faults on `aws`), section 13
(observations), "Running". This CR proposes the text. It does not edit that file, which the spec
owner owns.
Frozen contracts: decision point 2 names a change to `apps/api/schema.graphql` (frozen). Nothing
else here touches a frozen contract.
Unblocked by the decision: WP-608f (sections 1, 4 and 5), WP-608g (sections 2, 3 for `s3`, 6 and
decision points 2 and 3), WP-608h (sections 1 and 3 for `as2`). Each says "CR-065 was approved on
2026-12-27." in its first lines.
Spec refs: section 1 rule 4; section 11 (REQ-CH-004, REQ-CH-009, REQ-CH-010, REQ-CH-011,
REQ-CH-012); section 13 (REQ-API-006, REQ-API-009, REQ-API-011); section 15 (REQ-SEC-001,
REQ-SEC-005, REQ-SEC-011); section 17 "Holdout scenarios", "Phase gates" (G6); CR-037 sections 5,
6, 9, 11, 13 and decision point 5; Q-520, Q-690, Q-698, Q-833, Q-867; WP-408c, WP-608c, WP-608d;
`docs/runbooks/g6-verification.md` G6-08 and G6-09

## Problem
Holdout set D gates G6 and runs on AWS staging with `spur-holdout run --target aws --target-config
<file>` (WP-608d). The set D author reported, in general terms and without scenario content, what
the `aws` target cannot do today:

1. **Twin settings.** The target config names addresses for the HTTP and mail-reading twins only.
   For `sftp`, `ftp`, `ftps`, `smtp`, `imap` and `pop3`, the host, port, user name, password,
   host-key pin and CA certificate must be written into each scenario's bundle, bindings and
   `secrets`. A scenario then works against one staging only, and its `secrets` hold a staging
   credential. CR-037 choice 17 allows only `{scenario}`, `{twin.host}`, `{twin.port}` and
   `{twin.url}`, and allows tokens in `channels.<code>.settings` and `prepare` only, not in
   `secrets`.
2. **Status answers on the outbound HTTP twin.** A scenario cannot prove on staging that a refusal
   is final or that a retry recovers after an outage. The HTTP twin already answers a fixed status
   on a path, always or for the next N requests (WP-408c, `PUT /_captures/behaviour`), and the
   local target drives it with `fault` steps of `mode: status`. CR-037 decision point 5 makes every
   `fault` step local only, so `aws` refuses them.
3. **`s3` and `as2` twins.** Section 6 of CR-037 defines them as the local S3 server and the folder
   stub, which do not exist on staging (Q-867 point 3).
4. **Operator actions.** `retry`, `reprocess` and `resend` are refused on staging because the
   runner sends the action documents as text, and a production-mode API accepts persisted documents
   only (REQ-API-006, Q-867 point 2).
5. **Reads.** `expect.runs`, `expect.channels` and `expect.archives` are not available on `aws`
   (Q-867 point 3).
6. **Clean-up.** Each scenario leaves a tenant on staging whose channels keep polling and whose
   keys stay live until the G6-09 manual clean-up.
7. **Offline check.** Nothing tells the operator, before a staging run, which scenarios the chosen
   target cannot run.

The spec owner decided on 2026-12-27 to build all seven before G6, and that operator
actions on `aws` are in scope (point 4).

## Principles
CR-037's principles hold: backward compatible, no payload in reports, fails never passes, product
untouched where possible. Two more for this CR:
- **Write once, run on both.** A scenario that uses the new tokens runs unchanged on `local` and
  `aws`; only the target supplies the values.
- **Secrets never in the scenario or the config.** A target config names where a secret is (an
  environment variable, or a file path outside the checkout and outside the scenario root), never
  the secret. Reports and logs never hold a secret value.

## Proposed changes to `specs/holdout-format.md`

### 1. Twin values from the target (amends CR-037 section 5 and choice 17)
The token table gains these rows. Each names a value the target supplies for the channel's twin:
on `local`, the compose twin's own values (Q-886); on `aws`, the target config's entry for the
channel's type.

| Token | Types | Value |
| --- | --- | --- |
| `{twin.host}`, `{twin.port}` | `sftp`, `ftp`, `ftps`, `s3` (as before); now also `smtp`, `imap`, `pop3` | Host and port at which the product reaches the twin. On `aws`, from the target config; when the config gives none, the bundle's own value (Q-520), as today. With a fault proxy active (local), the proxy. |
| `{twin.user}` | `sftp`, `ftp`, `ftps`, `smtp`, `imap`, `pop3` | The twin account's user name. |
| `{twin.hostKeys}` | `sftp` | The twin's host-key fingerprints. Allowed only as the whole value of `hostKeys`, which it replaces with a list. |
| `{twin.ca}` | `ftps`, `smtp`, `imap`, `pop3` | The PEM CA certificate that signs the twin's TLS certificate (a public value), for `caCertificate`. |
| `{twin.bucket}`, `{twin.region}` | `s3` | The twin bucket and its region. |
| `{twin.connectorId}` | `as2` (out) | The Transfer Family connector that sends to the AS2 partner twin. |
| `{twin.serverId}`, `{twin.agreementId}` | `as2` (in) | The server that receives from the partner twin, and the agreement the runner makes for this scenario's channel (section 3). |
| `{twin.password}` | `sftp`, `ftp`, `ftps`, `smtp`, `imap`, `pop3` | The twin account's password. Allowed only in `secrets` (below). |

Where tokens may appear:
- `channels.<code>.settings` and `prepare`, as before, with every token above but `{twin.password}`.
- **New:** `secrets.<channel code>.<field>`, whose value may be exactly `{twin.password}` and
  nothing else. Format 1 manifests may not use tokens in `secrets` (unknown-token rule, exit 2).

A token outside its row's types, or `{twin.password}` outside `secrets`, is an invalid scenario
(exit 2). A token the target has no value for fails the scenario's setup, before any tenant is
made, with `channel <code>: <token> has no value on target <target>`. The report never shows a
token's value.

### 2. Status faults on `aws` (amends CR-037 section 11 and decision point 5)
A `fault` step with `fault: channel`, `mode: status` (with `status`, and `times` or none for
always) or `mode: clear`, on an `http-out` channel, is available on `--target aws`: the runner sets
the behaviour of the staging HTTP twin on that channel's capture path, and clears it when the
scenario ends, pass or fail. Every other `fault` step, and `clock` and `housekeeping` steps, stay
local only and fail on `aws` with `step <n> (<do>): not available on target aws`. A status fault
on a channel whose `url` is not on the configured HTTP twin fails the step.

### 3. Twin rules on `aws` (amends CR-037 section 6)
The twin table gains, for `--target aws`:

| Type | Drop (inbound) | Outbound read |
| --- | --- | --- |
| `s3` | Put at `<prefix><name>` in the twin bucket of the target config, with the operator's AWS credentials. | Objects under the outbound key prefix of the twin bucket. |
| `as2` | The file is put in the twin's staging prefix and sent by the partner connector to the channel's server; before the first step the runner makes the agreement `{twin.agreementId}` that writes into the channel's inbox (REQ-CH-010), and deletes it when the scenario ends. | Files the partner twin's AS2 server stored under its received prefix for this scenario. |

On `aws`, a drop, read or clean-up on `s3` touches only keys under a prefix that contains the
scenario token, so scenarios never share or empty another's keys. Other rows keep their meaning;
the twins are those the target config names.

### 4. Running (new text)
- **Offline check.** `spur-holdout check --scenarios <path> [--set <id>] --target <local|aws>
  [--target-config <file>]` loads the scenarios and the config, and lists, one line per scenario
  the target cannot run, `<set>/<name>: <reason>`. It makes no network call, creates no tenant and
  runs nothing. The reasons are those `run` would fail the scenario's setup with. Exit code 0 when
  every scenario can run, 1 when one cannot, 2 for usage errors or an invalid scenario.
- **Clean-up on `aws`.** When a scenario ends, pass, fail or interrupted, the runner deactivates
  every channel of its tenant (`active: false`), clears its faults, deletes its agreements and twin
  keys, and revokes the tenant's API keys, the admin key last. A clean-up step that fails does not
  change the scenario's result; the report lists it by scenario name and what remained (Q-883).
- **Every target refuses before setup.** A scenario that needs something the target cannot offer
  fails before its tenant is made.

### 5. Target config (described for the scenario author, no manifest field)
The target config gives per twin type the values of section 1, plus, for secrets, a reference:
`{ "env": "<variable>" }` or `{ "file": "<absolute path>" }`. A literal secret in the config is
refused (exit 2). The file must be outside the runner's checkout and outside the scenario root.

### 6. Observations on `aws` (amends CR-037 section 13 and Q-867 point 3)
- `expect.runs`: read through the API's `runs`.
- `expect.channels`: `lastSuccess` from the channel's `lastSuccessAt`. `failures` and `errorCode`
  follow decision point 2.
- `expect.archives`: follows decision point 3.

### 7. Choices made (appended to the approved list)
19. Twin values come from the target; scenarios name them by token, and `secrets` may hold only
    `{twin.password}` as a token.
20. Status faults on `http-out` run on `aws`; other faults stay local.
21. On `aws`, each scenario's tenant is closed down when it ends: channels inactive, keys revoked.
22. `spur-holdout check` reports, by scenario name and reason only, what a target cannot run.

## Decision points for the spec owner

1. **Sections 1 to 7.** Approve the format text as written. Suggested: approve.

2. **Channel health through the API (frozen `apps/api/schema.graphql`).** `Channel` has
   `lastSuccessAt` but no consecutive failure count or latest error code, which the worker's
   channel state store keeps and `expect.channels` checks (`failures`, `errorCode`; REQ-CH-011).
   Options:
   (a) Add `consecutiveFailures: Int!` and `lastErrorCode: String` to `Channel`, resolved from the
   channel state store, in a product work package in `apps/api` planned on approval; WP-608g then
   reads them on `aws`.
   (b) No schema change: on `aws`, an `expect.channels` entry that gives `failures` or `errorCode`
   fails with `expect.channels failures: not available on target aws`; `lastSuccess` works.
   Suggested: (a), since a refused login on a pull channel (`CHANNEL_AUTH`, REQ-CH-005) is only
   visible through these fields.

3. **Archive copies on `aws`.** The API has no read of the archive prefix (REQ-CH-012). Options:
   (a) The runner reads the scenario tenant's archive prefix (`t/<tenantId>/archive/`) in the
   staging payload bucket with the operator's AWS credentials, read-only, through the `s3` channel
   client of `@spur/adapters-aws`, as the local target reads the local bucket. No contract change.
   (b) A new GraphQL query for archive copies (frozen schema), in a product work package.
   Suggested: (a). The operator already holds staging credentials for `create-tenant` (Q-698), and
   the read is limited to the scenario's own tenant prefix.

## Recorded decision (no format change)
Operator actions on `aws` (problem point 4): the action documents are the runner's own fixed
operations (`tools/holdout-runner/src/actions.ts`), not documents a scenario carries. CR-037
section 9's `action` step is the declarative step, unchanged. WP-608g adds those operations to
`tools/holdout-runner/persisted-documents.json`, which the staging API loads on non-prod
environments (WP-608c), and sends them by id on `aws`. This supersedes the decision on Q-867
point 2 that set D holds no `action` steps (spec owner, 2026-12-27). Q-882 asks which actions.

## Compatibility
- Format 1 and existing format 2 manifests keep their meaning. Tokens in bindings that resolve
  today keep their values on `local`.
- No product behaviour changes, except decision point 2 option (a) if chosen.
- The runner's persisted-document manifest grows, so the staging API must be deployed with the new
  manifest before set D (G6-08).

## Who applies it
The spec owner, by editing `specs/holdout-format.md` (or a planner on request). WP-608f implements
sections 1, 4 and 5; WP-608g sections 2, 3 (`s3`) and 6 and decision points 2 (the two schema
fields and their read) and 3; WP-608h sections 1 and 3 for `as2`.

## Alternatives
1. **Literal staging values in scenarios.** Rejected: secrets in the holdout repository, and a
   scenario that runs against one staging only.
2. **A separate fault kind for status answers.** Rejected: `fault` with `mode: status` already
   says it; only the target restriction changes.
3. **Scenario-carried GraphQL for actions.** Rejected: production-mode APIs accept persisted
   documents only (REQ-API-006).

## Decision
Approved by the spec owner on 2026-12-27.
- Decision point 1: sections 1 to 7 of the proposed changes are approved as written.
- Decision point 2: option (a). `Channel` in `apps/api/schema.graphql` gains exactly
  `consecutiveFailures: Int!` and `lastErrorCode: String`, resolved from the channel's health entry
  in the channel state store. The builder of the work package that needs them, WP-608g, applies this
  change exactly as written here; no other frozen-contract change is allowed by this decision.
- Decision point 3: option (a). On `--target aws`, archive copies are read with the operator's own
  AWS credentials, read-only, limited to the scenario tenant's archive prefix
  (`t/<tenantId>/archive/`). No new GraphQL query.
- Recorded decision confirmed: operator actions on `aws` run as the runner's own persisted
  documents, through CR-037 section 9's `action` step. This replaces the decision on Q-867 point 2.

## Amendment 1 (2026-12-27): s3 credential tokens

Status: approved by the spec owner on 2026-12-27; applied to `specs/holdout-format.md` on
2026-12-27. Implemented by WP-608i.
Spec refs: Q-704 (decided 2026-12-25); Q-884, Q-885, Q-891, Q-892; REQ-SEC-001, REQ-SEC-011;
REQ-CH-004, REQ-DB-006; section 1 above; WP-608f deliverables 1, 2 and 6; WP-608g deliverable 6;
`packages/channels/src/s3/settings.ts` (`S3_SECRET_FIELDS`: `accessKeyId`, `secretAccessKey`);
`docs/runbooks/g6-verification.md` G6-09.

### Problem
Q-704 decided that, under `aws`, an `s3` channel always uses its own credentials from the secret
store, and fails with `CHANNEL_AUTH` without them (the worker's `s3` adapter runs with
`requireCredentials`). Section 1 gives `s3` no token for those credentials, and Alternative 1
rejected literal staging values in scenarios. So a set D scenario with an `s3` channel binds the
twin bucket by token (WP-608g) but cannot give the channel its keys, and fails on staging with
`CHANNEL_AUTH`. The runner side works. Q-884's conservative reading, and G6-09 after WP-608g,
provision "a bucket policy for the staging worker role" on the twin bucket, which contradicts
Q-704: the worker role is never used for tenant channels and gets no S3 permission beyond the
deployment's own buckets.

### Changes to section 1 (token table and "Where tokens may appear")
The token table gains one row:

| Token | Types | Value |
| --- | --- | --- |
| `{twin.accessKeyId}`, `{twin.secretAccessKey}` | `s3` | The access key id and secret access key of the IAM principal limited to the twin bucket (below). Allowed only in `secrets` (below). |

"Where tokens may appear" gains one exception, in the form of Q-891's:
- In an `s3` channel, `secrets.<code>.accessKeyId` may be exactly `{twin.accessKeyId}`, and
  `secrets.<code>.secretAccessKey` exactly `{twin.secretAccessKey}`. Each token is allowed only as
  the whole value of the field of the same name, of an `s3` channel; nowhere else, not in
  `channels.<code>.settings` or `prepare`, not in another secret field, not mixed with text.
- An `s3` channel whose `secrets` use one of the two tokens uses both (the adapter refuses half a
  pair, `CONFIG_INVALID`).
- Every other rule of section 1 stands: format 1 manifests may not use tokens in `secrets`; a token
  outside its row's types, or outside the place the rule above allows, is an invalid scenario
  (exit 2); a token the target has no value for fails the scenario's setup before any tenant is
  made, with `channel <code>: <token> has no value on target <target>`; the report never shows a
  token's value.

Choice 19 reads: "Twin values come from the target; scenarios name them by token, and `secrets`
may hold only `{twin.password}` as a token, `{twin.user}` as the `username` of a mail channel
(Q-891), or `{twin.accessKeyId}` and `{twin.secretAccessKey}` as the fields of the same name of an
`s3` channel (Amendment 1)."

### Target config (amends section 5)
`twins.s3` gains two optional fields, `accessKeyId` and `secretAccessKey`, each a secret reference,
`{ "env": "<variable>" }` or `{ "file": "<absolute path>" }`, with WP-608f's rules (deliverables 1
and 2): a literal value is refused naming the field only (exit 2); the variable must be set and not
empty; the file must be outside the runner's checkout and outside the scenario root, a regular
file of at most 64 KiB, read as UTF-8 with one trailing newline removed; a failure names the field
and the variable name or "the file", never a value. Both fields are given or neither (exit 2,
naming the fields). The access key id is treated as a secret too, although AWS does not call it
one: it identifies the principal, and the runner never prints it.

```yaml
twins:
  s3:
    bucket: spur-staging-holdout-twin
    region: eu-west-1
    accessKeyId: { env: SPUR_HOLDOUT_S3_ACCESS_KEY_ID }
    secretAccessKey: { file: /home/operator/.spur/holdout-s3-secret }
```

The runner's own drops, reads and clean-up on the twin bucket keep using the operator's default
credential chain (section 3, unchanged). The two keys go only into the scenario channel's secrets.

### Scrubber coverage
Both resolved values are registered with the report scrubber (WP-608f deliverable 6) as soon as
they are resolved, so every symptom, clean-up line, usage error, printed report, JSON report,
stdout and stderr line holds `(secret)` in their place, including an S3 error text that quotes the
access key id (as S3's `InvalidAccessKeyId` answer does). As for every twin secret this is the
second guard: no code path is meant to put either value there.

### Production guard
- The existing guard stands: a config naming `spur-prod-` or `spur-production-` in the `twins.s3`
  bucket, or a `SPUR_ENV` other than the config's `env`, is refused (Q-690). The keys are allowed
  only in `twins.s3`, which needs that bucket.
- On `aws`, the keys go only into an `s3` channel bound to the twin bucket: WP-608g's setup rule
  already fails a channel bound to another bucket, naming the channel, and it now runs before the
  keys are resolved for that channel.
- On `aws`, the resolved access key id must not be a temporary one (`ASIA…`), which needs a
  session token an `s3` channel cannot store and is, in practice, the operator's own session; and
  it must not equal the operator's own `AWS_ACCESS_KEY_ID` when that variable is set. Either fails
  the scenario's setup before any tenant is made, naming the field only:
  `twins.s3.accessKeyId: must be the twin principal's key, not temporary or the operator's`. The
  operator's credentials, which reach the payload bucket's archive prefix and the migrate function
  (Q-884), never go into a tenant's secret store.
- `spur-holdout check` reports a reference that does not resolve (existence only, Q-885); it does
  not resolve the value, so it cannot apply the key id rules, which only `run` applies.

### Local target source
On `--target local`, which takes no config, `{twin.accessKeyId}` and `{twin.secretAccessKey}` of an
`s3` channel are the local S3 twin's test credentials: the compose stack's `SPUR_AWS_ACCESS_KEY_ID`
and `SPUR_AWS_SECRET_ACCESS_KEY`, with the dev-only defaults of `docker/compose.yaml`
(`devonlyaccesskey`, `dev-only-secret-key`), in `src/local/twin-defaults.ts` beside the other
compose values (Q-886). They are dev-only and public, and never printed either. The production
guard's key id rules apply on `aws` only.

### Q-884 and G6-09 corrected
Q-884's conservative reading said a human provisions "the twin bucket, its bucket policy for the
staging worker role". That part is replaced: the human provisions the twin bucket and an IAM user
whose only permission is on that bucket, and gives its access key to the operator, who names it in
the target config by reference. No bucket policy grants the worker role anything (Q-704); a policy
an earlier provisioning added is deleted. The rest of Q-884 (the `as2` partner side, the per-scenario
agreement, the operator's own permissions) stands.

The runbook step (G6-09 precondition, once per staging environment, by a person with IAM rights in
the staging account; the factory deploys nothing, Q-690):
1. The twin bucket `spur-staging-holdout-twin` (any name the production guard accepts), in the
   staging account, with Block Public Access on, default encryption SSE-S3 (so the twin principal
   needs no KMS key), and no bucket policy.
2. The IAM user `spur-staging-holdout-s3-twin`, tagged `spur:env=staging` and
   `spur:component=holdout`, with no console password and one inline policy and nothing else:
   `s3:ListBucket` on `arn:aws:s3:::<twin bucket>`, and `s3:GetObject`, `s3:PutObject` and
   `s3:DeleteObject` on `arn:aws:s3:::<twin bucket>/*`. No wildcard bucket, no other resource
   (REQ-SEC-011). These are the calls an `s3` channel makes: list and get to poll, put and copy to
   send (a copy is a get and a put), delete for `postAction` and temporary keys.
3. One access key for that user (`aws iam create-access-key`), handed to the operator out of band;
   the operator places the id and the secret in environment variables or files outside the
   checkout and names them in `twins.s3`.
4. After set D, the key is deactivated (`aws iam update-access-key --status Inactive`), because
   copies of it stay in the closed-down scenario tenants' secret stores; a later run makes a new key
   and deletes the old one.

Why an IAM user and not a role: a channel stores only an access key id and a secret access key
(`S3_SECRET_FIELDS`), with no session token, so the principal must have long-term keys. Assumed
roles per channel are the P7 item Q-704 names.

### Compatibility
Format 1 and existing format 2 manifests keep their meaning. No product change, no frozen contract.
The runner's persisted documents do not change, so G6-08 is unchanged.

### Alternatives
1. **Literal staging keys in scenarios.** Rejected again: secrets in the holdout repository
   (Alternative 1 above).
2. **The worker role with a bucket policy on the twin bucket** (Q-884 as first read). Rejected: it
   contradicts Q-704, and a tenant channel would act as the worker role.
3. **The runner injects keys into every `s3` channel without a token.** Rejected: hidden, and a
   scenario could not say which channel gets them; a token keeps the scenario explicit and checkable.

### Decision
Approved by the spec owner on 2026-12-27: add `{twin.accessKeyId}` and
`{twin.secretAccessKey}`, allowed only in an `s3` channel's secret fields, supplied from the target
config through `{ env }` or `{ file }` references under WP-608f's location and size rules, and on
the local target from the local S3 twin's test credentials, as written above.
