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
