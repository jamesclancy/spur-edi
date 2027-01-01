# Landing page sources

Not published: the landing build reads `landing.yaml` and the files it names, never this note.

## Screenshots and clips

Every image under `assets/shots/` and every clip and poster under `assets/clips/` is made by one
script from the real console against the starter kit:

```sh
pnpm landing:shots
```

It starts its own local stack on random ports (about 12 GB of memory), creates a fresh tenant,
imports the starter kit, drops the kit's sample files, runs the kit routes and waits until every
file is delivered. Then it photographs each screen of the shot list in the light and dark themes,
records each clip, and writes the files and `assets/shots/manifest.json`. On any problem (an error
page, a missing element, an image or clip over budget) it writes nothing.

- `pnpm landing:shots --check` checks the shot and clip lists and the kit data without a stack.
- `E2E_STACK_URL=http://localhost:3000 pnpm landing:shots` uses a stack that is already running
  (see `apps/web/e2e/stack-run.ts`).

The shot and clip lists, with each image's alt text and each clip's caption and steps, are in
`apps/web/e2e/landing/shot-list.ts`. `landing.yaml` must use that text; the build checks it.

## When to rerun it

After any change to a screen in the shot list, and after a change to the shot list itself. Commit
the new images, clips and manifest together. The landing build refuses any image or clip that is
not in the manifest or whose bytes differ from it, so a file added or edited by hand fails the build.
