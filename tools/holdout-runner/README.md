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

## Memory and `--concurrency`

The runner does not detect a `--concurrency` the machine cannot hold. Measured on the WP-314k
integration test (Node 24, Linux x86-64, three runs), each running scenario costs about
**300 MB**: about 295 MB resident for its worker child process, and under 10 MB more in the
runner's process for its API instance (the first instance also loads the API's modules; the
runner was about 340 MB resident with them). An API instance starts in 0.2 to 1.2 s. With the
compose stack up, allow 300 MB per unit of `--concurrency` on top of the runner, for example about
2.5 GB for `--concurrency 8`.
