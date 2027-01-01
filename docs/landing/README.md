# Landing page sources

Not published: the landing build reads `landing.yaml` and the files it names, never this note.

## Screenshots and clips

Every image under `assets/shots/` and every clip and poster under `assets/clips/` is made by one
script from the real console against the starter kit, run locally:

```sh
pnpm landing:shots
```

It starts its own local stack on random ports, creates a fresh tenant, imports the starter kit,
drops the kit's sample files, runs the kit routes and waits until every file is delivered. Then it
photographs each screen of the shot list in the light and dark themes, records each clip, and
writes the files and `assets/shots/manifest.json`, which records each file's size, SHA-256, the
commit the script ran from and the capture time. On any problem (an error page, a missing element,
an image or clip over budget) it writes nothing.

The script runs locally only: it refuses to start the capture when `CI` or `GITHUB_ACTIONS` is set,
and the repository checks fail if a workflow names it.

### Before you run it

- **Memory:** the stack, `pnpm dev` and the browser need about 12 GB of free memory. Check with
  `free -g` first.
- **Stop the demo stack**, and any other local Spur stack, first. The capture starts its own stack
  and needs the memory.
- **Podman:** the stack runner calls `docker compose`. With Podman, start the user socket
  (`systemctl --user start podman.socket`), have a `docker` command that talks to it (the Docker
  CLI with the compose plugin, or `podman-docker`), and set:

  ```sh
  export DOCKER_HOST=unix:///run/user/$(id -u)/podman/podman.sock
  export TESTCONTAINERS_RYUK_DISABLED=true
  ```

- **FFmpeg:** the clips are encoded and mixed with the FFmpeg from Ubuntu, a system program on
  `PATH` that is never added to the repository: `sudo apt install ffmpeg`. Without it the script
  stops before the capture and says so.
- **The voice cache:** the narration is spoken by a local voice (Kokoro-82M with the `af_heart`
  voice, run by `tools/landing-voice`). The first run downloads the model and voice files, pinned
  by SHA-256, into `~/.cache/spur/voices` (or the folder `SPUR_VOICE_CACHE` names), about 93 MB;
  later runs make no network request for the voice. A file whose hash differs is refused. Nothing
  from the cache is committed.
- `pnpm landing:shots --check` checks the shot and clip lists, the kit data, the narration, the
  lexicon and the camera plan without a stack.

The shot and clip lists, with each image's alt text and each clip's caption, are in
`apps/web/e2e/landing/shot-list.ts`. The feature tour in `landing.yaml` has an image or clip block
for each entry, using that text; the build checks it, so a changed alt text, caption or step in the
shot list needs the same change there.

## Narrated clips

Each clip is a narrated walkthrough of 45 to 90 seconds, with a caption track and a transcript.
`pnpm landing:clips` records only the clips and keeps the committed stills; `pnpm landing:shots`
records both. The clip's words live in `narration/<clip>.yaml`: four to eight lines, each with its
`step` (the scripted action it goes with), what is said (`say`), the `focus` region the camera
zooms to (defined in `apps/web/e2e/landing/camera.ts`), and an optional pause after it. The first
sentence of each line is the clip's step in the text alternative, so the clip blocks in
`landing.yaml` list them; every sentence said is page text and needs an entry in `claims.yaml`.

The voice reads words through `narration/lexicon.yaml`: each word's ARPAbet pronunciation, from
CMUdict (BSD-2-Clause) or written by hand (`hand: true`) for product words. After a narration edit,
run `pnpm --filter @spur/landing-voice run lexicon` to add the new words from CMUdict; it lists any
word CMUdict does not have, which then needs a hand entry. The capture fails before it starts on a
word missing from the lexicon.

The script paces each clip to its voice: a step's action starts with its line and the next line
waits for both. It then mixes the voice in at the measured times, normalised to -16 LUFS, encodes
the picture to VP9 and the voice to Opus, writes the WebVTT captions from the narration and checks
loudness, length and size.

## When to rerun it

After any change to a screen in the shot list, after a change to the shot list itself, and, for
the clips (`pnpm landing:clips`), after a change to a narration file or the lexicon. The manifest
records each narration file's hash, so an edited narration without a new capture fails the build. Commit
the new images, clips, caption files and manifest together, unchanged. The landing build refuses any image or clip
that is not in the manifest or whose bytes differ from it, so a file added or edited by hand fails
the build.
