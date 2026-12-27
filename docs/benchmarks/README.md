# Benchmarks

- `codecs.md`, `scripts.md`: the codec and script benchmarks (`tools/codec-bench`, `tools/script-bench`).
- `load-<env>-<date>.md`: NFR load test reports written by `spur-load report` (WP-608).

## NFR load tests (WP-608)

The harness for NFR-01 to NFR-06 and NFR-11 is the in-repo TypeScript load generator,
`tools/load-generator` (`pnpm load`). Sections 5 and 17 name k6; the spec owner decided against it
(AGPL), so the load generator takes its place (Q-844). It uses Node's built-in fetch and timers.

| NFR | Test | Command |
| --- | --- | --- |
| NFR-01 sustained throughput | constant-rate `http-in` intake, 116 files a second for 24 h | `spur-load --channel http --summary` |
| NFR-02 peak intake | the same at 1,000 files a second for 15 min, plus DLQ counts; every accepted file is in tracking and sent | `spur-load --channel http --summary`, `spur-load report` |
| NFR-03 latency | receive to sent per file, from the tracking store and index (Q-840): p95 on the steady run, p99 on the burst run | `spur-load report` |
| NFR-04 console queries | the console query mix over a 90-day index from `spur-load seed-index` | `spur-load queries` |
| NFR-05 index freshness | p99 `IndexLagSeconds` export (Q-842) | `spur-load report --index-lag` |
| NFR-06 file size | a file at the cap and one byte over, per intake path (Q-843) | `spur-load file-size` |
| NFR-11 cold start | p95 API `InitDuration` export (Q-842) | `spur-load report --cold-start` |

Elsewhere: NFR-07 SLO metrics (WP-605), NFR-08 and NFR-09 chaos tests (WP-608b), NFR-10 unit cost
and the NFR-12 restore drill (WP-608c).

The intake run posts synthetic EDIFACT ORDERS files at a constant arrival rate, each with its file
name as `Idempotency-Key`; give each run a new `--seed`, or the API treats the files as repeats.
`spur-load queries` sends, in every ten, six filtered lists, three searches by business reference
and one stats query over the window. It sends persisted-document ids only, found by operation name
(`ArtifactList`, `PaletteArtifacts`, `Dashboard`) in the manifest the API loads, with an API key.
Both write a JSON summary (`--summary`) with p50, p95 and p99 latencies; `spur-load report` reads
them and judges each NFR against section 16. The intake rate is the files accepted over the send
window: the planned window, or longer when the sends fell behind it, never the last answer's tail.

The report reads each run's own window (`--steady-run`, `--burst-run`, Q-841): the inbound files
created in it, and what was made from them up to `--drain` seconds (default 900) after it. It
streams the index a 10-second slice at a time and holds only a few minutes of compact records, so a
24-hour window fits in memory. A file the generator got a 2xx for but that tracking does not have
counts as lost.

### Locally (not G6 evidence)

Keep local runs short and small: seconds and a few files a second. `pnpm --filter
@spur/load-generator test:int` runs the harness against the local stack in Testcontainers: intake
for 30 s at 2 files a second (AC1), a 2,000-document seeded index with 15 s of the query mix at 4 a
second (AC2), and the 50 MB file size check on the folder and S3 paths (AC5).

By hand, against `pnpm dev` with an `http-in` channel on the API:

```sh
pnpm load --channel http --url http://127.0.0.1:4000/inbound/<tenant>/<channel> \
  --api-key <channel key> --rate 2 --duration 30 --seed run1 --summary steady.json
pnpm load seed-index --tenant-ids <tenant> --docs 10000 --days 90
pnpm load queries --url http://127.0.0.1:4000/graphql --api-key <api key> \
  --manifest apps/web/src/gql/persisted-documents.json --rate 4 --duration 15 --summary queries.json
pnpm load file-size --tenant <tenant> --channel folder --folder <inbound folder>
pnpm load report --tenant <tenant> --steady-run <startedAt>/<finishedAt> --steady steady.json \
  --queries queries.json
```

A local report says `Target: local` and `G6 evidence: no`.

### Staging (G6 evidence, run by a person with credentials, Q-690)

