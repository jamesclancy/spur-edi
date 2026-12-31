# @spur/holdout-runner

`spur-holdout` runs the holdout scenarios of `specs/holdout-format.md` from a folder outside this
repository and prints a pass-rate report per set (WP-314). Builders never read the scenarios.

```sh
pnpm stack:up                       # the compose services
pnpm --filter @spur/db migrate      # migrations, as for pnpm dev
pnpm turbo run build --filter=@spur/holdout-runner^...
SPUR_RUNTIME=local SPUR_DATABASE_URL=postgres://spur_app:...@127.0.0.1:5432/spur \
  node tools/holdout-runner/src/cli/spur-holdout.ts run --scenarios ~/spur-holdout --set A
```

## What the local target needs

The local target (`--target local`, the default) needs the compose stack and migrations, **not a
running `pnpm dev`**. The runner hosts the stack's processes itself, one set per scenario
(CR-037 section 4, WP-314k):

- its own job queues on ElasticMQ, `spur-holdout-<token>-<queue>` and their `-dlq`, where
  `<token>` is the scenario's `{scenario}` token;
- its own API instance, from `apps/api` as `pnpm dev` builds it, in the runner's process on a free
  loopback port; the scenario's GraphQL calls and `http-in` drops go there;
- its own worker, from `apps/worker` as `pnpm dev` builds it, in a child Node process
  (`src/local/worker-child.ts`) on the scenario's queues and tenant.

So a scenario's jobs reach only its own worker: never another scenario's, and never a `pnpm dev`
worker that happens to run on the default queues. When a scenario ends, its worker and API stop
and its queues are deleted, also when its setup failed and when the run is interrupted with
Ctrl-C: scenarios still starting are waited for and torn down, and no new scenario starts
(a second Ctrl-C exits at once, and may leave queues behind).

A scenario with `exclusive: true` (format 2) runs with no other scenario of the run at the same
time.

## The aws target (WP-608d)

`--target aws --target-config <file>` runs the scenarios against a deployed staging environment,
for Gate G6. Only a person with AWS credentials runs it (Q-690); no CI job does. The config file is
YAML or JSON and holds no secret: a twin password is only a reference to where it is (WP-608f):

```yaml
env: staging                                   # or test; the default is staging
apiUrl: https://api.staging.example.com/graphql
# inboundUrl: https://in.staging.example.com   # base of /inbound/...; default the apiUrl origin
migrate: { functionName: spur-staging-migrate, region: eu-west-1 }
runnerEmail: holdout-runner@example.com        # signed in once on staging
archives: { bucket: spur-staging-payload-123, region: eu-west-1 }   # expect.archives (WP-608g)
twins:
  sftp:
    host: sftp.twins.internal                  # where the product reaches it ({twin.host})
    port: 22                                   # {twin.port}; both default to the bundle's (Q-520)
    runnerHost: sftp.twins.example.com         # where this runner reaches it, when different (Q-881)
    runnerPort: 2222
    username: holdout                          # {twin.user}
    password: { env: SPUR_TWIN_SFTP_PASSWORD } # {twin.password}
    hostKeys: [SHA256:9PuOhIvr5IGXbGYxY9E8XP/VutZtzGFLqYZA6Qk92aM]   # {twin.hostKeys}
  ftp: { host: ftp.twins.internal, username: holdout, password: { file: /home/me/.spur/ftp } }
  ftps: { host: ftp.twins.internal, username: holdout, password: { file: /home/me/.spur/ftp },
          caCertificate: "-----BEGIN CERTIFICATE-----..." }            # {twin.ca}, a public value
  http: { url: https://twins.staging.example.com }   # http-in, http-out and status faults
  s3: { bucket: spur-staging-twin, region: eu-west-1 }   # {twin.bucket}, {twin.region}
  smtp: { apiUrl: https://mailpit.staging.example.com, host: mail.twins.internal, port: 587 }
  mailbox:                                     # imap and pop3 channels
    imaps: mail.staging.example.com:993        # where this runner reads the mailboxes
    host: mail.twins.internal
    port: 993                                  # {twin.port} of imap channels
    pop3Port: 995                              # {twin.port} of pop3 channels (Q-892)
    username: holdout
    password: { env: SPUR_TWIN_MAIL_PASSWORD }
  as2:                                         # the AS2 partner twin (WP-608h); ids only
    region: eu-west-1
    serverId: s-0123456789abcdef0              # Spur's server: {twin.serverId}
    partnerConnectorId: c-0123456789abcdef1    # partner twin to Spur (inbound drops)
    spurConnectorId: c-0123456789abcdef2       # Spur to the partner twin: {twin.connectorId}
    localProfileId: p-0123456789abcdef3        # the profiles of each scenario agreement
    partnerProfileId: p-0123456789abcdef4
    accessRoleArn: arn:aws:iam::123456789012:role/spur-staging-transfer-access
    inboxBucket: spur-staging-payload-123      # holds t/<tenantId>/inbox/<channelId>/
    dropBucket: spur-staging-as2-twin          # what the partner connector sends
    dropPrefix: drop/
    receivedBucket: spur-staging-as2-twin      # what the partner twin's AS2 server stores
    receivedPrefix: received/
```

