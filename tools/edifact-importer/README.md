# @spur/edifact-importer

Reads the UNECE UN/EDIFACT directory files and generates one grammar per message plus the code
lists (WP-111, REQ-GRM-011). The importer keeps the CLI, the downloads, the checksums, the ZIP
reading and the file writing; discovery, the known-release metadata, the parsing and the
generation live in `packages/edifact-directory`, which has no I/O and runs in a browser too
(WP-915, WP-920).

**Spur does not ship any generated directory pack** (Q-1095). The UNECE directory licence does not
allow modifying the directory and distributing it, and a generated pack copies its names,
descriptions and code meanings. Generate the pack yourself, from your own UNECE download, on the
machine that uses it. Neither the UNECE files nor the generated pack are ever committed: the
download cache `tools/edifact-importer/.cache/` and every `packages/grammar-packs/edifact/<release>/`
folder (such as `D96A/`) are git-ignored.

## How the import finds the directory

The import does not need to know the release in advance. Discovery in
`packages/edifact-directory` (`discoverDirectory`, WP-920) reads every member of the download and
decides which one fills which role from its name:

| Role | Member names |
| --- | --- |
| segment, composite, element directory | `TRSD`, `TRCD`, `TRED` (older releases) or `EDSD`, `EDCD`, `EDED` (newer), each `.<release>` |
| message directory (optional) | `TRMD.<release>` or `EDMD.<release>` |
| message files | `<TYPE>_<version>.<release>`, e.g. `ORDERS_D.96A` |
| code lists | `UNCL.<release>` or `UNCL-<n>.<release>` |
| syntax rules (UNH, UNT, UNS) | `D422_<version>.<release>`, usually in `PART4_D.ZIP` or `PART4.ZIP` |
| service code list | `UNSL.<release>`, usually in `UNSL.ZIP` |

The release comes from the message files' names (`_D.01B` is release `D01B`). The directories and
code lists must carry the same suffix, and each message file's own `Version` and `Release` must
match it. Archives inside the download are unpacked, nested ones too, up to
`MAX_ARCHIVE_DEPTH` levels. The interactive directory (`IDSD`, `IDCD`, `IDED`, `IDMD` members, and
everything inside an `ID..` archive) is never read; `PKUNZIP.EXE` is never run.

Nothing is guessed. The import stops with a typed error when:

- a role has no candidate (`NOT_FOUND`): the message names the role, the names it accepts and the
  archive that usually holds it;
- a role has two candidates, or the directories carry another release's suffix (`CONFLICT`): the
  message lists the candidates and where each came from;
- the message files belong to two releases (for example a whole D.96A download next to a D.01B
  one): add `--release <id>` to choose one;
- a message file says another version or release than its name;
- every message uses a segment that no file defines, which points at a missing segment directory.

A message that uses a segment no file defines is left out and listed in the manifest's `skipped`;
the rest of the directory is imported.

## Generating a pack

Download the release in a browser from its UNECE directory page and import the folder, or the
release zip itself:

```sh
pnpm --filter @spur/edifact-importer run import -- --source ~/Downloads/d96a
pnpm --filter @spur/edifact-importer run import -- --source ~/Downloads/d96a.zip
pnpm --filter @spur/edifact-importer run import -- --help
```

This writes the pack to `packages/grammar-packs/edifact/<release>/` (for example `D96A/`), with its
`manifest.json`. Add `--out <folder>` to write it somewhere else, and `--release <id>` when the
files hold more than one release. `run` is needed because `import` is also a built-in pnpm command
(Q-211). The manifest lists every top-level source file with its SHA-256, and marks as `required`
the ones that supplied a role.

### Syntax rules and service code list

The service segments UNH, UNT and UNS and the service codes come only from the files you supply.
A release that ships its own (D.96A: `PART4_D.ZIP` with `D422_D.96A`, `UNSL.ZIP` with `UNSL.96A`)
uses them. A release that does not uses exactly one candidate from another release, and the
manifest's `source.serviceSegments` names each member and the archive it came from. Two
candidates from other releases are refused as ambiguous.

D.01B (Q-969, Q-1117) ships its syntax rules only as PDF and has no service code list: put the
D.96A `PART4_D.ZIP` and `UNSL.ZIP` (the same syntax version 3 service segments as the D96A pack)
in the folder next to the D.01B files, or next to the D.01B zip, then import as above. Two D.01B
messages use the syntax version 4 group segments UGH and UGT, which no file of the download
defines in text; the import leaves them out and lists them in `skipped`. The D.01B segment
directory adds a repeat count after each status (carried into a field's `repeat` when above 1) and
may close an entry with a `Note:` block (carried into `notes`).

### Checksums

Checksums are optional. `packages/edifact-directory/src/releases.ts` keeps the published
checksums of the releases Spur knows (D96A, D01B) as metadata; nothing in it selects a file. A
release that no table knows (for example a newer directory) imports the same way, with a label
and page generated from its id.

- `import` checks the source files against the pack's `manifest.json` when the output folder
  already holds a pack, and refuses a difference unless you add `--accept-sources` (the manifest
  then records the new checksums). On a first import it compares the files with the published
  checksums and reports a difference or an unknown release, without stopping.
- `fetch-import` downloads a known release into the cache and refuses a file that differs from
  the pack's manifest or the published checksums (unece.org often refuses automated clients with
  HTTP 403; then use the browser download above). It needs `--release`, to know what to download:

```sh
pnpm --filter @spur/edifact-importer fetch-import -- --release D96A
```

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
