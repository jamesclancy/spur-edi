# Landing page sources

Not published: the landing build reads `landing.yaml` and the files it names, never this note.

## Screenshots and clips

Every image under `assets/shots/` and every clip and poster under `assets/clips/` is made by one
script from the real console against the starter kit, run locally:

```sh
pnpm landing:shots
```

No set is committed yet, so the feature tour is text only until someone takes the first set.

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

- `pnpm landing:shots --check` checks the shot and clip lists and the kit data without a stack.

The shot and clip lists, with each image's alt text and each clip's caption and steps, are in
`apps/web/e2e/landing/shot-list.ts`. When a set is committed, add an image or clip block to the
feature tour in `landing.yaml` for each entry, using that text; the build checks it.

## When to rerun it

After any change to a screen in the shot list, and after a change to the shot list itself. Commit
the new images, clips and manifest together, unchanged. The landing build refuses any image or clip
that is not in the manifest or whose bytes differ from it, so a file added or edited by hand fails
the build.