A secret reference is exactly `{ env: <NAME> }` or `{ file: <absolute path> }`; a literal value,
a relative path or any other secret-named key is refused (exit 2) naming the field only. The
variable must be set and not empty; the file must lie outside this checkout and outside the
scenario root, be a regular file of at most 64 KiB, and is read as UTF-8 without one trailing
newline. A secret is read only when a scenario needs it, held in memory for the run, and replaced
with `(secret)` wherever it could reach the report, stdout or stderr, with every API key.

Scenarios name these values by token (CR-065 section 1), so one scenario runs unchanged on both
targets:

| Token | Types | Where it may stand |
| --- | --- | --- |
| `{twin.host}`, `{twin.port}` | `sftp`, `ftp`, `ftps`, `smtp`, `imap`, `pop3`, `s3` | `channels.<code>.settings` |
| `{twin.user}` | `sftp`, `ftp`, `ftps`, `smtp`, `imap`, `pop3` | settings; for mail types, whose user name is a secret field, exactly as `secrets.<code>.username` (Q-891) |
| `{twin.hostKeys}` | `sftp` | the whole value of `settings.hostKeys`, which becomes a list |
| `{twin.ca}` | `ftps`, `smtp`, `imap`, `pop3` | `settings.caCertificate` |
| `{twin.bucket}`, `{twin.region}` | `s3` | `settings.bucket`, `settings.region`; on local the bundle's own (WP-608g) |
| `{twin.connectorId}` | `as2` (out) | `settings.connectorId`; on local the bundle's own (WP-608h) |
| `{twin.serverId}`, `{twin.agreementId}` | `as2` (in) | `settings.serverId`, `settings.agreementId`; the agreement is made for the scenario; on local the bundle's own |
| `{twin.password}` | `sftp`, `ftp`, `ftps`, `smtp`, `imap`, `pop3` | only as the whole value of a `secrets.<code>.<field>` |

On `--target local` they take the compose stack's values (`src/local/twin-defaults.ts`, Q-886):
`SPUR_SFTP_USER`/`SPUR_SFTP_PASSWORD`, `SPUR_FTP_USER`/`SPUR_FTP_PASSWORD`,
`SPUR_GREENMAIL_USER`/`SPUR_GREENMAIL_PASSWORD` with their compose defaults, the fingerprints of
`docker/sftp/dev-only-host-keys`, the CA of `docker/mail-tls`, and for `ftps` the PEM file
`SPUR_HOLDOUT_FTPS_CA_FILE` names, since the compose FTP twin makes its own certificate (Q-892);
a file that is not one PEM certificate of at most 64 KiB gives no value.
Host and port stay the bundle's. A token the target has no value for fails the scenario before its
tenant is made: `channel <code>: <token> has no value on target <target>`.

Never production (Q-690): as WP-608's load generator does, a config naming `spur-prod-` or
`spur-production-` in the migrate function, in any URL or twin host, in the `archives`, `twins.s3`
or `twins.as2` buckets, or in the `twins.as2` access role is refused. The function
must be a `spur-<env>-` one, and a set `SPUR_ENV` must equal `env`.

