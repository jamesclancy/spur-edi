# Benchmarks

- `codecs.md`, `scripts.md`: the codec and script benchmarks (`tools/codec-bench`, `tools/script-bench`).
- `load-<env>-<date>.md`: NFR load test reports written by `spur-load report` (WP-608).

## NFR load tests (WP-608)

The harness for NFR-01 to NFR-06 and NFR-11 lives in `tools/load-generator`:

| NFR | Test | Tool |
| --- | --- | --- |
| NFR-01 sustained throughput | `k6/intake-steady.js`, 116 files a second for 24 h | k6 |
| NFR-02 peak intake | `k6/intake-burst.js`, 1,000 files a second for 15 min, plus DLQ counts and every file sent | k6, `spur-load report` |
| NFR-03 latency | receive to sent per file, from the tracking store and index (Q-840) | `spur-load report` |
| NFR-04 console queries | `k6/console-queries.js` over a 90-day index from `spur-load seed-index` | k6 |
| NFR-05 index freshness | p99 `IndexLagSeconds` export (Q-842) | `spur-load report --index-lag` |
| NFR-06 file size | a file at the cap and one byte over, per intake path (Q-843) | `spur-load file-size` |
| NFR-11 cold start | p95 API `InitDuration` export (Q-842) | `spur-load report --cold-start` |

Elsewhere: NFR-07 SLO metrics (WP-605), NFR-08 and NFR-09 chaos tests (WP-608b), NFR-10 unit cost
and the NFR-12 restore drill (WP-608c).

k6 runs from its pinned image, `docker.io/grafana/k6:1.8.3` (AGPL-3.0, run as a separate program
from its container; it is not an npm dependency and nothing links to it). Each script reads its
targets, key and rate from `SPUR_K6_*` variables (see the head of each script) and writes its
summary JSON to the file `SPUR_K6_SUMMARY` names.

### Locally (not G6 evidence)

Keep local runs short and small: seconds and a few files a second. `pnpm --filter
@spur/load-generator test:int` runs the harness against the local stack in Testcontainers: k6
intake for 30 s at 2 files a second (AC1), a 2,000-document seeded index with the query mix (AC2)
and the 50 MB file size check on the folder and S3 paths (AC5).

By hand, against `pnpm dev` with an `http-in` channel on the API (podman or docker):

```sh
podman run --rm --network host -v "$PWD/tools/load-generator/k6:/scripts:ro" \
  -e SPUR_K6_INTAKE_URL=http://127.0.0.1:4000/inbound/<tenant>/<channel> \
  -e SPUR_K6_API_KEY=<channel key> -e SPUR_K6_RATE=2 -e SPUR_K6_DURATION=30s \
  docker.io/grafana/k6:1.8.3 run /scripts/intake-steady.js
pnpm load seed-index --tenant-ids <tenant> --docs 10000 --days 90
pnpm load file-size --tenant <tenant> --channel folder --folder <inbound folder>
pnpm load report --tenant <tenant> --run <from>/<to> --k6-steady summary.json --dlq dlq.json
```

A local report says `Target: local` and `G6 evidence: no`.

### Staging (G6 evidence, run by a person with credentials, Q-690)

These are steps of the G6 checklist (`docs/runbooks/g6-verification.md`, WP-608c); no CI job runs
them. Every command that reaches AWS refuses to start without `--target aws --env staging
--confirm`; production is always refused.

1. Seed the index to the NFR-04 size, about 900 million documents over 90 days, from a host in the
   VPC with `SPUR_OPENSEARCH_URL` (https) and `SPUR_AWS_REGION` set:
   `pnpm load seed-index --target aws --env staging --confirm --tenant-ids <ids> --docs 900000000
   --days 90 --concurrency 16`.
2. Run `intake-burst.js` (NFR-02) and `intake-steady.js` (NFR-01, 24 h) from a load host against
   the staging `http-in` URL, each with `SPUR_K6_SUMMARY=/out/<name>.json`, and
   `console-queries.js` (NFR-04) with the web build's persisted-document manifest
   (`SPUR_K6_MANIFEST`) and an API key of a seeded tenant.
3. Export the DLQ depth of each job queue after the run as `{"ingest": 0, "process": 0, ...}`, and
   `aws cloudwatch get-metric-data` for p99 `Spur/IndexLagSeconds` and p95 API `InitDuration`
   over the run window.
4. Run `pnpm load file-size --target aws --env staging --confirm --tenant <id> --channel http
   --url <staging http-in URL> --api-key <key> --out file-size.json`.
5. Write the report with the staging API's variables set (as `createAwsAdapters` reads them):
   `pnpm load report --target aws --env staging --confirm --tenant <id> --run <from>/<to>
   --k6-burst burst.json --k6-steady steady.json --k6-queries queries.json --dlq dlq.json
   --index-lag lag.json --cold-start init.json --file-size file-size.json --machine "<load host>"`.
   It writes `docs/benchmarks/load-staging-<date>.md`; commit it with the G6 report.

Only a report with `Target: aws (staging)` and `G6 evidence: yes` is G6 evidence. The report exits 1
when any measured NFR fails.
