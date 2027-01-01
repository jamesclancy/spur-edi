# G9 verification runbook

The steps of Gate G9 (section 17) that a person runs on the public landing page: the
clean-checkout builds (item 1), the served page signed out on a clean local stack (item 3), the
manual keyboard, reduced motion and screen-reader passes and clip playback in three browsers
(item 4), the regenerated screenshot set (item 5) and the reading of the review table (item 6).
Everything else in G9 is proved by tests that CI runs on every commit of `main`; the
[G9 report](../../specs/gates/G9-report.md) lists them. Every step runs on a local machine or
reads GitHub; none needs AWS credentials.

Roles: the **operator** runs the commands and fills in the report; the **reviewer** does the
manual passes, and may be the operator; the **spec owner** reads the review table and decides G9.

Rules for every step:

- Use one commit of `main` (`<sha>`) for every step, and write it in the G9 report.
- A step that fails stops the steps that depend on it: record the failure in the G9 report and
  open a question.
- The landing page holds invented data only, so its text may be quoted. Never paste tokens,
  cookies or secrets into the report.
- Nothing here publishes or tags anything. G9 releases nothing: no page calls the product released
  or production-ready.
- Screenshots and clips are made on a local machine only, never in GitHub Actions, and never
  taken from a CI artifact.

## Steps

### G9-01 CI on the gate commit ran and passed the G9 suites

- **Command**: `gh run list --workflow ci --commit <sha> --json databaseId,event,conclusion` (the
  `push` run on `main`), then
  `gh run view <id> --json jobs --jq '.jobs[] | [.name, .conclusion] | @tsv'`.
- **Who**: operator.
- **Expected**: the `push` run's conclusion is `success`, and every job is `success`, among them
  the `verify` shards (the landing build, link, budget, manifest, claims register, role table,
  wording and invented-data tests in `tools/docs-site`; the G9 report check
  `tools/docs-site/test/g9-report.test.ts`; the `/welcome` route tests in `apps/web`; the
  workflow check that no workflow runs the capture; the license gate), the five `web e2e` shards
  (`e2e/landing.spec.ts` and `e2e/welcome.spec.ts`: axe in both themes, keyboard, reduced motion,
  headers, cookies, requests and budget) and `osv-scanner`.
- **Evidence**: the run id and the job list, pasted in the report's "Automated checks" section.

### G9-02 Build the guide, the landing page and the console from a clean checkout

- **Command**: in an empty folder, `git clone <repository> spur && cd spur && git checkout <sha>`,
  then `pnpm install --frozen-lockfile`, `pnpm docs:build`, `pnpm landing:build`,
  `cp tools/docs-site/dist-landing/manifest.json /tmp/landing-1.json`, `pnpm landing:build` again,
  `cmp /tmp/landing-1.json tools/docs-site/dist-landing/manifest.json`,
  `pnpm exec turbo run build --filter=@spur/web`, `pnpm license:check`, and
  `git log --oneline <g8-sha>..<sha> -- pnpm-lock.yaml`, where `<g8-sha>` is the commit the G8
  report names.
- **Who**: operator.
- **Expected**: each build exits 0 and prints no problem, so every guide link on the page
  resolves to a page and anchor in the guide index; the two landing manifests are identical, so
  the build is deterministic; `pnpm landing:build` prints each file, each clip duration and the
  totals per theme within the budget; `pnpm license:check` exits 0; the `git log` lists only the
  commit that added the capture's voice runtime (`onnxruntime-web`, dev-only, in
  `tools/landing-voice`; CR-178) and no other dependency entered the lockfile in P10. The osv gate
  result is the `osv-scanner` job of G9-01.
- **Evidence**: the last lines of each command's output, the `cmp` result and the `git log`
  output.

### G9-03 Run the console journeys of the landing page

- **Command**: on a checkout of `<sha>`, `pnpm test:e2e` (no stack needed).
- **Who**: operator.
- **Expected**: every test passes, among them `e2e/landing.spec.ts` and `e2e/welcome.spec.ts`:
  `/welcome` loads signed out with the security headers, no script, no cookie and no request to
  another origin; axe finds no WCAG 2.2 AA violation in either theme; Tab reaches every link and
  clip control and transcript with visible focus; clips play with sound only after play, with
  their captions showing, and are served from their static path with byte ranges; with reduced
  motion each clip shows its poster, steps and transcript.
- **Evidence**: the Playwright summary line (passed, failed, flaky counts), and each failing or
  flaky test name.

### G9-04 Regenerate the screenshots from the reviewed commit

This step waits on the spec owner's go-ahead: the capture needs about 12 GB of free memory.

- **Prerequisites**: FFmpeg from Ubuntu on `PATH` (`sudo apt install ffmpeg`; never added to the
  repository), and the local voice cache: the first run downloads the pinned voice model files
  (about 93 MB) into `~/.cache/spur/voices`, or `SPUR_VOICE_CACHE`, and later runs make no
  network request for the voice. See `docs/landing/README.md`.
- **Command**: on a local machine, never in GitHub Actions, on a checkout of `<sha>` with Podman
  or Docker, nothing else of Spur running, and `free -g` showing about 12 GB available:
  `pnpm landing:shots --check`, then `pnpm landing:shots`. Read `docs/landing/README.md` first.
  Commit the images, clips, caption files and `docs/landing/assets/shots/manifest.json` the script
  writes, all together and unchanged, in a pull request; add an image or clip block to the feature
  tour for each entry with the text of `apps/web/e2e/landing/shot-list.ts` and, for a clip, the
  first sentence of each line of its narration in `docs/landing/narration/`. Then open each still
  next to the console screen it claims to show, and play each clip, with sound, next to its
  caption, steps and transcript.
