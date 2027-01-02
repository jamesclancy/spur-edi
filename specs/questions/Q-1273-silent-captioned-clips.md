# Q-1273: Silent landing clips with captions burned in

- Raised by: Builder (WP-1006), 2027-01-02
- Spec: CR-178; section 14 REQ-WEB-020; section 17 G9; WP-1006
- Status: answered

## Question

CR-178 made the landing clips narrated walkthroughs, voiced by a local text-to-speech engine, with
a WebVTT caption track. After hearing the narrated clips, the spec owner found the synthetic voice
still sounded artificial. Should the clips keep the voice, or go back to silent clips, and if
silent, how do the captions reach the viewer?

## Facts

- The script's wording was reworked and the Kokoro voice tuned (speed, pauses, flapped t). The
  spec owner judged the result still too synthetic.
- A silent clip needs its words on screen. A WebVTT track shows only when the player renders it,
  and viewers often watch a silent clip without turning captions on.
- Without a voice there is nothing to time the captions to, so the capture needs another rule.
- The voice brought a dev dependency (`onnxruntime-web`, about 150 MB per install), a downloaded
  model, a pronunciation lexicon from CMUdict, and the open questions Q-1258 and Q-1261.

## Options

- **(a)** Keep the narration and tune further.
- **(b)** Silent clips with a WebVTT caption track, on by default.
- **(c)** Silent clips with the captions burned into the picture, and the same text as a
  transcript under the clip; no caption track.

## Decision

Decided by the spec owner on 2027-01-02: option (c). The clips are silent, with their captions
burned into the picture; the narration audio and the text-to-speech voice are dropped.

- The clips have no audio track and the page's `<video>` is `muted` again. There is no WebVTT
  track; the transcript under each clip and the steps in its text alternative stay, for screen
  readers and for anyone who cannot watch.
- The caption text lives in `docs/landing/captions/<clip>.yaml`, word for word the approved
  scripts, and passes the same wording, invented-data and claims checks as the page.
- Each line stays on screen for its reading time: its length at 15 characters a second, at least
  2 and at most 8 seconds, plus its pause, or longer when its step's action or camera move takes
  longer. It shows from its step's start until the next line starts, one sentence at a time, in a
  lower-third box of at most two rows of 50 characters: white DejaVu Sans on near-black, readable
  over either console theme.
- The capture burns the captions in with FFmpeg's libass while encoding VP9 (the FFmpeg rule of
  Q-1257 stands: the Ubuntu binary on PATH, never in the repository). Burning in after the
  recording avoids the recorder's lossy pass, so the text stays sharp.
- Length: each clip 30 to 90 seconds (the 45-second minimum was set for narration; reading-pace
  captions need no padding). Size: within CR-178's budget (at most 4 clips, each under 6 MB, under
  18 MB in total).
- `tools/landing-voice`, the Kokoro and Piper pins and downloads, `onnxruntime-web` and its
  lockfile entries, the lexicon and the CMUdict conversion are removed. Q-1258 and Q-1261 are moot.
  Q-1259 (static serving) and Q-1260 (WebM only) stand.

Implemented in WP-1006, marked `SPEC-Q-1273` in `tools/docs-site/src/landing/captions.ts` and
`apps/web/e2e/landing/overlay.ts`.
