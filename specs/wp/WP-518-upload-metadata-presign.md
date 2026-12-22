# WP-518: Upload metadata on presigned PUTs (CR-025)
Phase: P5 · Packages: packages/ports (`src/blob.ts` per CR-025, `contract/blob.ts`), packages/adapters-local, packages/domain (one header helper), packages/graphql (uploads), apps/api · Depends on: WP-003, WP-513
Requirements: REQ-API-005, REQ-BLOB-001, REQ-SEC-001; section 13 `createUpload(purpose, filename)` and `PresignedUpload.headers`; CR-025 (approved); Q-073, Q-180 (decided)

## Goal
A staged upload keeps its original filename as object metadata, never in the key (Q-073). `BlobStore.presignPut` takes an optional `meta` argument as CR-025 approves. The memory and folder adapters record it against the key, and `createUpload` returns the headers the client must send in `PresignedUpload.headers`, so a presigned S3 PUT signed with them accepts the upload. The WP-513 interim drop of the filename (`SPEC-Q-180`) goes away.

## Inputs
- CR-025 (approved): the exact `PresignPutMeta` interface and `presignPut(key, ttlSeconds, meta?)` signature, header names (`x-amz-meta-filename`, `Content-Type`), and the adapter duties.
- Q-180 and Q-073 decisions; section 13 REQ-API-005.
- WP-003: `packages/ports/src/blob.ts`, the BlobStore contract suite in `packages/ports/contract/blob.ts`, `packages/adapters-local/src/blob-memory.ts` and `blob-folder.ts`.
- WP-513: `packages/graphql/src/uploads.ts` (`createStagedUpload`), the `UploadsSource` in `packages/graphql/src/sources/index.ts` and its mock, `blobUploadsSource` in `apps/api/src/server.ts`.

## Deliverables
- `packages/ports/src/blob.ts`: `PresignPutMeta` and the optional third argument exactly as in CR-025, with its doc comments. This is the only frozen-contract change, allowed by CR-025; nothing else under `packages/ports/src` changes.
- One helper `presignPutHeaders(meta)` in `packages/domain`: the request headers for a meta value. The filename is always percent-encoded (UTF-8, RFC 3986; unreserved characters left as is), so readers always percent-decode it (Q-200). The API and every adapter use this helper, so signed and returned headers always match. An S3 adapter (WP-313 or WP-604) must use it too.
- Memory and folder adapters: `presignPut` records the meta value against the key (the folder adapter in a sidecar next to the object's existing metadata). A method on the local adapters (not on the port) reads it back for tests.
- Contract suite: a case that `presignPut` with meta still returns a URL naming the key and expiry, and that the recorded meta reads back. A case that two arguments keep working. Every BlobStore adapter must pass both.
- `UploadsSource.presignPut` takes `PresignPutMeta`. `blobUploadsSource` passes it through to the BlobStore. `createStagedUpload` passes `{ filename, contentType: 'application/octet-stream' }` and returns `presignPutHeaders(meta)` as `headers`. Remove every `SPEC-Q-180` marker.

## Acceptance criteria
- [ ] AC1 Through the memory and folder adapters, `presignPut(key, 300, { filename: 'orders.edi', contentType: 'application/octet-stream' })` returns a URL naming the key and expiry, and the recorded metadata reads back with that filename and content type (REQ-BLOB-001, CR-025).
- [ ] AC2 `presignPut(key, 300)` with two arguments behaves as before, so the existing contract cases pass unchanged (CR-025).
- [ ] AC3 `createUpload(purpose, "Bestellung März.edi")` returns `headers` with `content-type` and `x-amz-meta-filename`, the filename percent-encoded, and the key holds no part of the filename (REQ-API-005, Q-073).
- [ ] AC4 The headers `createUpload` returns equal `presignPutHeaders` of the meta the BlobStore received, checked with a spy BlobStore in an `apps/api` server test (CR-025).
- [ ] AC5 No `SPEC-Q-180` marker remains in the repository, and the WP-513 upload tests (AC11) still pass (REQ-API-005, REQ-SEC-001).
- [ ] AC6 The API report or type check for `packages/ports` shows only the CR-025 addition (section 17).

## Test plan
- Contract suite cases run against the memory and folder adapters (AC1, AC2).
- Unit tests for `presignPutHeaders`: ASCII, non-ASCII and empty filename (AC3).
- `apps/api/test/` server test with memory adapters and a fixed `Clock` (AC3, AC4); a repository grep test or CI check for the marker (AC5).
- Test names carry ids, for example `REQ-API-005 CR-025 createUpload returns the signed metadata headers`.

## Out of scope
- The S3 BlobStore adapter. `packages/adapters-aws` has none yet; WP-313 (local stack) or WP-604 (AWS adapters) writes it, signs these headers and passes the contract suite.
- Mutations that read a staged upload's filename (WP-503, WP-504, WP-505).
- Any GraphQL schema change: `PresignedUpload.headers` is already `JSON!`.

## Size
About 300 to 500 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
