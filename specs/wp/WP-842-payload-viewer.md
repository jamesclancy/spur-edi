# WP-842: View text payloads in the console, with a Format toggle
Phase: P8 · Packages: apps/web (payload viewer component, formatters, trace node details, documents, inbound and outbound screens, e2e journey) · Depends on: WP-504, WP-507, WP-508, WP-514
Requirements: REQ-WEB-004, REQ-WEB-007, REQ-API-005, REQ-SEC-004, REQ-SEC-008, section 15 role matrix ("Download payloads, view trees"); Q-284; Q-481; Q-1001 to Q-1003; spec owner request of 2026-12-29 (below)

## Goal
Wherever the console shows an artifact (trace node details, the documents screen's Raw tab, the inbound
and outbound lists), an Operator or above can open its payload inline as text: EDIFACT, X12,
TRADACOMS, JSON, XML, CSV, fixed-width, IDoc and any other text editype. A **Format** toggle makes
the text easier to read (one EDI segment per line, pretty-printed JSON and XML, CSV as a table);
**Raw** always shows the bytes exactly as received, decoded only. Binary payloads (xlsx) are not
shown and offer a download instead. Nothing partner-controlled is ever rendered as HTML or evaluated.

## Request
The spec owner, 2026-12-29: "Allow people to view the text based edi formats in the
browser, so for example edifact, x12, json, xml etc should be viewable in the browser and should also
have a 'format' button that makes them easier to read." Needed for a demo recording, so this is one
work package sized for one PR.

## What exists today (main at `02c6a654`)
- `Artifact.downloadUrl` (`packages/graphql/src/schema/runs.ts`): Operator and above, presigned for
  300 seconds, every resolution audited as `artifact.download` (REQ-API-005, REQ-SEC-008). For a
  document it presigns the whole inbound file object that holds the document's bytes (Q-284, decided:
  keep). The console asks for it only on a button press: `ArtifactDownloadQuery` in
  `apps/web/src/lib/trace-query.ts`, `DownloadButton` in `components/trace/node-details.tsx`,
  `downloadArtifact` in `components/inbound-screen.tsx`.
- The console CSP (`apps/web/src/server/security-headers.ts`) allows `connect-src 'self'` plus the
  payload store origins (`SPUR_STORAGE_ORIGINS`, local default `http://127.0.0.1:7070`), and no
  `unsafe-eval` (Q-481). The bucket's CORS rule allows GET from the console origins
  (`infra/cdk/src/stacks/storage-stack.ts`), so the browser can `fetch` a presigned URL directly.
- Role gates: `downloadPayload` and `viewTree` are Operator (`packages/ui/src/roles.ts`), matching the
  section 15 row "Download payloads, view trees: Admin, Developer, Operator; not Viewer".
- The documents screen (`components/documents-screen.tsx`) has a Raw tab that holds only a
  "Download raw bytes" button; its Tree tab and the trace node `TreeView` render JSON in a `<pre>`.
- `packages/edi-core`: codecs for edifact, x12, tradacoms, csv, fixed, idoc, json, xml, xlsx, and
  `src/charset` (BOM sniffing, charset tables, XML declaration sniffing). The mapping studio already
  runs edi-core in the browser (`components/grammars/parse-sample.tsx`).
- No backlog entry covers this.

## Design
**No new GraphQL field, no CR.** The viewer reuses `downloadUrl`: on "View", it asks for the URL
(audited exactly like a download, Q-1002), then `fetch`es it and reads the body stream until it holds
the size cap (Q-1001: 256 KiB, the same cap as MCP payload results, REQ-MCP-010), then cancels the
stream. No `Range` header is sent, so the bucket CORS rule needs no change. For a document the
viewer shows the whole inbound file and says so ("Showing the file that holds this document",
Q-284). "Load more" asks for a fresh URL and reads the next 256 KiB, up to 2 MiB in the browser;
past that only "Download full file" is offered.

Formatting runs in the browser on the decoded text, in a new `apps/web/src/lib/payload-view/` module
(pure functions, no DOM, no new dependency).

