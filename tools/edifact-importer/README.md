# @spur/edifact-importer

Reads the UNECE UN/EDIFACT directory files and generates one grammar per message plus the code
lists (WP-111, REQ-GRM-011). The generated D.96A pack lives in
`packages/grammar-packs/edifact/D96A/` with its `manifest.json`. The UNECE files themselves are
never committed (Q-031, amended 2026-12-22).

## Regenerating the D96A pack

Either let the fetch script download the release into the git-ignored cache
`tools/edifact-importer/.cache/D96A/`, check every file against the manifest and import:

```sh
pnpm --filter @spur/edifact-importer fetch-import -- --release D96A
```

or, when unece.org refuses the download (it challenges automated clients with HTTP 403),
download the release in a browser from the UNECE D.96A directory page, put the files in one
folder and import from there:

```sh
pnpm --filter @spur/edifact-importer run import -- --release D96A \
  --source ~/Downloads/d96a --out packages/grammar-packs/edifact/D96A
```

`run` is needed because `import` is also a built-in pnpm command (Q-209). The folder holds the
files as UNECE publishes them; the import reads `TRMD.ZIP` (messages), `TRSD.ZIP` (segments),
`TRCD.ZIP` (composites), `TRED.ZIP` (data elements), `UNCL.ZIP` and `UNSL.ZIP` (code lists) and
`PART4_D.ZIP` (syntax rules, for UNH, UNT and UNS). `AUDIT-D.96A`, `CONTENTD.96A`, `D100_D.96A`,
`PART2_D.ZIP`, `PART3_D.ZIP` and `README.TXT` are checked when present and otherwise not needed.

Both commands refuse source files whose SHA-256 differs from the manifest. For a new download
whose checksums legitimately differ, add `--accept-sources`; the manifest then records the new
checksums. Commit the regenerated pack and manifest together; the PR says why they changed.

## Contract check

`pnpm --filter @spur/grammar-packs test:contract` always checks every committed file against the
manifest. Where the sources are present (the cache above, or `SPUR_EDIFACT_SOURCE_D96A=<folder>`)
it also regenerates the pack into a temporary folder and fails on any byte difference; otherwise
it reports the regeneration as skipped.
