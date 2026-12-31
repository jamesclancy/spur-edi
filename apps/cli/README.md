# @spur/cli

The `spur` command line. `spur --help` lists the command groups; each group has its own `--help`.

## `spur grammar import-x12`

Spur ships the X12 envelope (ISA, GS, ST, SE, GE, IEA) but no X12 transaction sets: ASC X12 licenses
those definitions (ADR-012, REQ-GRM-012). You describe your own transaction set in the JSON template
documented in [`packages/grammar/docs/x12-definition-template.md`](../../packages/grammar/docs/x12-definition-template.md),
and this command turns it into a Spur grammar (REQ-GRM-020).

```sh
spur grammar import-x12 zz-demo-delivery.json --out grammars/zz-demo-delivery.yaml
```

- The grammar is written as YAML to `--out`. Each code list the template defines is written beside it
  as `codes/<code>.json`, in the code list file format.
- Existing files are not overwritten unless you pass `--force`. Every file is first written to a
  temporary file in its folder; only then are they renamed into place, code lists before the grammar.
  A failed import removes its temporary files and the files and folders it created; files that
  existed before are never removed. Missing parent folders of `--out` are created.
- Only the JSON template is supported (Q-1080). Templates larger than 4 MiB are refused.
- `--json` prints the result, or the problems, as JSON.

A template with problems writes nothing and prints each problem with its row (the line in the template
file), its field (a JSON Pointer into the template) and a message (Q-1081):

```text
row 10, field /structure/1/segment: names segment "ZQQ", which segments does not define
```

With `--json`: `{ "ok": false, "problems": [{ "row", "field", "message", "keyword" }] }`.

Exit codes: 0 written, 1 the template has problems, 2 usage error, unreadable template, or an output
file that exists without `--force`.
