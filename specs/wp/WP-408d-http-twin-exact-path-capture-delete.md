# WP-408d: HTTP twin deletes captures by exact path, and the runner cleans with it
Phase: P4 · Packages: tools/partner-simulator (`src/capture.ts`, `src/service.ts`, their tests), docker/README.md, tools/holdout-runner (`src/local/twins/http-out.ts`, its tests, README.md) · Depends on: WP-408b, WP-408c, WP-314d
Requirements: REQ-CH-009; section 17 "Digital twins", holdout set B (G4); `specs/holdout-format.md` "Twin channels" (`http-out`), "Isolation"; follow-up of PR #276

## Goal
The partner simulator's read-back API can delete the captures of one exact path. The holdout runner's `http-out` twin driver uses it when a scenario ends, so ending a scenario on `/capture/a` no longer removes the captures of a scenario running at the same time on `/capture/ab`, and the README caveat that scenario URLs must not be prefixes of one another goes away.

## Inputs
- `tools/partner-simulator/src/capture.ts`: `list(prefix, since)`, `delete(prefix)` (prefix match); `src/service.ts`: `DELETE /_captures?prefix=<path>`.
- `tools/holdout-runner/src/local/twins/http-out.ts`: reads list by prefix and keep only the exact path; `clean` deletes by prefix. `tools/holdout-runner/README.md` lines on prefixes.

## Deliverables
1. `DELETE /_captures?path=<path>` removes captures whose path equals `path` exactly and answers the count, as the prefix form does. `prefix` and `path` together are a 400. The prefix form stays for compatibility.
2. `GET /_captures?path=<path>` lists exact-path captures, so the runner no longer filters a prefix list.
3. The runner's `http-out` driver lists and cleans with `path`; the README caveat is removed and replaced by one sentence on exact-path cleaning.
4. `docker/README.md` documents the new query parameter.

## Acceptance criteria
- [ ] AC1 With captures on `/capture/a` and `/capture/ab`, `DELETE /_captures?path=/capture/a` removes only the first and answers 1 (REQ-CH-009, PR #276 follow-up).
- [ ] AC2 `GET /_captures?path=/capture/a` lists only `/capture/a` captures; `prefix` and `path` together answer 400; the existing prefix tests pass unchanged.
- [ ] AC3 Two runner scenarios in parallel on `/capture/a` and `/capture/ab`: the first ending does not remove the second's captures, and the second's `expect.outbound` still passes (holdout format "Isolation").
- [ ] AC4 No runner report line holds a capture path or body (existing symptom rules).

## Test plan
- Unit tests in `tools/partner-simulator/test/capture.test.ts` (AC1, AC2).
- Runner unit tests with the simulator stub, and the existing http twins integration test (AC3, AC4).
- Test names carry the ids, for example `REQ-CH-009 a capture delete by path leaves longer paths`.

## Out of scope
- Leaving out captures answered with a non-2xx behaviour (WP-314n may decide).

## Size
About 200 to 350 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
