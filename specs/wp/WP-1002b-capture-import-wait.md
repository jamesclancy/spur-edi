# WP-1002b: Landing capture waits for the console to hydrate before it acts
Phase: P10 · Packages: apps/web/e2e/landing (capture steps and a readiness helper), apps/web/e2e (a mock-suite check of the helper), apps/web/test (unit tests), tools/docs-site (the clip's video source in the landing template, and the landing tests that assumed no committed set), docs/landing (the first committed set and the feature tour's image and clip blocks, when the capture passes) · Depends on: WP-1002
Requirements: REQ-WEB-020, REQ-WEB-021; Q-1161, Q-1162; WP-1002 AC1, AC8

## Goal
`pnpm landing:shots` imports the starter kit and walks every shot and clip reliably against
`next dev`. Today it fails every time in the step 'import the starter kit with preview and apply':
the script sets the bundle file and clicks 'Upload and preview' about 60 ms after the page loads,
before React has hydrated the import form, so the form submits with an empty file field, the
console answers 'Choose a bundle file (.zip) first', and the preview never appears. When this is
done the capture waits until each control it acts on is hydrated, checks that the file field holds
the bundle before it submits, and the first screenshot set is committed through the script.

## Inputs
WP-1002 (the capture script, shot and clip lists, manifest); the G9 gate run that found the failure
(PR #71); `apps/web/e2e/admin.spec.ts` and `apps/web/e2e/monitoring.spec.ts` (the palette's
`data-shortcuts="ready"` marker) as the patterns for acting only on a hydrated screen.

## Deliverables
1. `apps/web/e2e/landing/ready.ts`: `whenHydrated(locator)` waits until React has attached its
   handlers to an element, and `chooseFile(input, file)` waits for a hydrated file field, sets the
   file and checks the field holds exactly that file.
2. `capture.spec.ts` uses them: the import step, and every other step that clicks, fills, selects
   or focuses a control whose behaviour comes from React (Runs, the Visual tab, the Documents
   filter, New route, the canvas nodes). `open()` also waits for the shell's palette marker.
   No timeout is lengthened.
3. Unit tests for the pure part and a mock-suite Playwright check of the helper on the real
   bundles screen.
4. When the capture passes locally: the first screenshot set and manifest, written only by the
   script, in its own commit, and the feature tour's image and clip blocks in `docs/landing`.
5. Found once real clips were on the page: the landing template wrote each `<video>` with no
   source, only the download link, so no clip could play (the served page's clip test timed out).
   The template adds a `<source>` naming the WebM file; the landing tests that expected a text-only
   feature tour check the committed set instead.

## Acceptance criteria
- [ ] AC1 The import step waits for the hydrated file field, sets the kit bundle, asserts the field
  holds `spur-starter-kit.zip` before it clicks 'Upload and preview', and the preview appears
  (WP-1002 AC1).
- [ ] AC2 `whenHydrated` passes only for an element React has hydrated; a server-rendered element
  without React's handlers fails it (unit test over the check, and the mock suite on the bundles
  screen).
- [ ] AC3 Every other capture step that acts on a React control waits for it to be hydrated first;
  no step relies on a longer timeout or a fixed sleep for readiness (WP-1002 AC8).
- [ ] AC4 `pnpm landing:shots` passes on this machine and the set it writes is committed unchanged
  with its manifest; `pnpm landing:shots --check`, the landing build, the size and clip budgets and
  the manifest check pass. If the capture still fails, only the fix is committed and the failure is
  reported.
- [ ] AC5 Each clip on the landing page names its WebM file as the video's source, so it plays when
  started (unit test over the template; the served page's clip test in `welcome.spec.ts`) (Q-1161).

## Test plan
Vitest in `apps/web/test` for the hydration check; one mock-suite Playwright test
(`apps/web/e2e/landing-ready.spec.ts`) that opens the bundles screen and uses `chooseFile`; the
capture itself run once locally.

## Out of scope
Changing any console screen; lengthening timeouts; running the capture in CI.

## Frozen contracts
None.

## Size
About 300 changed lines, not counting the committed images, clips and manifest.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
