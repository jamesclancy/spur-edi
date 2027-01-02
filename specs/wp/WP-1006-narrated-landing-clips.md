# WP-1006: Captioned and zoomed landing page clips
Phase: P10 · Packages: apps/web/e2e/landing (clip list from the caption files, camera and pointer helpers, reading-pace pacing, caption overlay, encode), docs/landing (caption sources, the regenerated clips, manifest and feature tour blocks, README), tools/docs-site (clip budget, WebM check, caption and manifest checks, template transcript, hashed clip names), apps/web (copy clips to `public/`, landing route, `welcome.spec.ts`), infra/cdk (the clips' CloudFront behaviour and headers policy), docs/runbooks (G9-04 and G9-08), root package.json (scripts) · Depends on: WP-1002b, WP-1004
Requirements: REQ-WEB-020 (as changed by CR-178 and Q-1273), REQ-WEB-007, REQ-WEB-018, REQ-WEB-021; CR-178 as amended; Q-1161, Q-1162 (clip parts superseded by CR-178); Q-1257, Q-1259, Q-1260, Q-1273; ADR-009, ADR-012; Q-1092, Q-1095

## Goal
The three landing clips (build a route, edit a mapping, track a document) become captioned
walkthroughs of 30 to 90 seconds. Each step's caption is burned into the picture while the step
happens, and the camera zooms to the part of the screen the step is about. The clips are silent
(Q-1273). Everything still comes from one script run locally against the real console and the
starter kit: the pacing, the captions, the zoom and the encode. Nothing is edited by hand. The
clips are served as static files with byte ranges, not embedded in the server bundle. The build
refuses a clip or caption file that does not match the manifest.

## Inputs
CR-178 (approved by merging its PR) as amended on 2027-01-02 by the spec owner's decision on
Q-1273: silent clips, captions burned in, no voice. The spec owner's decisions on Q-1257 (FFmpeg)
and the readings of Q-1259 and Q-1260. Q-1258 and Q-1261 are moot.
WP-1002 and WP-1002b: the capture script, shot and clip lists, manifest, `whenHydrated` and
`chooseFile`. WP-1001: the landing build, WebM header reader and budget. WP-1004: serving under
`/welcome`, `proxy.ts` and `welcome.spec.ts`. WP-1003: the claims register and wording checks.
FFmpeg's documentation of its `ass` filter and libass's ASS style fields.

## Deliverables
1. **Spike, first commit.** Record in the PR which zoom method holds on the three flows: CSS
   transforms during capture, or device-scale-2 recording cropped by FFmpeg (CR-178 section 7).
   Also record whether Chromium's capture gives usable picture quality at the new bitrate. The
   rest of the package uses the method picked.
2. **Caption sources:** `docs/landing/captions/<clip-id>.yaml` for the three clips (Zod schema:
   clip, lines with step, text, focus, optional pauseAfterMs). Each sentence fits two rows of 50
   characters. No WP, Q or CR id. No release wording. Invented kit data only.
3. **Capture changes in `apps/web/e2e/landing`:**
   - The clip list takes its steps from the caption files.
   - A camera helper: focus regions per clip, eased moves of 500 to 900 ms with a hold of at least
     1.5 s, at most one move per line, zoom of 1 to 2 times, opening and closing on the full screen.
   - A pointer highlight drawn by the capture only.
   - Pacing at reading speed (Q-1273): each step's action starts with its line, and the next line
     waits for both the action and the line's reading time, its length at 15 characters a second,
     at least 2 and at most 8 seconds, then its pause. No fixed sleeps for readiness (WP-1002b).
   - Frame 1280 by 800. The 1024 by 640 fallback goes away.
4. **Captions and encode:**
   - Each line's caption is shown from its step's start until the next line starts (the last until
     the clip ends), one sentence at a time, in a lower-third box of at most two balanced rows of
     50 characters, white DejaVu Sans on near-black (#141414).
   - The captions are written as an ASS file and burned in by FFmpeg's libass during the VP9
     two-pass encode of the picture, into `<id>.webm` with no audio track.
   - FFmpeg is the developer's Ubuntu package (Q-1257, decided), never added to the repository,
     a package or the lockfile. The script requires an `ffmpeg` binary on `PATH`, and when it is
     missing fails before capture with a message naming `sudo apt install ffmpeg`. There is no
     build check. Its version is recorded in the manifest.
   - Metadata is stripped beyond the encoder defaults, so no machine paths or user names.
   - The script still refuses to run under `CI` or `GITHUB_ACTIONS`.
   - A sibling command `pnpm landing:clips` records only the clips. `pnpm landing:shots` still
     does everything, and `--check` validates the caption files and clip lists without a stack.
5. **Manifest:** clip entries record duration, the video codec, `audio: none`, the captions file
   and its SHA-256, and the FFmpeg version.
6. **Landing build (`tools/docs-site`):**
   - The budget constant gets CR-178's numbers: at most 4 clips, each under 90 s and 6 MB, under
     18 MB in total, marked `// SPEC-Q-1162` and CR-178.
   - The WebM check requires one VP9 video track and refuses any audio track.
   - A captions file whose hash differs from the manifest fails as stale.
   - Every caption sentence is in the claims register and passes the wording, host and
     invented-data checks.
   - Template: still `muted`, no `autoplay`, no `loop`, `preload="none"`, and the reduced-motion
     poster rule; no caption track; a transcript in a `details` element under each clip.
   - Clips are written under content-hashed names.
7. **Serving (Q-1259):**
   - The console's codegen no longer embeds clips. The console build copies them to
     `apps/web/public/welcome/assets/clips/` (git-ignored).
   - `infra/cdk`'s `next-site` construct adds a `welcome/assets/clips/*` behaviour to the assets
     origin: `CACHING_OPTIMIZED`, GET and HEAD only, and a response headers policy with the
     console's security headers. Files are served with `content-type: video/webm` and immutable
     caching.
   - The page, stills and posters stay embedded and served as today.
8. **The regenerated set:** three captioned clips, their posters and the manifest, written only by
   the script and committed unchanged in their own commit. The feature tour's clip blocks and the
   claims register are updated to match.
9. **Docs:**
    - `docs/landing/README.md`: FFmpeg, the memory note, editing the caption files, the reading
      pace, and when to rerun.
    - `docs/runbooks/g9-verification.md`: G9-04 names the FFmpeg prerequisite. G9-08 checks that
      each clip is silent, its captions are readable and match its transcript, the zoom makes the
      named text readable, and each clip is 30 to 90 s, in Chrome, Firefox and Safari (Q-1260).

## Acceptance criteria
- [ ] AC1 `pnpm landing:clips` on a healthy local stack with the kit produces three clips of 30 to
  90 seconds, each with its poster and manifest entry. Each has one VP9 track and no audio track,
  with its captions burned in (REQ-WEB-020, CR-178 sections 1 and 2, Q-1273).
- [ ] AC2 Budget: each committed clip is under 90 s and 6 MB, at most 4, under 18 MB together.
  The landing build fails on a fixture over each limit, and on a WebM with an audio track or a
  non-VP9 video track (unit tests).
- [ ] AC3 Captions: each line's caption covers its step from its start to the next line's start,
  word for word, one sentence at a time, at most two rows of 50 characters (capture unit tests).
  The build fails on a missing captions file and on a captions file whose hash differs from the
  manifest (unit tests).
- [ ] AC4 Captions as page text: every caption sentence is in the claims register with a backing.
  The wording check fails on a caption fixture with release wording, a non-RFC 2606 host, a
  non-kit partner or an X12 transaction set. No line holds a WP, Q or CR id. Every clip step has
  a caption line (unit tests; REQ-WEB-021, Q-1092, Q-1095, ADR-012).
- [ ] AC5 No voice: no text-to-speech package, model, voice file or lexicon is in the repository
  or the lockfile, and no new dependency enters the lockfile (Q-1273).
- [ ] AC6 Tools: no FFmpeg package or binary is in the repository or the lockfile. With no `ffmpeg`
  on `PATH` the script fails before capture with the install message (unit test with an empty
  `PATH`; Q-1257). The manifest records the FFmpeg version.
- [ ] AC7 Zoom: for each caption line the script records the camera's scale and region, and fails
  if the focus region is missing, the scale is outside 1 to 2, or more than one move falls in a
  line. A unit test over the camera plan checks that the text each line's region names is at
  least 16 CSS px tall in the 1280 px frame (CR-178 section 7).
- [ ] AC8 Behaviour on the served page (`welcome.spec.ts`, mock runner): no clip bytes load before
  play. No `video` has `autoplay` or `loop`; each is muted and has no caption track. With reduced
  motion emulated, the poster, steps and transcript show and no `video` is visible. axe finds no
  WCAG 2.2 AA violation in either theme. Every clip control and transcript is keyboard reachable
  (REQ-WEB-007).
- [ ] AC9 Serving: the generated `landing-site.json` holds no WebM. `/welcome/assets/clips/<id>.<hash>.webm`
  answers `video/webm`, `Accept-Ranges: bytes`, a `206` to a range request and the console's
  security headers, signed out (e2e and header tests). The CDK test asserts the clips behaviour,
  its S3 origin, GET and HEAD only, and the headers policy (Q-1259). The page-load bytes per theme
  stay under 2 MB.
- [ ] AC10 Reproducible and local only: the committed set is exactly what the script wrote. The
  manifest check passes. The script refuses to start under `CI` or `GITHUB_ACTIONS`, and the
  repository checks still fail if a workflow names `landing:shots` or `landing:clips`. No file
  from a CI artifact is committed.
- [ ] AC11 G9 runbook: G9-04 and G9-08 carry the caption steps of CR-178 as amended. The G9 report
  test's runbook checks still pass.

## Test plan
- Vitest in `apps/web/test` for the pure capture parts: the caption files as the clip list, the
  camera plan and its limits, reading-pace arithmetic, the caption cues and ASS file, the FFmpeg
  check and arguments.
- Vitest in `tools/docs-site` for the WebM, captions-hash, caption schema, budget and wording
  fixtures.
- Playwright `welcome.spec.ts` on the mock runner for AC8 and AC9; a CDK assertion test for the
  behaviour.
- The capture itself runs once locally to produce the committed set. It is never run in CI.

## Out of scope
Changing any console screen to look better on camera; more than four clips; new stills; an MP4
second source (Q-1260); a voice or any audio; music or sound effects; autoplay; running the
capture in CI; changing `/`, sign-in or the page's structure.

## Frozen contracts
None.

## Size
About 1,800 to 2,300 changed lines. The spec owner allowed one PR of up to about 2,300 changed
lines on 2027-01-01, not counting the committed clips, posters and manifest, and later one PR of
about 4,900 for the narrated version; the silent version is smaller. Ask before going over.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
