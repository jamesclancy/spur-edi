# @spur/script-runtime

Compiles tenant mappings, written in TypeScript against `@spur/mapping-sdk`, to one ES2023 script
plus a source map, and maps script errors back to the TypeScript source (REQ-SCR-001, REQ-SCR-008,
REQ-SEC-007, ADR-004). The package never runs scripts; the sandbox (WP-202) does.

## Compiling

```ts
import { compileMapping } from '@spur/script-runtime';

const result = await compileMapping({
  entry: { path: 'orders-to-json.ts', source },
  libModules: { '@lib/dates': datesSource }, // optional; Q-226
});
if (result.ok) {
  // result.compiledJs, result.sourceMap, result.sdkVersion, result.sourceHash, result.warnings
} else {
  // result.diagnostics: [{ code: 'MAPPING_ERROR', message, file, line, column }], 1-based,
  // columns in UTF-16 code units
}
```

- The input is parsed with Zod; invalid input throws `SpurError` `CONFIG_INVALID` naming the field.
- Mapping errors (syntax errors, disallowed imports, a missing `@lib` module, a file over 1 MB)
  come back as diagnostics. The compiler throws only for internal faults (`INTERNAL`).
- `sourceHash` is the lower-case hex SHA-256 of the entry source (Q-217). `sdkVersion` is the
  `@spur/mapping-sdk` version (`SDK_VERSION`).
- These four fields fill `compiledJs`, `sourceMap`, `sdkVersion` and `sourceHash` of
  `CompiledMappingBundle` and `ScriptBundle` in `@spur/ports`.

### Imports

| Specifier | Result |
| --- | --- |
| `@spur/mapping-sdk` | Not bundled; read from the host binding (see the ABI below). |
| `@lib/<name>` | Bundled from `libModules`; a missing module is a diagnostic at the import. |
| Relative path inside a lib module that stays under `@lib/` | Bundled, as the `@lib/` module it names. |
| Anything else: bare packages, `node:` and Node built-ins, relative paths from the entry, URLs | Diagnostic at the import. |
| `import(...)` (literal or not) | Diagnostic at the call. |
| Any free reference to `require`: calls, `require?.()`, `require.resolve`, `typeof require`, aliases | Diagnostic at the reference. A local binding named `require` is fine. |

`libModules` keys are `@lib/` followed by one or more segments of letters, digits, `_`, `-` and
`.`, none starting with `.` (so no `.` or `..` segments). The entry `path` must not equal a
`libModules` key; the entry and the lib modules are kept apart either way.

Imports are kept as written (`verbatimModuleSyntax`), so an unused or side-effect import is still
checked. Use `import type` for SDK types. Only `MAX_SOURCE_BYTES` (1,048,576 UTF-8 bytes) per file
is accepted; a larger entry or lib file is rejected before esbuild runs (REQ-SEC-007).

Types are stripped, not checked: type checks belong to the editor (WP-206, WP-511).

## Bundle ABI

The compiled script is a classic script (not a module) with no runtime requirements of its own.

1. Before evaluating it, the host sets the global `SDK_BINDING_GLOBAL` (`__spurSdk`) to the
   `@spur/mapping-sdk` binding: an object with the SDK's runtime exports (`defineMapping`). The
   script reads it once, at evaluation time (WP-203 supplies it).
2. The host evaluates the script with the file name `SCRIPT_FILENAME` (`mapping.js`).
3. The script declares one top-level `var` named `SCRIPT_EXPORTS_GLOBAL` (`__spurMapping`). Its
   `.default` is the mapping's default export, normally the `defineMapping` argument with `from`,
   `to` and `map` (WP-202 reads it).

## Source locations

- `resolveSourceLocation(sourceMap, { line, column })` maps a 1-based generated position to
  `{ file, line, column }` (the port's `ScriptSourceLocation`), or `null`.
- `mapStackTrace(sourceMap, stack)` rewrites every V8 or QuickJS frame in `mapping.js`
  (`file:line:col`, or `file:line` when the engine gives no column). Other frames stay as they are.
- `topSourceLocation(sourceMap, stack)` returns the first frame that maps, for a script error's
  `location`.

File names in diagnostics and source maps are the entry `path` and the `@lib/<name>` specifiers.
Lines and columns, in diagnostics and in mapped locations, are 1-based; columns count UTF-16 code
units (as JavaScript strings and Monaco do), not bytes or code points.
