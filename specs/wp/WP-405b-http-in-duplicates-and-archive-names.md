# WP-405b: `http-in` duplicate settings and the second archive name (Q-269 points 3 and 4)
Phase: P4 · Packages: packages/channels (src/http-in/settings.ts and its tests), packages/engine (comment and README only: src/receive/objects.ts, README.md), specs/sections/07-data-model.md · Depends on: WP-405, WP-302
Requirements: REQ-CH-003, REQ-CH-008, REQ-CH-012, REQ-BLOB-001, REQ-CON-003, REQ-WEB-009; section 7 S3 layout (`archive/<channelId>/<yyyy>/<mm>/<filename>`); section 11 row `http-in`; Q-254, Q-269 points 3 and 4 (decided 2026-12-24)

## Goal
The spec owner decided Q-269 on 2026-12-24. Point 3: the archive reading WP-302 built stands, and section 7 gains the second archive name. Point 4: `http-in` channels get the two duplicate settings every other inbound type has. When this is done, section 7 names `<filename>.<artifactId>` as the archive key for a reused name with other bytes, and an `http-in` channel accepts `duplicatePolicy` (`skip`, `error`, `allow`) and `duplicateWindowDays`, with the same defaults, bounds and effect as the common inbound settings. The console's channel form shows them, because its forms come from the Zod settings schemas (REQ-WEB-009).

## Inputs
- `packages/channels/src/http-in/settings.ts`: `httpInSettingsSchema` (strict; no common inbound fields today).
- `packages/channels/src/common-settings.ts`: `DUPLICATE_POLICIES`, `COMMON_INBOUND_DEFAULTS` (`error`, 30 days), `commonInboundShape.duplicatePolicy` and `.duplicateWindowDays` (1..365), `parseCommonInboundSettings`.
- `packages/engine/src/receive/sink.ts`: reads `duplicatePolicy` and `duplicateWindowDays` of every channel through `parseCommonInboundSettings(channel.settings)`, so an `http-in` channel that sets them is already honoured once its schema accepts them.
- `packages/engine/src/receive/objects.ts` `archiveCopy` (SPEC-Q-269): same bytes keep the one copy, other bytes go to `<key>.<artifactId>`; in the key `/`, `\` and control characters become `_` and names are cut at 200 characters (`archiveKey`).
- `apps/web/scripts/emit-form-schemas.ts` and `apps/web/src/lib/form-schemas.ts` (REQ-WEB-009): channel forms are emitted from the registry's schemas at build time.

## Deliverables
1. `httpInSettingsSchema` gains `duplicatePolicy` and `duplicateWindowDays`, reusing the field schemas of `commonInboundShape` (no copied enum, default or bound), so they cannot drift. No other common inbound field (`include`, `minAgeSeconds`, `postAction`, `moveTo`, `maxFilesPerPoll`, `maxConcurrency`) is added: they describe polling, which `http-in` does not do. The schema stays strict.
2. Section 7, S3 layout: under the `archive/` line, a line or note for `t/<tenantId>/archive/<channelId>/<yyyy>/<mm>/<filename>.<artifactId>`: "a later file of the same name in the same month with other bytes (Q-269); the same bytes are not copied twice". REQ-CH-012 and REQ-BLOB-001 are not reworded.
3. `packages/engine/src/receive/objects.ts`: the `// SPEC-Q-269` marker on `archiveCopy` becomes a reference to section 7 (the question is decided and the spec now says it). The engine README's receive section names the second archive key and that `http-in` honours both duplicate settings. No engine code changes.

## Acceptance criteria
- [ ] AC1 `httpInSettingsSchema` accepts `duplicatePolicy` `skip`, `error` and `allow` and `duplicateWindowDays` 1..365; it rejects another policy, 0, 366 and a non-integer with `CONFIG_INVALID` paths naming the field; with neither set it parses to `error` and 30 (REQ-CH-003, REQ-CON-003, Q-269 point 4).
- [ ] AC2 The schema still rejects unknown keys, and still rejects the polling fields `minAgeSeconds`, `postAction` and `maxFilesPerPoll` (REQ-CH-008).
- [ ] AC3 An `http-in` request whose body repeats a file received on that channel within the window (same name and SHA-256, a new `Idempotency-Key`) gets `202` and: with `skip` the new file ends `discarded`; with `error` it ends `error` `DUPLICATE_FILE`; with `allow` it is processed. Shown through the `http-in` handler and the engine's receive sink with the memory adapter set (REQ-CH-003, REQ-CH-008).
- [ ] AC4 With `duplicateWindowDays: 1`, the same file received two days later (fake clock) is not a duplicate (REQ-CH-003).
- [ ] AC5 The emitted channel form schema for `http-in` contains both fields with their enum, bounds and defaults (REQ-WEB-009); the existing form-schema test is extended, no committed generated file changes by hand.
- [ ] AC6 Section 7 names the `<filename>.<artifactId>` archive key, and no `SPEC-Q-269` marker is left in `packages/engine/src/receive/objects.ts` (Q-269 point 3).

## Test plan
- Unit tests in `packages/channels/test/` for the schema (AC1, AC2), named with the REQ id and `Q-269`.
- An integration test with the `http-in` handler and `createReceiveSink` on the memory adapter set and a fake clock (AC3, AC4); place it where the existing `http-in` to sink tests live.
- Extend the form-schema emission test in apps/web (AC5) only if it lists fields per type; otherwise assert on `registry` output in packages/channels.

## Out of scope
- Any change to the sink, to how duplicates are found, or to the archive code (Q-269 point 3 keeps the reading).
- Polling fields for `http-in`; `as2` or `ses-in` settings.
- Q-269 points 1 and 2 (closed by CR-035 and WP-311c, and kept as a known gap).

## Size
About 150 to 300 changed lines, most of them tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
