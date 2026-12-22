# WP-201: Script compiler with import allowlist and source maps
Phase: P2 · Packages: packages/script-runtime (new) · Depends on: WP-001, WP-004, WP-007
Requirements: REQ-SCR-001, REQ-SCR-008 (source-map resolution), REQ-SEC-007 (1 MB file limit), REQ-CON-001, REQ-CON-003, REQ-CON-004; ADR-004 (esbuild as script compiler)

## Goal
`packages/script-runtime` exists with a compiler that turns a tenant mapping (TypeScript written against `@spur/mapping-sdk`) into one ES2023 script plus a source map, with esbuild, as REQ-SCR-001 states. Only `@spur/mapping-sdk` and the tenant's `@lib/*` modules may be imported; anything else fails compilation with file, line and column. Files over 1 MB are rejected (REQ-SEC-007). The package also resolves a generated-JavaScript position or a stack trace back to the TypeScript file, line and column through the source map (REQ-SCR-008), so the sandbox (WP-202), the test bench (WP-205) and the API (WP-503) can report errors in the mapping source. The output fills the `compiledJs`, `sourceMap`, `sdkVersion` and `sourceHash` fields of `CompiledMappingBundle` and `ScriptBundle` in `packages/ports`.

## Inputs
- Section 10 (REQ-SCR-001, REQ-SCR-008), section 15 (REQ-SEC-007), section 5 rows Script compiler, ADR-004 (esbuild, working decision until G2; the compiler stays whatever G2 decides about the sandbox).
- `packages/ports/src/script-runtime.ts` (`ScriptBundle`) and `packages/ports/src/config.ts` (`CompiledMappingBundle`): frozen; read only.
- `packages/mapping-sdk/index.d.ts` (frozen, WP-007) and its package version.
- WP-004: `SpurError`, codes `MAPPING_ERROR`, `CONFIG_INVALID` and `INTERNAL` in `packages/domain/src/errors.ts`.
- Q-217 point 8: `sourceHash` is the SHA-256 of the mapping source.
- Decided: Q-226 (2026-12-22): `@lib/*` modules are an in-memory map the caller passes; the CLI supplies them from `lib/`, the API passes none, and storage waits for a later CR.

## Deliverables
- `packages/script-runtime/` scaffold: `package.json` (`@spur/script-runtime`, MIT, ESM), `tsconfig`, `vitest.config.ts` at the 80% threshold (section 17), README.
- Runtime dependency `esbuild` (MIT, allowed by ADR-004), added to the pnpm catalog. Decoding the source map may use an in-house VLQ decoder or `@jridgewell/trace-mapping` (MIT), which this package allows; nothing else new.
- `compileMapping(input)`:
  - Input, validated with Zod at the boundary (REQ-CON-003): `{ entry: { path, source }, libModules?: Record<string, string> }`. `libModules` maps `@lib/<name>` specifiers to TypeScript source. Per Q-226 the caller supplies it; P2 stores no lib modules.
  - Output on success: `{ ok: true, compiledJs, sourceMap, sdkVersion, sourceHash, warnings }`. `sourceHash` is the lower-case hex SHA-256 of the entry source (Q-217). `sdkVersion` is the `@spur/mapping-sdk` package version the script was compiled against.
  - Output on failure: `{ ok: false, diagnostics: [{ code: 'MAPPING_ERROR', message, file, line, column }] }`, with 1-based lines and columns in the TypeScript source. Syntax errors, disallowed imports, a missing `@lib` module and oversize files all come back this way; the compiler throws only for internal faults (`INTERNAL`).
  - Imports: an esbuild plugin resolves `@spur/mapping-sdk` to a host-provided binding (not bundled) and `@lib/*` to the supplied sources (bundled). Every other specifier fails: relative paths outside `libModules`, bare packages, `node:` built-ins, URLs, dynamic `import()` and `require`.
  - Target ES2023, one script (not a module), no external runtime requirements. Source map with `sourcesContent`.
  - Size limit: any entry or lib file over 1 MB (1,048,576 bytes, UTF-8) is rejected before esbuild runs (REQ-SEC-007).
- The bundle ABI, written in the package README and exported as constants: how the compiled script exposes the mapping's default export, and the global through which the host supplies `@spur/mapping-sdk`. WP-202 evaluates scripts by this ABI, and WP-203 supplies the SDK binding.
- `resolveSourceLocation(sourceMap, { line, column })` and `mapStackTrace(sourceMap, stack)`: map a generated position, or each frame of a V8 or QuickJS stack string, to `{ file, line, column }` in the TypeScript source (the `ScriptSourceLocation` shape of the port). Frames that do not map are left as they are.

## Acceptance criteria
- [ ] AC1 The section 10 example mapping compiles to one script plus a source map. The result carries `sdkVersion` and a `sourceHash` equal to the SHA-256 of the source (REQ-SCR-001, Q-217).
- [ ] AC2 A mapping importing `@lib/dates` compiles when `libModules` holds it, and the lib code is bundled into the script. Without it, compilation fails with a diagnostic at the import's line and column (REQ-SCR-001, Q-226).
- [ ] AC3 Each disallowed import fails with a `MAPPING_ERROR` diagnostic naming the specifier, at its line and column: a bare package (`lodash`), `node:fs`, `fs`, a relative path (`./x`), a URL, a dynamic `import('x')` and `require('x')` (REQ-SCR-001; section 18 minimum "Disallowed import fails").
- [ ] AC4 A TypeScript syntax error returns a diagnostic with the TypeScript file, line and column, and no `compiledJs` (REQ-SCR-001, REQ-SCR-008).
- [ ] AC5 An entry or lib file of 1,048,577 bytes is rejected without invoking esbuild. One of exactly 1,048,576 bytes is accepted (REQ-SEC-007).
- [ ] AC6 A compiled mapping that throws, evaluated in `node:vm` in the test, gives a stack whose top frame `mapStackTrace` maps to the TypeScript line and column of the `throw` (section 18 minimum "stack traces map to TS lines", REQ-SCR-008).
- [ ] AC7 The compiled script references `@spur/mapping-sdk` only through the documented ABI global. Evaluating it with a stub binding in `node:vm` yields the `defineMapping` argument with its `from`, `to` and `map`.
- [ ] AC8 Compilation is deterministic: the same input compiles to byte-identical `compiledJs` and `sourceMap` (supports REQ-SCR-009).
- [ ] AC9 Invalid input (missing entry, non-string source, a `libModules` key not starting with `@lib/`) is rejected with `SpurError` `CONFIG_INVALID` naming the field, through the Zod schema (REQ-CON-003, REQ-CON-004).
- [ ] AC10 `packages/script-runtime` meets 80% lines and branches, and passes the license gate with esbuild added (section 17).

## Test plan
- Unit tests in `packages/script-runtime/test/compile/` for AC1 to AC5, AC7 to AC9, with small fixture mappings under `test/fixtures/mappings/`.
- AC6 uses `node:vm` in the test only; the package itself never runs scripts in Node.
- Test names carry ids, for example `REQ-SCR-001 rejects import of node:fs with line and column`.

## Out of scope
- Running scripts: the QuickJS host, limits and bridge (WP-202). The in-sandbox SDK (WP-203).
- Storing lib modules, or any API to edit them (Q-226). GraphQL wiring of compile errors (WP-503).
- Type-checking mappings with `tsc`: esbuild strips types; type checks belong to the editor (WP-206, WP-511).
- Recompiling imported mapping versions in config bundles (Q-217 point 8; a WP-522 follow-up once this compiler exists).

## Size
About 500 lines of source and 500 of tests. One session.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