For each scenario the runner invokes `create-tenant` on the migrate function once, with the
operator's AWS credentials (the default chain, one attempt), a new slug, the runner user's email
and a key name (Q-698). Only that first call on a new tenant makes a key (Q-833), so an answer
without a key fails the scenario's setup and is never retried. The key stays in memory: it is
never printed, logged or written to the report. The bundle is imported and channels are bound
through GraphQL with that key, artifacts are read through `artifacts`, `artifact` and `trace`
only, and keys for roles below admin are made by the admin with `createApiKey` when an `action`
step needs one. Every operation the runner sends, the seven operator actions of `action` steps and
their lookups included (Q-882, CR-065's recorded decision), is a persisted document listed in
`persisted-documents.json` (`pnpm --filter @spur/holdout-runner manifest:update` rewrites it) and
goes by id only; a document outside it is refused before any request. The staging API loads that
manifest when the environment is not prod (Q-867, WP-608c), so it must be deployed with the
current manifest before set D (G6-08).

What else runs on this target (WP-608g, CR-065 sections 2, 3 and 6):

- **Status faults.** A `fault` step with `fault: channel` and `mode: status` (or `clear`) on an
  `http-out` channel sets the HTTP twin's answer on that channel's exact capture path only
  (`twins.http`; a channel on a longer path is not faulted, WP-717), always or for the next `times`
  requests; every status fault ends with the scenario, pass or fail, before the clean-up. A channel
  whose `url` is not on that twin fails the step. The twin's partner simulator must include WP-717
  (`?path=` behaviours); an older one answers `400` and the step fails saying so.
- **`expect.runs`** through `runs`, from one day before the scenario start; **`expect.channels`**
  through `lastSuccessAt`, `consecutiveFailures` and `lastErrorCode` of `channels`.
- **`expect.archives`** reads `t/<tenantId>/archive/<channelId>/` of the scenario's own tenant in
  the `archives` bucket with the operator's credentials, read-only; any other key is refused before
  S3 is asked. Without `archives` in the config, a scenario that reads archives cannot run.
- **The `s3` twin** in the `twins.s3` bucket, signed with the operator's default credential chain
  (no endpoint). A channel bound to another bucket, or whose key prefix (or a folder) lacks the
  scenario token, fails the setup naming the channel, so scenarios never share or empty another's
  keys: bind it as `prefix: '{scenario}/in/'`. Staging's `s3` adapter requires the channel's own
  credentials (Q-704): see "s3 channel keys" below.
- **The `as2` twin** (WP-608h, CR-065 section 3) in Transfer Family, with `twins.as2`. Before the
  bindings, the runner makes an agreement on Spur's server (`{twin.agreementId}`) between the two
  profiles, whose base directory is the inbound channel's own inbox
  `/<inboxBucket>/t/<tenantId>/inbox/<channelId>` and whose description is
  `spur-holdout <scenario token>`. A drop is put at `<dropPrefix><scenario token>/<name>` in the
  drop bucket and sent by the partner connector. An outbound read lists the files directly under
  `<receivedPrefix>` that were not there when the scenario prepared, never `.mdn` files, the stub's
  `manifest.json` or temporary names (SPEC-Q-907). When the scenario ends the agreement, the
  scenario's drop keys and its received files are deleted; an agreement that cannot be deleted
  after two tries is a clean-up line. Spur's server routes an inbound message by its profile pair,
  so scenarios with an inbound `as2` channel hold the agreement one at a time, and scenarios with
  an outbound `as2` channel take turns on the received prefix; one scenario may have one inbound
  `as2` channel. MDN faults stay local only (CR-065 section 2).

Tenant settings, the other faults, `clock` and `housekeeping` steps, console journeys, the
`localdir` twin and, without `twins.as2`, the `as2` twin are not available on this target: a scenario that needs one fails before
its tenant is made, with a reason naming it. The offline proof is `test/aws-target.int.test.ts`,
against the local API (a second instance in production mode for WP-608g).

**s3 channel keys (CR-065 Amendment 1, WP-608i).** An `s3` channel gets the keys of the IAM
principal limited to the twin bucket by token, as the whole value of its secret fields of the same
name, both or neither:

```json
"secrets": {
  "s3-in": { "accessKeyId": "{twin.accessKeyId}", "secretAccessKey": "{twin.secretAccessKey}" }
}
```

Either token anywhere else (`settings`, `prepare`, another field, mixed with text, a channel of
another type, format 1 `secrets`) makes the scenario invalid (exit 2). On `aws` the values come
from `twins.s3`, each a reference under the rules of `password` (an environment variable, or an
absolute path outside the checkout and the scenario root, at most 64 KiB); both are given or
neither, and a literal value is refused naming the field only:

```yaml
twins:
  s3:
    bucket: spur-staging-holdout-twin
    region: eu-west-1
    accessKeyId: { env: SPUR_HOLDOUT_S3_ACCESS_KEY_ID }
    secretAccessKey: { file: /home/operator/.spur/holdout-s3-secret }
```

The runner resolves them for a scenario only after the `s3` twin's bucket rule has passed for the
channel, and before its tenant is made. A key id that starts with `ASIA` (temporary: a channel
cannot store a session token) or equals the runner's own `AWS_ACCESS_KEY_ID` fails the setup with
`twins.s3.accessKeyId: must be the twin principal's key, not temporary or the operator's`.
`spur-holdout check` checks only that the references resolve. On `--target local` the tokens are
the local S3 server's test keys, `SPUR_AWS_ACCESS_KEY_ID` and `SPUR_AWS_SECRET_ACCESS_KEY` with the
dev-only defaults of `docker/compose.yaml`. Neither value is ever printed; the access key id is
treated as a secret too. The runner's own drops, reads and clean-up on the twin bucket keep the
operator's credential chain.

**Operator permissions (Q-884, as corrected by CR-065 Amendment 1).** Beyond
`lambda:InvokeFunction` on the migrate function: for the `s3` twin, `s3:GetObject`,
`s3:PutObject`, `s3:DeleteObject` and `s3:ListBucket` on the twin bucket; for archives,
`s3:GetObject`, `s3:ListBucket` and `kms:Decrypt` on the payload bucket's archive prefix; for the
`as2` twin, `s3:PutObject` and `s3:DeleteObject` on `<dropBucket>/<dropPrefix>*`, `s3:GetObject`
and `s3:DeleteObject` on `<receivedBucket>/<receivedPrefix>*`, `s3:ListBucket` on both buckets with
an `s3:prefix` condition on those prefixes, `transfer:StartFileTransfer` on the partner connector,
and `transfer:CreateAgreement`, `transfer:DeleteAgreement` on Spur's server with `iam:PassRole` for
the inbox access role under the condition `iam:PassedToService = transfer.amazonaws.com`. IAM
cannot limit an agreement's base directory, so these rights let the operator point an agreement
anywhere the inbox access role can write, every tenant's inbox included; the runner itself only
ever builds the scenario tenant's own channel inbox, but the role is trusted with that reach
(Q-884). Once per environment a person provisions the twin bucket (no bucket policy: the staging
worker role gets nothing on it, Q-704) and the IAM user `spur-staging-holdout-s3-twin`, whose one
inline policy allows `s3:ListBucket` on the bucket and `s3:GetObject`, `s3:PutObject` and
`s3:DeleteObject` on its objects, and hands its access key to the operator out of band (G6-09; the
key is deactivated after set D); and the `as2` partner side (profiles and certificates, both
connectors, the partner AS2 server with its one agreement storing under the received prefix, the
drop bucket the partner connector may read). The runner deploys nothing (Q-690, Q-884).

**Clean-up.** When a scenario ends, passed, failed, failed at setup or interrupted with Ctrl-C,
the runner closes its tenant down: every channel is set `active: false` with `upsertChannel`, so
staging's worker stops polling it, the twins are emptied, and every API key of the tenant is
revoked, role keys first and the admin key last. Each call is tried twice. A step that still fails
does not change the scenario's result or the exit code; the report gains a clean-up section and a
JSON `cleanup` list, one line per scenario, `<set>/<name>: clean-up incomplete: <what remained>`
(counts and kinds only, Q-883). What stays for G6-09 is the empty `holdout-*` tenants, the runner
user, and whatever those lines list.

**Bounds (WP-608j).** Every API request, its body included, ends within 30 s (`requestTimeoutMs`,
a target option, not a manifest field) or fails as `<operation> failed (TIMEOUT after 30 s)`.
Every twin call ends within 60 s (`operationMs` of the driver) or fails as `channel <code>: the
<type> twin did not answer <step> within 60 s`, and closing a driver takes at most 5 s. When a
scenario's session closes, or Ctrl-C closes the target, each read still pending fails at once as
`<read> failed (SESSION_CLOSED)` and the scenario's pauses and waits end; the clean-up keeps its
own client, bounded by the request timeout only, so an interrupt still closes the tenant down. A
read still pending when the time budget has passed is waited for one request bound more at most.

**`spur-holdout check`.** `spur-holdout check --scenarios <path> [--set <id>] --target <local|aws>
[--target-config <file>]` loads the scenarios and the config and prints, without running
anything, one line per scenario the target cannot run, `<set>/<name>: <reason>[; <reason>]`, then
a count line. The reasons are the ones `run` fails the setup with, from the same code
(`src/capabilities.ts`): features this build lacks, steps and expectations the target does not
offer, channel types without a twin, tokens without a value, and secret references that do not
resolve (the variable is unset, the file is missing, unreadable or in the wrong place). It makes no
network or AWS call and creates no tenant, so it cannot see what only a run shows: a twin that
refuses the login, a host that does not answer, or a staging API that does not trust a document
(Q-885). Exit 0 when every scenario can run, 1 when one cannot, 2 for usage errors or an invalid
scenario.

## Clock and housekeeping steps (WP-314o)

Each scenario's API and worker run on a clock of their own: the system time plus the scenario's
advance (`src/clock.ts`). A `clock` step adds its `advanceSeconds` (more than 0, at most 30 days)
and never moves time back. The worker child gets the new offset over IPC, and starts with it after
a restart. A queue send with `delaySeconds` is held in the runner's process until the scenario
clock reaches its due time, then sent without delay. Real time passing sends it as the queue delay
would, and a `clock` step sends every held send it passes, no sooner than 5 seconds after the hold.
Held sends survive a worker kill. A `housekeeping` step runs the worker's 15-minute pass now and
waits for it. The worker's sweeps see only the scenario's tenant (Q-605). On `--target aws`
both steps fail with `step <n> (<do>): not available on target aws`.

Environment: `SPUR_RUNTIME=local`, `SPUR_DATABASE_URL` (as `spur_app`), and the adapter variables
of the local stack (`SPUR_S3_*`, `SPUR_SQS_ENDPOINT`, `SPUR_DYNAMODB_*`, `SPUR_OPENSEARCH_URL`,
`SPUR_SECRETS_FILE`), whose defaults match `docker/compose.yaml`, and `SPUR_AS2_STUB_DIR`, the AS2
folder stub (default `docker/as2-stub`, resolved against the current folder, so run from the
repository root or set it). The runner refuses to start unless it is a writable folder, and passes
the resolved folder to each scenario's worker. The `s3` twin signs with the stack's `SPUR_AWS_*`
credentials and needs each `s3` channel to name the local S3 server in its `endpoint` setting. `SPUR_SQS_*_URL` are set per
scenario by the runner. `SPUR_HOLDOUT_API_URL` is no longer read and is ignored. The runner
deletes queues with unsigned SQS calls (Q-420), so `SPUR_SQS_ENDPOINT` must be the local ElasticMQ:
a loopback address, `localhost` or a compose service name. Any other endpoint, AWS above all, is
a usage error.

The mail twins (WP-314e): `SPUR_HOLDOUT_MAILPIT_API_URL` (default `http://127.0.0.1:8025`) is
where the runner reads what `smtp` channels sent; it must be `https`, or `http` on a loopback
address, `localhost` or a compose service name (Q-495). `SPUR_HOLDOUT_GREENMAIL_IMAPS` (default
`127.0.0.1:3993`) is the IMAPS endpoint of the GreenMail behind `pop3` channels, since their
settings name only the POP3S port. Drops into `imap` and `pop3` channels go over IMAP with TLS 1.2
or later, checked against the channel's `caCertificate`, as the channel's user.

Worker warnings and errors go to stderr as JSON lines; the report goes to stdout.

## HTTP twins (`http-in`, `http-out`)

`http-in` drops go to the scenario's own API instance: `POST /inbound/<tenantId>/<channelId>?filename=<name>`
with the bytes as the body, authenticated as the partner would be from the manifest's `secrets`
for the channel: `apiKey` in `X-Spur-Api-Key` (`auth: apiKey`), or `hmacKey` for a signature over
`<timestamp>.<raw body>` in `X-Spur-Timestamp` and `X-Spur-Signature`, made just before the
request (`auth: hmac`, Q-052). The `Content-Type` is the channel's first `allowedContentTypes`
entry, else `application/octet-stream` (Q-490). Anything but `202` fails the drop with
`http-in drop on channel <code> answered <status>`; the key, signature and body are never printed.

A format 2 `drop` step on an `http-in` channel may give `http` (CR-037 section 8, WP-314i):
`auth` (`secret` by default; `none` sends no credentials; `wrong` sends a key, or a signature made
with a key, that cannot match), `headers` (added after the default `Content-Type`, names compared
case-insensitively; the authentication headers are refused when the manifest loads),
`idempotencyKey` (sent as `Idempotency-Key`), `expectStatus` (default `202`; any other answer fails
the step with `step <n> (drop): http-in answered <status>, expected <status>`) and `sameArtifactAs`
(the `id` of an earlier drop step whose answer's `artifactId` this one must equal). `http` on any
other channel type fails the step. The answer's `artifactId` is kept under the step's `id` for a
`capture` step with `from.drop`; it is never printed. A later `match` may name that artifact as
`"id": "{{capture:<name>}}"`; a literal `id` is refused at load (Q-550).

`http-out` channels must send to the partner simulator's HTTP twin (WP-408b), whose base URL is
`SPUR_HOLDOUT_HTTP_TWIN_URL` (default `http://127.0.0.1:4980`, the compose `partner-simulator`):
an https URL, or plain http only on a loopback address, `localhost` or a compose service name
(as for the mail twins, Q-495), with no credentials, query or fragment.
The channel's `url` must have the same origin (scheme, host and port as written: `localhost` is
not `127.0.0.1`) and a path under `<base path>/capture/`; otherwise the scenario's setup fails with
`channel <code>: url is not on the HTTP twin`. The runner reads the requests captured on exactly
that path through `/_captures`, oldest first, bodies unchanged, and names each one:

1. its `filename` query parameter, else
2. the file name of its `Content-Disposition` header (`filename*` before `filename`), else
3. its position among the path's captures: `1`, `2`, ...

This is the format 2 rule of CR-037 section 6; format 1 uses it too (Q-336 point 3). A scenario
starts only when its path holds no captures, and the runner deletes the captures on the path
when the scenario ends. Reads and that delete take the exact path only (`DELETE /_captures?path=`),
so a scenario on `/capture/a` never touches the captures of one on `/capture/ab`.

An `expect.outbound` entry may give `http` (format 2): `method` (`POST` or `PUT`) and `headers`
(header name to glob, names compared case-insensitively) are checked against the captured request.
A file that fails them is named with the method or the header name, never a header value.

An `expect.outbound` entry's `grammar` key resolves against the scenario's bundle first, then the
shared packs of `@spur/grammar-packs` (the samples and the invented CONTRL test grammar). A
UN/EDIFACT directory message type such as `edifact/INVOIC_D96A/1` comes from a directory pack,
which Spur does not ship
(Q-1095): generate it with `tools/edifact-importer` from your own UNECE download, into
`packages/grammar-packs/edifact/D96A/` or under `$SPUR_EDIFACT_PACKS/D96A/` (see that tool's
README). Without one, such a key is reported as missing.

## Set E: webhooks and `sync` steps (CR-093, WP-837)

Set E (format 2 only, Gate G7: 100% critical, 95% overall) adds three things:

- `webhooks`: before the first step the runner makes each subscription as the scenario's admin
  (`upsertWebhookSubscription`, `partnerCodes` turned into partner ids), points it with
  `setWebhookUrl` at the scenario's own path on the partner simulator's event webhook receiver
  (`<twin>/event-webhooks/<scenario>/<n>`, the `SPUR_HOLDOUT_HTTP_TWIN_URL` simulator locally, the
  config's `twins.http` on `aws`), and keeps the secret from `rotateWebhookSecret` in memory only.
  The subscriptions are deleted when the scenario ends, pass or fail, and the receiver's requests
  for the scenario are dropped. A target without a webhook twin refuses the scenario before setup.
- `expect.webhooks`: every request the receiver got must verify with its subscription's secret
  (Q-962: a `v1=` HMAC-SHA256 of `<id>.<timestamp>.<body>`, the timestamp within 5 minutes of
  receipt, Q-1101). One that does not fails the scenario at once, naming the subscription and the
  event types only. The verified events are counted once each by event id; `filename` matches
  through the artifact the event names. The local stack derives no document events yet (Q-1099).
- `sync` steps call `POST /sync/{tenant}/validate` or `.../translate` with the role's key
  (default `developer`), compare the status (default 200), the issue codes as a multiset (Q-1100)
  and the outputs with the format 1 compare rules. Symptoms name the step, endpoint, status and
  codes only.

## Set E: `mcp` steps and `tenantSettings` (CR-093 section 5, WP-837b)

An `mcp` step makes the runner a scripted MCP client, with no assistant. For each step it starts
the stdio server `spur-mcp` (`node apps/mcp/src/bin.ts`, so run `pnpm turbo run codegen
--filter=@spur/mcp` once after a checkout) with only `SPUR_API_URL` (the scenario's API) and
`SPUR_API_KEY` in its environment. The key is one of the step's role (default `operator`), made as
the scenario's admin with `createApiKey` the first time a step needs that role and revoked when
the scenario ends, pass, fail or server crash (a revoke that fails is listed as clean-up). The
scenario's API loads the server's persisted-document manifest (`SPUR_MCP_PERSISTED_DOCUMENTS`,
default `apps/mcp/persisted-documents.json`).

The client initialises with protocol version 2025-11-25, declares form elicitation only when
`elicitation` is `accept` or `decline` (default `unsupported`), lists the tools and calls the
step's tool once with `arguments` (capture tokens replaced in every string). An accepted
elicitation ticks every box of the form and keeps the other fields' defaults; a declined one is
declined. Then:

- the error code: a tool the server does not list for the key's role or tenant is the role
  refusal, `FORBIDDEN`, and is not called; a tool error's code is the first word of its text; a
  JSON-RPC error is named by its code (`INVALID_PARAMS`, ...) (Q-1106). An error fails the step
  unless `expect.error` names it or `expect` holds `noPayload` only;
- `expect.fields`: each path is a node path with an optional `:<key>` into the JSON of the result's
  data block (`runId`, `run:status`, `documents[1]:id`); the value must be the one scalar there,
  numbers, booleans and null as text, after capture substitution;
- `expect.noPayload`: no `tree`, `content`, `downloadUrl` or other payload key anywhere in the data;
- the audit: the `mcp.tool_call` entries written during the step, read through `auditEvents`,
  continuation rows aside (Q-977). A successful call has exactly one, for the step's tool; a call
  that ended in an error at most one, since the server refuses some calls before any API request
  (Q-1107).

`tenantSettings.mcpPayloadAccess` is set with `setTenantMcpPayloadAccess` before the first step.
`transport: "http"` needs the hosted MCP server, which no target turns on yet: such a scenario
fails at load with exit 2, for `run` and `check` (Q-1105). Symptoms name the step, the tool, codes,
the manifest's own field paths and counts: never a result, an argument, an error message or audit
content; the server's stderr is dropped.

## Console journeys (`console` steps)

A `console` step (CR-037 section 10, WP-314m) walks the web console in headless Chromium
(Playwright, from the workspace's browser install; `PLAYWRIGHT_CHROMIUM_EXECUTABLE` picks another
binary). It needs:

- the web app built: `pnpm turbo run build --filter=@spur/holdout-runner^...` builds `apps/web`
  with the rest, since `@spur/web` is a dependency of the runner;
- the compose stack's `mock-oauth2-server`, at `SPUR_OIDC_ISSUER` (default
  `http://localhost:8080/spur-local`), which the scenario's API also verifies tokens with;
- the development seed's users (`pnpm --filter @spur/db seed`): each scenario tenant makes the
  seeded `developer@`, `operator@` and `viewer@spur.local` members with their role (WP-314l), and
  `as` picks whom the journey signs in as (default `admin@spur.local`).

For a scenario with `console` steps the runner starts a console server of its own at the first
journey: `next start` of the built app on a free loopback port, with `SPUR_API_URL` set to the
scenario's API instance, `OIDC_ISSUER` from `SPUR_OIDC_ISSUER`, and a fresh `SESSION_SECRET`. It
stops with the scenario. The scenario's API instance loads the web build's persisted-document
manifest (`SPUR_PERSISTED_DOCUMENTS`, the build's `src/gql/persisted-documents.json` unless the
environment names manifests), since the built console sends document ids only. One browser serves
the run; each journey gets a fresh context, in the step's `theme` (the `prefers-color-scheme` the
console honours), and signs in through the stack's OIDC flow.

Elements are found by role and accessible name, or by label, only. Each item waits up to 10 s.
`input: keyboard` reaches a `click` target with `Tab` and `Shift+Tab` only and activates it with
`Enter` (`Space` for checkboxes, radios and switches). `audit` runs axe with the WCAG 2.0, 2.1 and
2.2 A and AA tags; a `serious` or `critical` violation fails the item, named by rule id and node
count. `goto item` finds partners, channels, routes, mappings and code lists by code, grammars by
`<editype>/<messageType>/<version>` and translation rules by their bundle key (Q-580). Symptoms
name the step, the item number and kind, and the role and name or label looked for; never page
text, field values, URLs or accessibility node details.

A console server adds about one `next start` process per running scenario with console steps.

## Faults (`fault` steps; on `aws` status faults only)

`fault` steps (CR-037 section 11, WP-314n) reach only the scenario's own stack and twins, and every
fault ends when the scenario ends, whether it passed or not. On `--target aws` a fault step fails
with `step <n> (fault): not available on target aws`.

- `fault: worker`, `state: stopped` kills the scenario's worker child process with `SIGKILL`, as a
  crash would: jobs in flight are neither finished nor released, and their leases expire (section
  8). Artifact reads go through the scenario's API instance meanwhile. `state: running` starts a
  new worker child for the tenant on the same queues. Both are idempotent.
- `down`, `slow` and `cut` go through a TCP fault proxy that the runner starts for each faulted
  channel on a free loopback port, in front of the twin the bundle names. The scenario binds the
  channel's `host` and `port` (or the `s3` `endpoint`) to `{twin.host}` and `{twin.port}`; the
  product then reaches the twin through the proxy, while the runner's own drops and reads still
  go to the twin, so a fault never stops them. `down` resets new connections and drops open ones;
  `slow` adds `latencyMs` to every chunk both ways, with an optional `bytesPerSecond` cap; `cut`
  drops each connection once `afterBytes` bytes have passed it; `clear` lets everything through.
  Offered for `sftp` and `s3`; on `ftp`, `ftps`, `smtp`, `imap` and `pop3` a channel fault is an
  invalid scenario with the reason (Q-591), and `localdir` has none.
- `status` on an `http-out` channel sets a WP-408c behaviour on exactly the channel's path of the
  HTTP twin, never on longer paths below it (WP-717) (`times` requests, or all until `clear`). Requests the twin answered with anything but `2xx` are
  attempts, not outbound files: the runner reads only the deliveries.
- `mdn` on an outbound `as2` channel sets the MDN the AS2 stub reports for the next sends of its
  connector, in the scenario's worker only (Q-590), kept across a worker restart.

A channel fault that does not fit its channel (not bound through the proxy, `status` off
`http-out`, `mdn` off an outbound `as2` channel) is refused when the scenario loads (exit 2).

## Memory and `--concurrency`

The runner does not detect a `--concurrency` the machine cannot hold. Measured on the WP-314k
integration test (Node 24, Linux x86-64, three runs), each running scenario costs about
**300 MB**: about 295 MB resident for its worker child process, and under 10 MB more in the
runner's process for its API instance (the first instance also loads the API's modules; the
runner was about 340 MB resident with them). An API instance starts in 0.2 to 1.2 s. With the
compose stack up, allow 300 MB per unit of `--concurrency` on top of the runner, for example about
2.5 GB for `--concurrency 8`.