These are steps of the G6 checklist (`docs/runbooks/g6-verification.md`, WP-608c); no CI job runs
them. Every command that reaches AWS stores refuses to start without `--target aws --env staging
--confirm`, and then only when every resource variable names a `spur-staging-…` resource:
`SPUR_DYNAMODB_TABLE` is `spur-staging-tracking`, the bucket and queues start `spur-staging-`, and
the search endpoint is the `spur-staging-search` domain. A production name (`spur-prod-…`) or
`SPUR_ENV` naming another environment is always refused. `--target local` opens only a loopback
search endpoint. The intake and query runs reach only the public API, with a channel key and an
API key.

1. Seed the index to the NFR-04 size, about 900 million documents over 90 days, from a host in the
   VPC with `SPUR_OPENSEARCH_URL` (https) and `SPUR_AWS_REGION` set:
   `pnpm load seed-index --target aws --env staging --confirm --tenant-ids <ids> --docs 900000000
   --days 90 --concurrency 16`.
2. From a load host, run the intake against the staging `http-in` URL: NFR-02 with `--rate 1000
   --duration 900 --summary burst.json`, and NFR-01 with `--rate 116 --duration 86400 --summary
   steady.json`, each with a new `--seed`. The route's tenant needs the generator's synthetic
   partners (`LOADP0000` to `LOADP0009` for the default `--partners 10`, recipient `SPUR`), or the
   files end in `PARTNER_UNKNOWN`. Run `pnpm load queries` (NFR-04) with the web build's
   manifest and an API key of a seeded tenant, `--summary queries.json`.
3. Export the DLQ depth of each job queue after the run as `{"ingest": 0, "process": 0, ...}`, and
   `aws cloudwatch get-metric-data` for p99 `Spur/IndexLagSeconds` and p95 API `InitDuration`
   over the run window.
4. Run `pnpm load file-size --target aws --env staging --confirm --tenant <id> --channel http
   --url <staging http-in URL> --api-key <key> --out file-size.json`. `--cap` is the cap that
   refuses: `SPUR_MAX_FILE_BYTES` (50 MB) while the large-file path is off, as it is until WP-709b
   deploys the `large` queue; with it on, files up to `SPUR_LARGE_FILE_MAX_BYTES` are processed
   (CR-044), so pass that cap instead.
5. Write the report with the staging API's variables set (as `createAwsAdapters` reads them), one
   window per run, each the run summary's `startedAt`/`finishedAt`:
   `pnpm load report --target aws --env staging --confirm --tenant <id>
   --steady-run <from>/<to> --steady steady.json --burst-run <from>/<to> --burst burst.json
   --queries queries.json --dlq dlq.json --index-lag lag.json --cold-start init.json
   --file-size file-size.json --machine "<load host>"`. Run the two intakes on the same tenant at
   different times, so the windows do not overlap. The report reads one `SENT` event per sent file
   (Q-840). It writes `docs/benchmarks/load-staging-<date>.md`; commit it with the G6 report.

Only a report with `Target: aws (staging)` and `G6 evidence: yes` is G6 evidence. The report exits 1
when any measured NFR fails.

## Chaos tests (WP-608b)