## Deliverables
1. `lib/payload-view/decode.ts`: picks the charset with edi-core's charset helpers (BOM, UNA/UNB
   syntax level for EDIFACT, the XML declaration, else UTF-8 with fatal off, falling back to latin1
   when UTF-8 decoding finds invalid bytes), and decodes a possibly truncated buffer with a streaming
   `TextDecoder` so a multi-byte character cut at the cap is not shown as garbage. Detects binary
   (xlsx/zip magic `PK\x03\x04`, or NUL bytes in the first 8 KiB) and returns `{ binary: true }`.
2. `lib/payload-view/format.ts` with one formatter per kind, each returning
   `{ ok: true, text } | { ok: false, reason }` and never throwing:
   - **EDIFACT**: delimiters from UNA if present, else the defaults; one segment per line, honouring
     the release character; UNB/UNZ at indent 0, UNG/UNE at 1, messages (UNH to UNT) at 1 or 2 and
     their segments one deeper.
   - **X12**: element, component and segment separators read from the fixed ISA positions (106-byte
     ISA); one segment per line; ISA/IEA 0, GS/GE 1, ST/SE 2, body 3.
   - **TRADACOMS**: `'` terminator and `?` release; one segment per line; STX/END 0, MHD/MTR 1.
   - **JSON**: `JSON.parse` then `JSON.stringify(v, null, 2)` (no reviver, no eval).
   - **XML**: a small hand-written tokenizer that re-indents elements; it never expands entities and
     refuses (reason "DTDs are not formatted") any input with `<!DOCTYPE` or `<!ENTITY`, which stays
     viewable raw. Not `DOMParser`, which would also be safe but reorders nothing we need and turns
     errors into documents.
   - **CSV**: parsed with the delimiter of the editype (comma default, quotes honoured) into rows,
     shown as a table of at most 1,000 rows with a note when more exist.
   - **Fixed-width, IDoc and other text**: Format is disabled with the reason "This format is shown
     as received".
   - Whitespace only: EDI formatting inserts line breaks and indentation between segments and never
     inside one; existing line breaks between segments are normalised.
   - The formatter is chosen from `Artifact.editype`, falling back to sniffing (`UNA`/`UNB`, `ISA`,
     `STX`, `{` or `[`, `<`).
