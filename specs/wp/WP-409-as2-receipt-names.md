# WP-409: AS2 receipts for files sent under their own names (Q-264)
Phase: P4 · Packages: packages/channels (`src/as2`), packages/engine (`src/deliver/as2.ts`, comment only) · Depends on: WP-407, WP-307
Requirements: REQ-CH-010, REQ-ACK-005; section 7 object layout; Q-053, Q-134, Q-264

## Goal
An AS2 receipt (MDN) for a file that was sent under its rendered name is recorded on the right file artifact, instead of being dropped with `channel.as2.event_dropped`.

## Inputs
- Q-264 (decided by the spec owner, 2026-12-23): `packages/channels` also accepts the key of the copy, and section 7 lists that key.
- WP-307 `as2ObjectKey` in `packages/engine/src/deliver/as2.ts` builds the key: `t/<tenantId>/out/<yyyy>/<mm>/<dd>/as2/<fileArtifactId>/<filename>`.
- WP-407 `parseOutboundKey` and `handleAs2Event` in `packages/channels/src/as2/mdn.ts`; the as2 adapter checks the key it sends with the same function.

## Deliverables
- `parseOutboundKey` accepts both section 7 forms and returns the file artifact id for each. In a key with an `as2/<fileArtifactId>/<filename>` ending, the id is the segment after `as2`, whatever the filename looks like.
- `specs/questions/Q-264.md` set to answered with the decision above; the `SPEC-Q-264` marker in `packages/engine/src/deliver/as2.ts` becomes a plain comment.

## Acceptance criteria
- [ ] AC1 A positive, a negative and a failed receipt that name the copy are each recorded once on the file artifact, with the same event as for the original key (REQ-CH-010, REQ-ACK-005).
- [ ] AC2 A filename that is itself a UUID does not change which artifact is found.
- [ ] AC3 Filenames with spaces, dots and non-ASCII letters are accepted, with and without a leading `/` on the event key.
- [ ] AC4 The original key form still works, and an `as2/` key with a tenant or artifact id that is not a UUID, a missing filename or extra segments after the filename is dropped with reason `key`.
- [ ] AC5 No key or filename appears in the logs.

## Test plan
- Unit tests in `packages/channels/test/as2.test.ts`, with synthetic events.

## Out of scope
- Wiring the events in AWS (WP-602). How the copy is made (WP-307).

## Size
About 150 lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