NFR-08 and NFR-09 under duplicate deliveries, killed workers and slow partners (section 17 "Load and
chaos", Q-705). The proven part runs offline; the staging part is scripted levers a person runs. No
product code has a fault flag, and nothing uses AWS Fault Injection Service (Q-705).

### Offline suite (CI's integration lane)

`pnpm --filter @spur/worker test:int` runs `apps/worker/test/chaos/` on the compose services:

| Test | What it does | What it checks |
| --- | --- | --- |
| `duplicate.int.test.ts` | a worker process whose queue sends every job two or three times, and a clean run of the same files | the same outbound files, each once; no duplicated artifact id; exact run counts; no DLQ message; write units within REQ-TRK-002 plus one per repeated job (AC1, AC3) |
| `killed.int.test.ts` | the worker process killed with SIGKILL at each kill point of receive (around the store, and after the receive commit before the source delete), process, flush and deliver, and started again with its clock past the killed leases; on the folder watch, and again on the scheduled poll (`poll.ts`, the path of AWS ingest) | every kill point taken; every file at its end state, as in a clean run; no inbound file removed before its bytes were stored; at least one re-receipt, refused only as `DUPLICATE_FILE` naming the first file; no DLQ message; write units within a clean run's plus, per kill, the largest file in flight (AC2, AC3) |
| `twins.int.test.ts` | an HTTP twin and the SFTP twin (through a TCP proxy) that drop connections, refuse, then answer slowly | three failures per file on the 1, 5 and 15 minute steps of the backoff schedule, then every file sent once; no DLQ message (AC4) |

The runs are small (a handful of files, seconds to a few minutes) because the machines are shared
(Q-861). `SPUR_CHAOS_FILES` raises the file count of each run for a longer run by hand; in review,
`SPUR_CHAOS_FILES=100` on the duplicate run passed in 155 seconds. The few-hundred-file scale of
section 17 is the staging run below.

### Staging (G6 checklist input, run by a person with credentials, Q-690)

WP-608c folds these steps into the G6 checklist (`docs/runbooks/g6-verification.md`). Each lever
needs `--env test|staging`; it refuses without `--confirm`, and `--dry-run` prints the exact AWS
calls or requests it would make and makes none. Run the dry run first and keep its output.

Run the levers with test or staging credentials only, never production credentials. The role
needs no more than this (`packages/adapters-aws/src/chaos-levers.ts`):

- Lambda: `lambda:GetFunctionConcurrency`, `lambda:PutFunctionConcurrency` and
  `lambda:DeleteFunctionConcurrency` on `spur-<env>-poll-channel` and `spur-<env>-job-*` only.
- SQS: `sqs:StartMessageMoveTask`, `sqs:ReceiveMessage`, `sqs:DeleteMessage` and
  `sqs:GetQueueAttributes` on `spur-<env>-*-dlq`, and `sqs:SendMessage` on the source queues
  `spur-<env>-{ingest,process,flush,deliver}` (with `kms:Decrypt` and `kms:GenerateDataKey` on
  the queues' key).
- `duplicate-file` uses the load runs' channel credentials (WP-608), not AWS calls, except on `s3`,
  where it needs `s3:PutObject` on the inbox bucket.

Every lever refuses `SPUR_ENV` naming another environment or production, and any resource variable
that does not name a `spur-<env>-…` resource (WP-608's guard); `duplicate-file` on `s3` also
needs `SPUR_LOAD_S3_BUCKET` to name a `spur-<env>-…` bucket.

1. Start a steady intake (WP-608 step 2) on a tenant, so work is in flight during each lever. Use a
   few hundred files over the run (section 17, Q-861).
2. Throttle each job function in turn, mid-run:
   `pnpm load chaos throttle --env staging --function <job-process|job-flush|job-deliver|poll-channel|job-ingest> --seconds 300 --confirm`.
   It reads the function's reserved concurrency, sets 0, waits, then puts the value back (or removes
   it when none was set), also after Ctrl-C; a second Ctrl-C during the restore is ignored. If the
   restore fails it prints the exact `aws lambda put-function-concurrency` (or
   `delete-function-concurrency`) command to run by hand. It refuses a function already at 0:
   restore that one first, from `infra/cdk/src/config/staging.ts`.
3. Send the same file twice on a channel:
   `pnpm load chaos duplicate-file --env staging --channel http --url <http-in URL> --api-key <key> --confirm`
   (sftp and s3 read the `SPUR_LOAD_*` variables of the load runs).
4. Start the slow partner: `pnpm load chaos slow-partner --env staging --sim-url <partner simulator service URL> --confirm`
   (the chaos persona, whose `slow-sftp` scenario is the slow partner).
5. After the intake, if any DLQ holds messages, move them back and let them finish:
   `pnpm load chaos redrive --env staging --queue <ingest|process|flush|deliver> --region <region> --account <id> --confirm`.
6. Write the WP-608 report over the run's window and record, for the G6 report: the levers run and
   their times, the dry-run output, the report's lineage counts (every accepted file sent, none
   missing), the duplicate file's second copy refused as `DUPLICATE_FILE` (or skipped, per the
   channel's duplicate policy), the DLQ depth after the redrive (0), and that each throttled
   function's reserved concurrency is back at its configured value.
