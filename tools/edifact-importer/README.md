# @spur/edifact-importer

Reads the UNECE UN/EDIFACT directory files and generates one grammar per message plus the code
lists (WP-111, REQ-GRM-011). The importer keeps the CLI, the downloads, the checksums, the ZIP
reading and the file writing; the release configurations, the parsing and the generation live in
`packages/edifact-directory`, which has no I/O and runs in a browser too (WP-915).

**Spur does not ship any generated directory pack** (Q-1095). The UNECE directory licence does not
allow modifying the directory and distributing it, and a generated pack copies its names,
descriptions and code meanings. Generate the pack yourself, from your own UNECE download, on the
machine that uses it. Neither the UNECE files nor the generated pack are ever committed: the
download cache `tools/edifact-importer/.cache/` and every `packages/grammar-packs/edifact/<release>/`
folder (such as `D96A/`) are git-ignored.

## Generating the D96A pack

Download the D.96A release in a browser from the UNECE D.96A directory page, put the files in one
folder and import from there:

```sh
pnpm --filter @spur/edifact-importer run import -- --release D96A --source ~/Downloads/d96a
```

This writes the pack to `packages/grammar-packs/edifact/D96A/`, with its `manifest.json`. Add
`--out <folder>` to write it somewhere else. `run` is needed because `import` is also a built-in
pnpm command (Q-211). The folder holds the files as UNECE publishes them; the import reads
`TRMD.ZIP` (messages), `TRSD.ZIP` (segments), `TRCD.ZIP` (composites), `TRED.ZIP` (data
elements), `UNCL.ZIP` and `UNSL.ZIP` (code lists) and `PART4_D.ZIP` (syntax rules, for UNH, UNT and
UNS). `AUDIT-D.96A`, `CONTENTD.96A`, `D100_D.96A`, `PART2_D.ZIP`, `PART3_D.ZIP` and `README.TXT`
are checked when present and otherwise not needed.

Or let the fetch script download the release into the cache, check it and import it into the
same default folder (unece.org often refuses automated clients with HTTP 403; then use the
browser download above):

```sh
pnpm --filter @spur/edifact-importer fetch-import -- --release D96A
```

Both commands check every source file's SHA-256: against the pack's `manifest.json` when the
output folder already holds a pack, otherwise against the checksums of the published release
recorded in `packages/edifact-directory/src/releases.ts`. For a download whose checksums legitimately differ, add
`--accept-sources`; the manifest then records the new checksums.

## Generating the D01B pack

D.01B (Q-969) is generated from your own browser download of the UNECE D.01B directory page,
plus two files of the D.96A download: D.01B ships its syntax rules (D422) only as PDF and has no
service code list, so UNH, UNT and UNS and the service codes come from the D.96A `PART4_D.ZIP`
and `UNSL.ZIP` (the same syntax version 3 service segments as the D96A pack). Put those two files
in the folder with the D.01B files, then:

```sh
pnpm --filter @spur/edifact-importer run import -- --release D01B --source ~/Downloads/d01b
```

This writes `packages/grammar-packs/edifact/D01B/` with its own `manifest.json`. The import reads
`EDMD.ZIP` (messages), `EDSD.ZIP` (segments), `EDCD.ZIP` (composites), `EDED.ZIP` (data
elements) and `UNCL.ZIP` (code lists) as the D.01B download names them (checked against a real
download, Q-1117); `AUDIT01B.TXT`, `CONTENT.TXT`, `D100.TXT`, `LICENAGR.TXT` and `PART2.ZIP` to
`PART4.ZIP` are checked when present. The interactive directory (`IDMD.ZIP`, `IDSD.ZIP`,
`IDCD.ZIP`) and `PKUNZIP.EXE` are never read; do not run the `.EXE`. Compared with D.96A, the
D.01B segment directory adds a repeat count after each status (carried into a field's `repeat`
when above 1) and may close an entry with a `Note:` block (carried into `notes`).

Two D.01B messages use the syntax version 4 group segments UGH and UGT, which no file of the
download defines in text; the import leaves them out and lists them in the manifest's `skipped`.
Every source file is checked against the checksums of the published files recorded in
`packages/edifact-directory/src/releases.ts` (`--accept-sources` for a download that differs).

## Where Spur looks for a generated pack

Each reader looks first in `packages/grammar-packs/edifact/<release>/`, then in
`$SPUR_EDIFACT_PACKS/<release>/` when the variable names a folder of generated packs (one
subfolder per release, each with its `manifest.json`). Nothing is ever downloaded.

`directoryPackSource()` in `@spur/grammar-packs` is that lookup as a grammar source (WP-826,
REQ-GRM-021): creating it reads no file, and looking up a message type such as `ORDERS_D01B`
reads that one grammar file from its release's folder, once. Adding a directory therefore adds
nothing to cold start.

- `spur mapping test` (apps/cli) resolves a directory message type such as `INVOIC_D96A` from the
  generated pack before the sample grammars. Without a pack, a type the samples hold (the
  `ORDERS_D96A` sample) still resolves; any other directory type fails with a message that
  explains how to generate the pack.
- The holdout runner resolves an `expect.outbound` grammar key such as `edifact/INVOIC_D96A/1`
  from the generated pack; without one the key is reported missing.
- `pnpm bench:codecs` (tools/codec-bench) parses with the generated ORDERS grammar; without one it
  uses an invented order grammar and says so (docs/benchmarks/README.md).

## Tests that need the real pack

`packages/grammar-packs/test/d96a.test.ts` and the D96A typegen test in `typegen.test.ts` check
real directory content, and `d01b.test.ts` checks that every message of a D01B pack validates
(`SPUR_EDIFACT_SOURCE_D01B` for its sources). They run on a generated pack (either location
above), or on a pack they generate into a temporary folder from the sources
(`SPUR_EDIFACT_SOURCE_D96A=<folder>`, or the fetch cache); otherwise they are skipped and say why. Run them directly, so that a cached turbo
result from before the pack existed is not reused:

```sh
SPUR_EDIFACT_SOURCE_D96A=~/Downloads/d96a pnpm --filter @spur/grammar-packs exec vitest run
```

## Contract check

`pnpm --filter @spur/edifact-importer test:contract` always runs the pack checks (manifest
checksums, byte-for-byte regeneration) on packs generated from the invented fixtures in
`packages/edifact-directory/test/fixtures/d96a` and `.../d01b` (made-up tags, names, descriptions and codes in each
release's file layout; nothing in them comes from a UNECE file). Where the D.96A sources are present (the cache above, or
`SPUR_EDIFACT_SOURCE_D96A=<folder>`) it also regenerates the pack in memory and fails unless its
manifest matches the SHA-256 recorded for the release in `packages/edifact-directory/src/releases.ts`; the manifest lists the
checksum of every generated file, so a match means a byte-identical pack. Otherwise it reports the
regeneration as skipped. A folder named in `SPUR_EDIFACT_SOURCE_D96A` must hold the files.

`pnpm --filter @spur/grammar-packs test:contract` checks that no directory pack is committed and
that a generated one would be git-ignored. It also checks any locally generated D96A or D01B pack
against its manifest and, where the sources are present, against a regeneration; without a local
pack it says the check was skipped.

When an importer change alters the generated bytes, bump `IMPORTER_VERSION` and update
`manifestSha256` for the release from a regeneration; the PR says why it changed.