3. `components/payload/payload-viewer.tsx`: a client component with a toolbar (Raw and Format as a
   two-button toggle group with `aria-pressed`, Copy, Wrap lines, Load more, Download full file) and
   the text in a `<pre>` with a line-number gutter, rendered only as React text children (never
   `dangerouslySetInnerHTML`, `innerHTML` or Monaco). States: loading, error (with the API message),
   binary ("This payload is binary; download it to open it"), truncated ("Showing the first 256 KiB
   of N bytes"). The text region is focusable (`tabIndex=0`, labelled "Payload of <name>") so it
   scrolls by keyboard. A Format failure shows the reason in a polite live region and leaves the raw
   view up.
4. Integration, each behind `RoleGate capability="downloadPayload"` (REQ-WEB-004):
   - Trace node details: a "View payload" button beside Download that expands the viewer under the
     node facts.
   - Documents screen: the Raw tab shows the viewer (the Download button stays).
   - Inbound and outbound lists: a "View" action per row that opens the viewer in the existing
     detail or a dialog, with the file name as title.
5. A unit-test fixture set under `apps/web/src/lib/payload-view/__fixtures__/` (an EDIFACT ORDERS
   with UNA and a non-default release character, an EDIFACT file without UNA, an X12 850 with `~` and
   one with `\n` terminators and `>` component separator, TRADACOMS ORDHDR, JSON, XML, XML with a
   DOCTYPE billion-laughs payload, CSV with quoted commas, latin1 EDIFACT with `UNOC`, an xlsx).
   Use invented content only, or the repo's existing test fixtures.
6. An e2e journey in `apps/web/e2e/journeys/` against the local stack.

## Acceptance criteria
- [ ] AC1 REQ-WEB-017 (new, added to section 14 by this PR): an Operator opens an inbound EDIFACT file
  from the trace view and sees its text; Raw shows the decoded bytes unchanged (the test compares
  the rendered text with the fixture decoded); Format shows one segment per line with indentation.
- [ ] AC2 Round trip, EDIFACT and X12 and TRADACOMS: for each fixture, the formatted text with all
  inserted whitespace between segments removed equals the raw text, and tokenizing the formatted
  text with the edi-core codec for that editype gives the same segments and elements as tokenizing
  the raw text (release characters and delimiters from UNA or ISA honoured).
- [ ] AC3 Round trip, JSON and XML: `JSON.parse(formatted)` deep-equals `JSON.parse(raw)`; the XML
  formatter's output and the raw input, parsed in the test with jsdom's `DOMParser` (test only), give
  the same element tree, attributes and text (whitespace-only text nodes ignored).
- [ ] AC4 XML safety: an input with `<!DOCTYPE` or `<!ENTITY` (billion laughs, external entity) is
  not formatted, the reason is shown, no entity is expanded, and the raw view still works; the test
  finishes in under 100 ms.
- [ ] AC5 XSS (REQ-SEC-004): a payload holding `<script>`, `<img src=x onerror=…>`, `javascript:`
  and `</pre>` in EDI elements, JSON strings, XML text and CSV cells renders as literal text in raw,
  formatted and table views; the component test asserts no `script` or `img` element is created and
  the text content contains the hostile strings verbatim. A source scan test asserts no
  `dangerouslySetInnerHTML` or `innerHTML` under `components/payload` and `lib/payload-view`.
- [ ] AC6 Size cap (Q-1001): for a 1 MiB payload the viewer reads at most 256 KiB plus one network
  chunk, cancels the stream, shows "Showing the first 256 KiB of 1,048,576 bytes", and Load more
  shows the next 256 KiB; Download full file is always offered. A UTF-8 character split at the cap
  is not shown as a replacement character.
- [ ] AC7 Encoding: a latin1 (`UNOC`) EDIFACT fixture with `é` and `ß` shows them correctly; a UTF-8
  JSON fixture with a BOM shows no BOM character.
- [ ] AC8 Binary: an xlsx artifact shows the binary notice and a download button, and no text.
- [ ] AC9 Unknown or invalid: invalid JSON, a truncated X12 ISA, and plain text with an unknown
  editype show raw text; Format is disabled or shows a reason and never throws (unit test per case).
- [ ] AC10 Roles and audit (Q-1002, Q-1003): a Viewer sees no View action on any of the four screens
  (component tests); opening the viewer resolves `downloadUrl` once per load, so the API writes one
  `artifact.download` audit entry per view and per Load more (asserted against the mock source).
- [ ] AC11 Documents (Q-284): viewing a document artifact states that the whole file holding the
  document is shown.
- [ ] AC12 Usability (REQ-WEB-007): Copy puts the currently shown text (raw or formatted) on the
  clipboard and announces "Copied"; the toggle, Copy, Load more and the text region are reachable and
  usable by keyboard; line numbers are not copied (gutter is `aria-hidden` and `user-select: none`);
  axe reports no violations on the trace view with the viewer open, light and dark.
- [ ] AC13 CSP: the e2e journey runs under the production CSP (no `unsafe-eval`, Q-481) with no CSP
  violation reported in the console.
- [ ] AC14 E2E journey: sign in as an Operator, upload an EDIFACT file, open its trace, View payload,
  toggle Format, copy, open the documents screen's Raw tab for one of its documents; then sign in as
  a Viewer and see no View action.

## Test plan
Vitest unit tests for decode and every formatter with the fixtures (AC2 to AC4, AC6 to AC9); React
Testing Library tests for the viewer and each integration point (AC5, AC10 to AC12); one Playwright
journey with axe (AC1, AC12 to AC14).

## Out of scope (P8 backlog follow-ups)
Search within the payload; collapsible JSON and XML nodes; syntax colouring; showing exactly a
document's byte range (needs a range on `downloadUrl`, Q-284); viewing the parsed tree in the same
viewer; formatting server-side; editing payloads.

## Frozen contracts
None. The viewer reuses `Artifact.downloadUrl` and the existing CSP and CORS rules.

## Risks
- The local payload store must answer CORS for GET from the console origin; uploads already PUT from
  the browser, so it should. If it does not, fix the local store's CORS settings in `docker/` (not a
  frozen path) in this PR.
- Formatting 256 KiB in the main thread must stay under 100 ms on the fixtures; if not, cap the
  formatted view at the first 256 KiB already read (no worker needed).

## Size
About 1,500 to 2,000 changed lines including tests and fixtures.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
