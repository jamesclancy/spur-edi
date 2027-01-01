# WP-1006: Narrated, captioned and zoomed landing page clips
Phase: P10 · Packages: apps/web/e2e/landing (clip list from narration, camera and pointer helpers, narration pacing, encode and mux), tools/landing-voice (new private package: local TTS over ONNX Runtime, lexicon lookup, VTT writer), docs/landing (narration sources, lexicon, the regenerated clips, captions, manifest and feature tour blocks, README), tools/docs-site (clip budget, WebM audio check, caption and narration manifest checks, template `track` and transcript, hashed clip names), apps/web (copy clips to `public/`, landing route, `welcome.spec.ts`), infra/cdk (the clips' CloudFront behaviour and headers policy), docs/runbooks (G9-04 and G9-08), root package.json (scripts) · Depends on: WP-1002b, WP-1004
Requirements: REQ-WEB-020 (as changed by CR-178), REQ-WEB-007, REQ-WEB-018, REQ-WEB-021; CR-178; Q-1161, Q-1162 (clip parts superseded by CR-178); Q-1257, Q-1258, Q-1259, Q-1260; ADR-009, ADR-012; Q-1092, Q-1095

## Goal
The three landing clips (build a route, edit a mapping, track a document) become narrated
walkthroughs of 45 to 75 seconds. A local voice explains each step as it happens. Captions follow
the voice, and the camera zooms to the part of the screen each step is about. Everything still
comes from one script run locally against the real console and the starter kit: the voice, the
captions, the zoom and the mix. Nothing is edited by hand. The clips are served as static files
with byte ranges, not embedded in the server bundle. The build refuses a clip, caption file or
narration that does not match the manifest.

## Inputs
CR-178 (the whole proposal, approved by merging its PR); the spec owner's decisions of 2027-01-01
(voice, Q-1257, size) and the readings of Q-1258 to Q-1260.
WP-1002 and WP-1002b: the capture script, shot and clip lists, manifest, `whenHydrated` and
`chooseFile`. WP-1001: the landing build, WebM header reader and budget. WP-1004: serving under
`/welcome`, `proxy.ts` and `welcome.spec.ts`. WP-1003: the claims register and wording checks.
The `onnx-community/Kokoro-82M-v1.0-ONNX` model card and the model's `config.json`, and for the
fallback the `rhasspy/piper-voices` `en_US-ljspeech` model card and `.onnx.json` config (data
only); the CMU Pronouncing Dictionary.

## Inference clean room (spec owner rule, 2027-01-01)
Like the EDI clean-room rule in AGENTS.md: never clone, open, search or copy the code of Kokoro,
`kokoro`, `kokoro-js`, StyleTTS 2, Piper, `misaki` or any other inference or text-to-phoneme code
for these models. Use only the published model weights and voice files, downloaded by pinned
SHA-256, and write Spur's own inference on `onnxruntime-web` from the inputs and outputs the model
cards document (CR-178 section 9). If the documented interface is not enough to write the
inference without reading their code, stop and raise a question in `specs/questions/`; do not read
it. List in the PR description the model cards and config files consulted.

## Deliverables
1. **Spike, first commit.** Record in the PR which zoom method holds on the three flows: CSS
   transforms during capture, or device-scale-2 recording cropped by FFmpeg (CR-178 section 7).
   Also record whether Chromium's capture gives usable picture quality at the new bitrate. The
   rest of the package uses the method picked.
2. **`tools/landing-voice`** (new private workspace package; dev dependency `onnxruntime-web` only):
   - `synthesise(lines, voice)` returns mono 24 kHz PCM per line and its duration.
   - The model and voice files download on first use into `~/.cache/spur/voices/`, each checked
     against a SHA-256 pinned in code. A mismatch or an offline cache miss fails with the file name.
     They are never committed.
   - Text to phonemes is a lexicon lookup over `docs/landing/narration/lexicon.yaml`; no eSpeak NG
     or `phonemizer` package. It fails on any word missing from the lexicon and lists them all.
   - A WebVTT writer: cue text is each line word for word, split to at most two lines of 42
     characters and cues of 1 to 7 seconds, with times from the measured durations.
   - The voice is Kokoro-82M with the US voice `af_heart` (spec owner decision). Piper's
     `en_US-ljspeech` is behind the same interface as the fallback. Both inferences are Spur's own
     code, written under the inference clean room above.
3. **Narration sources:** `docs/landing/narration/<clip-id>.yaml` for the three clips (Zod schema:
   clip, voice, lines with step, say, focus, optional pauseAfterMs), and `lexicon.yaml`. The
   lexicon is converted from CMUdict by a script in `tools/landing-voice`, with hand-written
   entries for product words marked as such and CMUdict's licence notice kept (Q-1258). Lines are
   written as audio description: every action on screen is said in its line. No WP, Q or CR id.
   No release wording. Invented kit data only.
4. **Capture changes in `apps/web/e2e/landing`:**
   - The clip list takes its steps from the narration files.
   - A camera helper: focus regions per clip, eased moves of 500 to 900 ms with a hold of at least
     1.5 s, at most one move per line, zoom of 1 to 2 times, opening and closing on the full screen.
   - A pointer highlight drawn by the capture only.
   - Pacing: each step's action starts with its line, and the next line waits for both the action
     and the audio. No fixed sleeps for readiness (WP-1002b).
   - Frame 1280 by 800. The 1024 by 640 fallback goes away.
5. **Encode and mix:**
   - VP9 two-pass for the picture. The voice track is assembled from the line audio at the
     measured offsets, normalised to -16 LUFS integrated with true peak under -1.5 dBTP, and encoded
     to Opus mono 48 kHz at 32 to 48 kbit/s. Both are muxed into `<id>.webm`, and `<id>.vtt` is
     written beside it.
   - FFmpeg is the developer's Ubuntu package (Q-1257, decided), never added to the repository,
     a package or the lockfile. The script requires an `ffmpeg` binary on `PATH`, and when it is
     missing fails before capture with a message naming `sudo apt install ffmpeg`. There is no
     build check. Its version is recorded in the manifest.
   - Metadata is stripped beyond the encoder defaults, so no machine paths or user names.
   - The script still refuses to run under `CI` or `GITHUB_ACTIONS`.
   - A sibling command `pnpm landing:clips` records only the clips. `pnpm landing:shots` still
     does everything, and `--check` validates the narration, lexicon and clip lists without a stack.
6. **Manifest:** clip entries record duration, video codec, audio codec, channels, sample rate,
   measured loudness, the VTT file and its hash, the narration file's SHA-256, the voice, and the
   engine, model and FFmpeg versions. `audio: none` goes away.
7. **Landing build (`tools/docs-site`):**
   - The budget constant gets CR-178's numbers: at most 4 clips, each under 90 s and 6 MB, under
     18 MB in total, marked `// SPEC-Q-1162` and CR-178.
   - The WebM check requires exactly one VP9 video track and one Opus audio track.
   - Each clip's VTT parses, and its cues equal its narration lines in order.
   - A narration file whose hash differs from the manifest fails as stale.
   - Every narration line is in the claims register and passes the wording, host and invented-data
     checks.
   - Template: `muted` dropped; `<track kind="captions" srclang="en" label="English" default>`
     added; a transcript in a `details` element under each clip; still no `autoplay`, no `loop`,
     `preload="none"`, and the reduced-motion poster rule.
   - Clips are written under content-hashed names.
8. **Serving (Q-1259):**
   - The console's codegen no longer embeds clips. The console build copies them to
     `apps/web/public/welcome/assets/clips/` (git-ignored).
   - `infra/cdk`'s `next-site` construct adds a `welcome/assets/clips/*` behaviour to the assets
     origin: `CACHING_OPTIMIZED`, GET and HEAD only, and a response headers policy with the
     console's security headers. Files are served with `content-type: video/webm` and immutable
     caching.
   - The page, stills, posters and VTT stay embedded and served as today.
9. **The regenerated set:** three narrated clips, their posters, VTT files and the manifest, written
   only by the script and committed unchanged in their own commit. The feature tour's clip blocks
   and the claims register are updated to match.
10. **Docs:**
    - `docs/landing/README.md`: installing the FFmpeg LGPL build, the voice cache, the memory note,
      editing narration and the lexicon, and when to rerun.
    - `docs/runbooks/g9-verification.md`: G9-04 names the TTS and FFmpeg prerequisites. G9-08 checks
      that the sound plays, the captions show and follow the voice, the words match the transcript,
      the zoom makes the named text readable, and each clip is under 90 s, in Chrome, Firefox and
      Safari, recording Safari's result with sound (Q-1260).

## Acceptance criteria
- [ ] AC1 `pnpm landing:clips` on a healthy local stack with the kit produces three clips of 45 to
  90 seconds, each with its poster, VTT and manifest entry. Each has one VP9 and one Opus track,
  and its loudness is within ±1 LU of -16 LUFS (REQ-WEB-020, CR-178 sections 1, 2 and 8).
- [ ] AC2 Budget: each committed clip is under 90 s and 6 MB, at most 4, under 18 MB together.
  The landing build fails on a fixture over each limit, and on a WebM with no audio track, two
  audio tracks, a non-Opus audio track or a non-VP9 video track (unit tests).
- [ ] AC3 Captions: each clip's VTT cues equal its narration lines in order, with at most two lines
  of 42 characters and cues of 1 to 7 s. The build fails on a missing VTT, on a cue that differs
  from the narration and on a narration file whose hash differs from the manifest (unit tests;
  WCAG 1.2.2).
- [ ] AC4 Narration as page text: every narration line is in the claims register with a backing.
  The wording check fails on a narration fixture with release wording, a non-RFC 2606 host, a
  non-kit partner or an X12 transaction set. No line holds a WP, Q or CR id. Every clip step has
  a narration line (unit tests; REQ-WEB-021, Q-1092, Q-1095, ADR-012, WCAG 1.2.5).
- [ ] AC5 Voice: synthesis runs locally with no network request once the cache is filled (test
  with networking blocked after warm-up). A model or voice file with the wrong SHA-256 is refused.
  A word missing from the lexicon fails before capture, listing every missing word (unit tests).
  No eSpeak NG or `phonemizer` package is in the lockfile.
- [ ] AC6 Licences and tools: `onnxruntime-web` and its dependencies pass the license and osv
  gates. No FFmpeg package or binary, and no Kokoro, StyleTTS 2, Piper or `misaki` package, is in
  the repository or the lockfile. With no `ffmpeg` on `PATH` the script fails before capture with
  the install message (unit test with an empty `PATH`; Q-1257). The manifest records the engine,
  model, voice and FFmpeg versions. The PR lists the model cards and configs consulted and no
  inference code (inference clean room).
- [ ] AC7 Zoom: for each narration line the script records the camera's scale and region, and
  fails if the focus region is missing, the scale is outside 1 to 2, or more than one move falls
  in a line. A unit test over the camera plan checks that the text each line's region names is at
  least 16 CSS px tall in the 1280 px frame (CR-178 section 7).
- [ ] AC8 Behaviour on the served page (`welcome.spec.ts`, mock runner): no clip bytes load before
  play. No `video` has `autoplay`, `loop` or `muted`. After a click on play the clip plays, is not
  muted, and its caption track is showing with cues. With reduced motion emulated, the poster,
  steps and transcript show and no `video` is visible. axe finds no WCAG 2.2 AA violation in either
  theme. Every clip control and transcript is keyboard reachable (REQ-WEB-007).
- [ ] AC9 Serving: the generated `landing-site.json` holds no WebM. `/welcome/assets/clips/<id>.<hash>.webm`
  answers `video/webm`, `Accept-Ranges: bytes`, a `206` to a range request and the console's
  security headers, signed out (e2e and header tests). The CDK test asserts the clips behaviour,
  its S3 origin, GET and HEAD only, and the headers policy (Q-1259). The page-load bytes per theme
  stay under 2 MB.
- [ ] AC10 Reproducible and local only: the committed set is exactly what the script wrote. The
  manifest check passes. The script refuses to start under `CI` or `GITHUB_ACTIONS`, and the
  repository checks still fail if a workflow names `landing:shots` or `landing:clips`. No file
  from a CI artifact is committed.
- [ ] AC11 G9 runbook: G9-04 and G9-08 carry the audio and caption steps of CR-178 section 8. The
  G9 report test's runbook checks still pass.

## Test plan
- Vitest in `tools/landing-voice`: lexicon lookup and missing words, the CMUdict conversion table,
  the VTT writer (splitting, cue limits, times), SHA-256 pinning, offline behaviour with a fake
  cache. One slow test synthesises a short line with the real model when the cache is present,
  and is skipped otherwise.
- Vitest in `apps/web/test` for the pure capture parts: the narration schema, the camera plan and
  its limits, pacing arithmetic, the FFmpeg build check, the loudness and audio-offset plan.
- Vitest in `tools/docs-site` for the new WebM, VTT, narration-hash, budget and wording fixtures.
- Playwright `welcome.spec.ts` on the mock runner for AC8 and AC9; a CDK assertion test for the
  behaviour.
- The capture itself runs once locally to produce the committed set. It is never run in CI.

## Out of scope
Changing any console screen to look better on camera; more than four clips; new stills; an MP4
second source (Q-1260); a cloud voice; music or sound effects; autoplay; running the capture in CI;
changing `/`, sign-in or the page's structure.

## Frozen contracts
None.

## Size
About 1,800 to 2,300 changed lines. The spec owner allowed one PR of up to about 2,300 changed
lines on 2027-01-01, not counting the committed clips, posters, captions (VTT), manifest, the
generated lexicon and the lockfile. Ask before going over.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