- **Who**: operator, with the spec owner's go-ahead.
- **Expected**: the script writes every shot in light and dark, every clip and its poster, and a
  manifest whose commit is `<sha>`; `pnpm landing:build` passes with the set, so each file matches
  its manifest and the stills and clips are in budget; each still shows the screen its alt text
  names, with invented data only; each clip shows its steps in order, as its caption and text
  alternative say.
- **Record**: the commit the manifest names; the capture time; the number of stills per theme and
  of clips; the still and clip totals per theme from `pnpm landing:build`; for each shot and clip,
  whether it matches its screen or its caption and steps, and any that do not; the pull request
  that committed the set.
- **Evidence**: the record above, pasted in the report under item 5.

### G9-05 Check the served page signed out on a clean local stack

- **Command**: on a checkout of `<sha>` after `pnpm stack:reset` and `rm -rf .data` (or a fresh
  clone), `pnpm dev`, then `pnpm stack:health` in a second terminal. In a private browser window
  with no Spur cookie, open `http://localhost:3000/welcome` with the browser's network panel open,
  once with the system in the light theme and once in the dark. Then
  `curl -sI http://localhost:3000/welcome/index.html`, `curl -sI http://localhost:3000/` and
  `curl -sI http://localhost:3000/t/acme/`.
- **Who**: reviewer.
- **Expected**: `pnpm stack:health` reports every service healthy; `/welcome` opens the landing
  page, not the sign-in; every request in the network panel goes to `localhost:3000`, with no
  font, analytics, tracker or CDN, and no clip loads until it is started; the page sets no cookie;
  the headers include the console's content security policy; `/` and `/t/acme/` still send a
  signed-out visitor to sign-in; the sign-in page and the guide home each link to the page once;
  each guide link on the page opens its guide page under `/docs`.
- **Evidence**: the three `curl` header blocks, the count of requests and their origins per theme,
  and the cookie list (empty).

### G9-06 Keyboard-only and reduced-motion pass in both themes

- **Command**: on the page of G9-05, put the mouse away. Press Tab from the address bar through
  the whole page, then Shift+Tab back, in the light theme and then the dark. Start and stop each
  clip with the keyboard. Then turn on reduced motion in the operating system (or the browser's
  rendering settings) and reload.
- **Who**: reviewer.
- **Expected**: the skip link comes first and moves focus to the main content; every link and
  every clip control is reached in reading order with a visible focus ring in both themes; no
  focus is trapped; each clip plays muted and only when started; with reduced motion each clip's
  poster shows in place of the video, and nothing moves.
- **Record**: the browser and its version; the operating system; for each theme, the number of
  Tab stops and any element that was skipped, reached out of order or had no visible focus; for
  reduced motion, each clip and whether its poster showed.
- **Evidence**: the record above, pasted in the report under item 4.

### G9-07 Screen reader pass

- **Command**: on the page of G9-05, with a screen reader (NVDA or JAWS on Windows, VoiceOver on
  macOS, or Orca on Linux), read the page from the top, list its headings and landmarks, move
  through its links, and reach the diagram and each clip.
- **Who**: reviewer.
- **Expected**: the page language and title are read; there is one level-1 heading and one
  level-2 heading per part, in order (use cases, who can use it, feature tour, how it works, get
  started); each link's text says where it goes; the role table is read as a table with its
  headers; the diagram is read by its title and description and the list beneath says the same;
  each clip is announced as a video with its caption and its steps.
- **Record**: the screen reader and its version, the browser and the operating system; the
  headings and landmarks as announced; each place where what was read was missing, unclear or
  out of order.
- **Evidence**: the record above, pasted in the report under item 4.

### G9-08 Play each clip in Chrome, Firefox and Safari

If no clip is committed yet (G9-04 not run), record "no clips" and skip the rest of this step.

- **Command**: on the page of G9-05, in the current release of Chrome, Firefox and Safari, with
  sound on, start each clip with its play control, let it play to the end, and check its sound,
  captions, transcript and steps.
- **Who**: reviewer.
- **Expected**: each clip plays in each browser with no plug-in and no script, with sound, only
  after its play control is pressed, under 90 seconds; before it is started, only its poster shows.
  The captions show and follow the voice; the words spoken match the transcript; the zoom makes
  the text each step names readable; the clip shows the steps its text alternative lists, in
  order.
- **Record**: each browser and its version; for each clip, whether it played with sound (Safari's
  result in particular, since the clips are WebM only), whether the captions showed and kept time
  with the voice, whether the words matched the transcript, whether the zoomed text was readable,
  its length, and any difference from its caption, steps or transcript.
- **Evidence**: the record above, pasted in the report under item 4.

### G9-09 Read the review table

- **Command**: read the "Review table" of the G9 report and, for a sample of at least ten rows,
  open the sentence on the page next to the cited test or code.
- **Who**: spec owner.
- **Expected**: every sentence and every role table row has a row; every contradiction is fixed
  or recorded with a question; the sampled sentences match the cited test or code; nothing on the
  page calls the product released or production-ready, and the clean-room and invented-data scans
  passed in G9-01.
- **Evidence**: the rows sampled and any disagreement, in the report under item 6.
