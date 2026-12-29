# Local stack

Docker Compose runs every backing service that Phase 0 to Phase 3 need (section 4, local runtime column). Everything here is for development only: every credential is a dev-only placeholder, and every host port is bound to `127.0.0.1`.

```sh
pnpm stack:up       # docker compose up -d (builds partner-simulator the first time)
pnpm stack:health   # waits until every service answers a protocol-level probe (120 s timeout)
pnpm stack:down     # stop and remove containers, keep volumes
pnpm stack:reset    # stop and remove containers and volumes (all local data)
```

Settings come from `docker/.env.example`. To change a port or a credential, copy it to `docker/.env` (git-ignored) and edit the copy; the defaults in `compose.yaml` equal the values in `.env.example`. Never put a real secret in either file.

The stack works with Docker, and with rootless Podman through its Docker-compatible socket (`DOCKER_HOST=unix://$XDG_RUNTIME_DIR/podman/podman.sock`).

## Services

| Service | Host port | Container port | Credentials source | Used by |
| --- | --- | --- | --- | --- |
| `postgres` | 5432 (`SPUR_POSTGRES_PORT`) | 5432 | `SPUR_POSTGRES_SUPERUSER_PASSWORD` (user `postgres`), `SPUR_DB_OWNER_PASSWORD` (`spur_owner`), `SPUR_DB_APP_PASSWORD` (`spur_app`), `SPUR_PARTNERDB_PASSWORD` (`partner`) | Configuration database (section 7); migrations and seed data (WP-005); API; the `partnerdb` twin of the `database` channel (WP-707) |
| `mysql` (profile `integration`) | 3306 (`SPUR_MYSQL_PORT`) | 3306 | `SPUR_MYSQL_ROOT_PASSWORD` (user `root`), `SPUR_MYSQL_PARTNERDB_PASSWORD` (`partner`) | MySQL twin of the `database` channel (WP-708): database `partnerdb` with the tables of `mysql/partnerdb/seed.sql`; not started by `pnpm stack:up` |
| `dynamodb-local` | 8000 (`SPUR_DYNAMODB_PORT`) | 8000 | `SPUR_AWS_ACCESS_KEY_ID`, `SPUR_AWS_SECRET_ACCESS_KEY` (any values are accepted; letters and digits only in the key id) | Tracking store (WP-010) |
| `opensearch` | 9200 (`SPUR_OPENSEARCH_PORT`) | 9200 | None: security plugin disabled for local use only | Search index (WP-011) |
| `s3` | 7070 (`SPUR_S3_PORT`) | 7070 | `SPUR_AWS_ACCESS_KEY_ID`, `SPUR_AWS_SECRET_ACCESS_KEY` (root user) | Object store: payloads, snapshots (WP-313) |
| `elasticmq` | 9324 (`SPUR_ELASTICMQ_PORT`) | 9324 | `SPUR_AWS_ACCESS_KEY_ID`, `SPUR_AWS_SECRET_ACCESS_KEY` (not checked) | Job queues (WP-313) |
| `mock-oauth2-server` | 8080 (`SPUR_OIDC_PORT`) | 8080 | Test users below; any client id and secret | Identity (OIDC) for the API and console |
| `mailpit` | 1025 (`SPUR_MAILPIT_SMTP_PORT`) | 1025 | None: accepts any SMTP login, only after STARTTLS | SMTP twin for the `smtp` channel: STARTTLS required, dev-only certificate (see [Mail twins](#mail-twins-tls)) |
| `mailpit` | 8025 (`SPUR_MAILPIT_UI_PORT`) | 8025 | None | Mailpit web UI and API |
| `greenmail` | 3993 (`SPUR_GREENMAIL_IMAPS_PORT`) | 3993 | `SPUR_GREENMAIL_USER`, `SPUR_GREENMAIL_PASSWORD` (mailbox `spur@spur.local`) | IMAPS twin for the `imap` channel (implicit TLS, dev-only certificate) |
| `greenmail` | 3995 (`SPUR_GREENMAIL_POP3S_PORT`) | 3995 | Same as IMAPS | POP3S twin for the `pop3` channel (implicit TLS, dev-only certificate) |
| `sftp` | 2222 (`SPUR_SFTP_PORT`) | 22 | `SPUR_SFTP_USER`, `SPUR_SFTP_PASSWORD`; writable folder `upload`; host keys in `sftp/dev-only-host-keys/` | SFTP twin (WP-403) |
| `ftp` | 2121 (`SPUR_FTP_PORT`) | 21 | `SPUR_FTP_USER`, `SPUR_FTP_PASSWORD`; plain FTP or explicit FTPS with a dev-only self-signed certificate | FTP and FTPS twin |
| `ftp` | 30000 (`SPUR_FTP_PASSIVE_PORT_MIN`) | 30000 | None | First FTP passive data port |
| `ftp` | 30009 (`SPUR_FTP_PASSIVE_PORT_MAX`) | 30009 | None | Last FTP passive data port; the whole range is published |
| `partner-simulator` | 4980 (`SPUR_PARTNER_SIMULATOR_PORT`) | 4980 | `SPUR_SFTP_USER`, `SPUR_SFTP_PASSWORD` (to the SFTP twin); `SPUR_SIM_HTTP_IN_API_KEY` (FlatFile Inc's http-in key) | Digital twin partners (WP-408): `GET /health`, `POST /runs`, FlatFile Inc's webhook `POST /webhooks/flatfile`; HTTP capture area `/capture/` read back at `/_captures` (WP-408b), answers set per path at `/_captures/behaviour` (WP-408c) |

`s3-init` is a one-shot container that creates the bucket `spur-local-payloads` and exits. `partner-simulator` is built from `tools/partner-simulator` (Q-013); see [Partner simulator](#partner-simulator).

## Bootstrap

- **postgres**: `postgres/init/10-spur-roles.sh` runs on first start (an empty volume). It creates the database `spur`, owned by `spur_owner`, and the application role `spur_app` with `NOBYPASSRLS` that does not own the database (REQ-DB-001). WP-005 grants privileges and runs migrations as `spur_owner`. `postgres/init/20-partnerdb.sh` then creates the `database` channel twin (WP-707): the database `partnerdb`, owned by its own role `partner`, never the configuration database's, with the tables of `postgres/partnerdb/seed.sql` (`orders_out` to read, `orders_in` to write). A channel on the twin uses host `127.0.0.1`, database `partnerdb`, user `partner` and `tls: false`. An existing volume does not get it: run `pnpm stack:reset` once.
- **elasticmq**: `elasticmq/elasticmq.conf` creates `spur-local-ingest`, `spur-local-process`, `spur-local-flush`, `spur-local-deliver`, `spur-local-large` (CR-044) and `spur-local-webhook` (CR-092), each with a `-dlq` queue and `maxReceiveCount` 5.
- **s3**: `s3-init` creates `spur-local-payloads` (a 409 on later starts means it already exists), then sets its CORS rule from `s3/cors.xml`: GET, HEAD and PUT from any origin, so the console can read presigned payload URLs in the browser (payload viewer, WP-842) and upload files. Dev only; the deployed bucket allows only the console origins.
- **mock-oauth2-server**: `mock-oauth2-server/config.json` defines the issuer `spur-local` (discovery at `http://127.0.0.1:8080/spur-local/.well-known/openid-configuration`). Interactive login is on; the fixed users below get fixed subjects. Roles are not token claims: they come from tenant membership, which WP-005 seed data assigns to these subjects (section 15).
- **sftp**: `sftp/install-host-keys.sh` installs the committed ed25519 and RSA host keys from `sftp/dev-only-host-keys/` at start, so clients can pin them (WP-403). They are dev-only keys; never use them anywhere else.
- DynamoDB tables (WP-010) and OpenSearch index templates (WP-011) are not created here.

### Test users (issuer `spur-local`)

- **Console (browser sign-in)**: on the mock login page, type the user's **subject** in the user field and leave the claims box empty. The authorization code exchange carries no username, so the server cannot pick the user's mapping; the subject you type becomes `sub`, and a `grant_type` mapping adds `aud` `spur-web` and `spur-api` (Q-119). Typing the username signs you in as a new user with no tenant.
- **Password grant** (scripts, `curl`): send the username below with any password; the per-user mapping sets the subject, email and name.

| Username | Subject | Role it is seeded with (WP-005) |
| --- | --- | --- |
| `admin@spur.local` | `00000000-0000-4000-8000-00000000a001` | Admin |
| `developer@spur.local` | `00000000-0000-4000-8000-00000000a002` | Developer |
| `operator@spur.local` | `00000000-0000-4000-8000-00000000a003` | Operator |
| `viewer@spur.local` | `00000000-0000-4000-8000-00000000a004` | Viewer |

## Partner simulator

`partner-simulator` runs the four section 17 personas over the twins, so complete partner flows run offline (WP-408). It is built from `tools/partner-simulator/Dockerfile` on a base image pinned by version and digest, and starts after `sftp` is healthy.

| Persona | Channel | Sends | Checks what comes back |
| --- | --- | --- | --- |
| `retailco` | SFTP twin: uploads to `upload/retailco/in`, reads `upload/retailco/out` | EDIFACT ORDERS D96A | INVOIC and a CONTRL for each interchange, by envelope sniff |
| `bigbox` | AS2 stub: drops into `inbox/bigbox-as2-in/`, reads `outbox/c-0000000000000b1b0/` | X12 850 | 855, 856, 810 and a 997 for each group, by ST01 and control numbers |
| `flatfile` | http-in at `SPUR_SIM_HTTP_IN_URL`; webhook `/webhooks/flatfile` | CSV orders | `202` with an artifact id, then a JSON confirmation per order |
| `chaos` | SFTP twin (`upload/chaos/in`, `upload/chaos/out`), partly through an in-process TCP fault proxy | Non-default separators, a duplicate file, a reused control number, late and rejecting CONTRLs | That each fault was produced |

```sh
pnpm sim                      # run every persona once in the running service; exit 1 on any mismatch
pnpm sim --persona retailco   # one persona; repeat --persona for several
pnpm sim --seed 1766300000    # reproduce a run: the same seed sends byte-identical files
pnpm sim --in-process         # run on the host instead (twins' host ports; stop the service: port 4980)
pnpm load --channel folder --folder /tmp/spur-load --rate 50 --duration 60   # load generator
```

The report names failures by persona, scenario and symptom only, never by payload content (section 17). Persona definitions are in `tools/partner-simulator/personas/`; sample documents for seed 1 are in `tools/partner-simulator/fixtures/`.

- **AS2 stub**: `SPUR_AS2_STUB_DIR` (default `docker/as2-stub/`, git-ignored) is bind-mounted at `/data/as2-stub`; the local worker reads the same variable (see "Channels the local worker serves").
- **SFTP host keys**: `SPUR_SIM_SFTP_HOST_KEYS` (comma-separated SHA-256 fingerprints) pins the twin's host keys; compose sets the dev-only pins, unset means the same pins, and a value with no fingerprint stops the simulator at startup. It never connects unpinned.
- **FlatFile Inc**: set `SPUR_SIM_HTTP_IN_URL` to its http-in channel on the host API, for example `http://host.docker.internal:4000/inbound/<tenant>/<channel>`, and its `http-out` channel to `http://127.0.0.1:4980/webhooks/flatfile`. Until it is set, FlatFile Inc reports `http-in unreachable`.
- **HTTP capture area** (WP-408b): the `http-out` twin for any partner URL. Point an `http-out` channel at `http://127.0.0.1:4980/capture/<any path>`; every `POST` or `PUT` under `/capture/` (any depth, any query) is recorded and answered `200` with `{ "received": true, "id": "<capture id>" }`. Bodies up to the 50 MB file cap are kept whole; a larger body gets `413` and is not recorded. Read back under `/_captures`, which the capture area cannot shadow:
  - `GET /_captures?prefix=<path prefix>&since=<ms>` lists captures under the prefix (default `/capture/`) received at or after `since`, oldest first: id, method, path, query, headers (names lower-cased), size, `receivedAt` and `answeredStatus`; `GET /_captures?path=<path>&since=<ms>` lists only the captures whose path is exactly `path` (WP-408d: `/capture/a` leaves out `/capture/ab` and `/capture/a/1`). Giving both `prefix` and `path` is a `400`;
  - `GET /_captures/<id>/body` returns the body bytes unchanged;
  - `DELETE /_captures?prefix=<path prefix>` removes the captures under the prefix and returns how many; `DELETE /_captures?path=<path>` removes only the captures on exactly that path and returns how many (WP-408d), so tests on `/capture/a` and `/capture/ab` can clean up independently.
  - `PUT /_captures/behaviour?prefix=<path prefix>` with `{ "status": <200..599>, "times": <n or null>, "delayMs": <0..300000>, "drop": <bool> }` sets how requests under the prefix (which must start with `/capture/`, default `/capture/`) are answered (WP-408c): wait `delayMs`, then close the connection without an answer (`drop`) or answer `status`, for the next `times` requests (`null`, the default, until deleted), then normally again. Every field is optional (`status` 200, `delayMs` 0, `drop` false). The longest matching prefix applies; at most 1000 behaviours are held (`409` past that). Requests under a behaviour are still captured, and the list shows each capture's `answeredStatus` (`200` normally, `null` when dropped), so a test can tell attempts from deliveries. Use it to test `http-out` retries, backoff, `CHANNEL_REJECTED` and `CHANNEL_UNREACHABLE` (REQ-CH-009). `status` must be a final answer, `200` to `599`; a `1xx` status is refused with `400` (Q-405). Matching is plain prefix matching on the path: `/capture/a` also matches `/capture/ab/1`, so end a prefix with `/` to mean one folder. `?path=<path>` instead of `?prefix=` sets a behaviour on that one exact path only (WP-717), so `/capture/a` then leaves `/capture/a/b` and `/capture/ab` alone; a behaviour on a request's exact path applies before any prefix. The holdout runner's `status` faults use `path`;
  - `GET /_captures/behaviour` lists the behaviours with the requests each still applies to; `DELETE /_captures/behaviour?prefix=<path prefix>` (or `?path=<path>`) ends the behaviour for exactly that prefix (or path) at once.

  The store is bounded by `SPUR_SIM_CAPTURE_MAX_COUNT` (default 1000) and `SPUR_SIM_CAPTURE_MAX_BYTES` (default 268435456, 256 MiB, counting bodies, paths, queries and headers); past either bound the oldest captures are dropped first, and a body larger than the byte bound gets `413`. Captures hold whatever was sent, including `Authorization` and other credential headers, and live only in the simulator's memory: they are lost on restart and never written to disk or logged. Use dev-only credentials against it.
- **Load generator** (`pnpm load --help`): N synthetic partners send files at a target rate, in `steady` or `burst` mode, through the folder, SFTP, http-in or S3 twin, deterministic per `--seed`. It reports files sent, achieved rate, errors and send-side p50, p95 and p99 latency (NFR-02, local only; staging load tests are WP-608). Its SFTP sessions pin the twin's host keys: `SPUR_LOAD_SFTP_HOST_KEYS` (comma-separated SHA-256 fingerprints) defaults to the dev-only keys in `docker/sftp/dev-only-host-keys/`, and a value with no fingerprint is refused.

## Mail twins (TLS)

The `smtp`, `imap` and `pop3` channels have no clear-text mode (REQ-SEC-004), so the mail twins serve only TLS on the host (WP-406b). Their certificate is signed by a dev-only CA committed in `mail-tls/` (see `mail-tls/README.md`), for the names `localhost`, `127.0.0.1`, `mailpit` and `greenmail`; compose mounts the folder read-only at `/spur-mail-tls`.

- **Mailpit** (`SPUR_MAILPIT_SMTP_PORT`, default 1025): STARTTLS is required; a `MAIL FROM` before STARTTLS gets `530 5.7.0 Must issue a STARTTLS command first`. Any username and password are accepted after STARTTLS. Sent mail shows in the web UI and the API on `SPUR_MAILPIT_UI_PORT`.
- **GreenMail** (`SPUR_GREENMAIL_IMAPS_PORT` 3993, `SPUR_GREENMAIL_POP3S_PORT` 3995): IMAPS and POP3S with implicit TLS, from the keystore `mail-tls/dev-only-server.p12`. The plain IMAP port 3143 runs inside the container for its health check only and is not published; plain POP3 does not run.
- **CA to trust**: paste the whole of `docker/mail-tls/dev-only-ca.pem` (`-----BEGIN CERTIFICATE-----` to `-----END CERTIFICATE-----`) as the channel's `caCertificate`. Connect to `localhost` or `127.0.0.1`.
- `stack:health` checks the STARTTLS upgrade and both TLS greetings against this CA.

Channel settings for the default ports (secrets: the GreenMail user and password from `.env.example`; Mailpit takes any):

```jsonc
// smtp (out)
{ "host": "127.0.0.1", "port": 1025, "security": "starttls", "caCertificate": "<dev-only-ca.pem>",
  "from": "edi@spur.local", "to": ["partner@spur.local"], "subject": "Spur {artifactId}" }
// imap (in)
{ "host": "127.0.0.1", "port": 3993, "security": "tls", "caCertificate": "<dev-only-ca.pem>" }
// pop3 (in)
{ "host": "127.0.0.1", "port": 3995, "security": "tls", "caCertificate": "<dev-only-ca.pem>" }
```

## Channels the local worker serves

The local worker (`pnpm dev`, `pnpm dev:lite`, `spur run`) registers every channel type that has a local twin (section 11, WP-310b):

| Type | In | Out | Local twin |
| --- | --- | --- | --- |
| `localdir` | folder watch, poll | yes | a folder on the host |
| `sftp` | poll | yes | `sftp` |
| `ftp`, `ftps` | poll | yes | `ftp` |
| `imap`, `pop3` | poll | | `greenmail` (TLS only, see "Mail twins (TLS)") |
| `smtp` | | yes | `mailpit` (STARTTLS required) |
| `http-in` | served by the API | | |
| `http-out` | | yes | any HTTP server, for example the partner simulator |
| `as2` | stub inbox watch, poll | yes, with a synthetic MDN | the AS2 folder stub |
| `s3` | inbox poll (`pnpm dev` only) | yes (`pnpm dev` only) | `s3` |

`ses-in` has no twin and is not registered (Q-339). Pull channels are polled on their channel's cron schedule.

The AS2 stub root is `SPUR_AS2_STUB_DIR`: absolute, or relative to the working directory (default `docker/as2-stub`). `pnpm dev` sets it to the checkout's `docker/as2-stub/`, and reads a relative value against `docker/`, as Compose does for the simulator's bind mount. The worker sends into `outbox/<connectorId>/` and records the synthetic MDN on the outbound file, and watches `inbox/<channelId>/` of each inbound `as2` channel. The worker does not create the root: when it is missing or not writable, the worker starts anyway, logs `worker.as2_stub_unavailable` once, and every `as2` send fails with `CONFIG_INVALID`.

## S3-compatible server (Q-012)

The object store is the [Versity S3 Gateway](https://github.com/versity/versitygw) (`versity/versitygw`), licensed **Apache-2.0**, on its POSIX backend. MinIO is not used (AGPL-3.0). It signs and checks AWS Signature Version 4, and supports presigned GET and PUT, ranged GET and user metadata; `stack:health` proves all four on every run. It can send bucket event notifications, but only to Kafka, NATS, RabbitMQ or a webhook, none of which runs in this stack, so the `s3` channel's local twin polls.

## Images

Every image has a pinned version tag, checked by a test in `tools/stack-health`. `atmoz/sftp` publishes no version tags, so it is pinned to the digest of its `alpine` tag (SPEC-Q-017). `partner-simulator` is built locally as `spur-local/partner-simulator`; its Dockerfile pins the `node` base image by version and digest, checked by a test in `tools/partner-simulator`. Dependabot proposes updates after a 7-day cooldown (CR-045).

## Reset

`pnpm stack:reset` removes the containers and the named volumes (`postgres-data`, `dynamodb-data`, `opensearch-data`, `s3-data`, `mailpit-data`, `sftp-data`, `ftp-data`), so the next `pnpm stack:up` runs every bootstrap step again. To reset one service, for example postgres: `docker compose -f docker/compose.yaml rm -sf postgres && docker volume rm spur-local_postgres-data`.
