# WP-208: Hook entry points in the SDK and the script runtime port (CR-030)
Phase: P3 · Packages: packages/mapping-sdk (index.d.ts, index.js, etc/mapping-sdk.api.md, test/contract), packages/ports (src/script-runtime.ts, src/index.ts exports), specs/sections/10-mapping-scripts.md · Depends on: WP-203, WP-204, WP-529b
Requirements: REQ-SCR-012, REQ-SCR-003, REQ-SCR-004; section 10 "SDK contract"; section 17 "Contract" layer; CR-030 (approved 2026-12-24) "Proposed change" (SDK and Port) and its Decision; Q-232, Q-255

## Goal
Hook scripts get a typed entry point. The frozen SDK declares `defineHook` and the three hook kinds exactly as CR-030 specifies. The frozen `ScriptRuntime` port carries a hook's kind and file information in, and its return value out. Nothing runs hooks yet: WP-209 adds runtime support, and WP-319 to WP-321 call it. This is the only package in the hook plan that edits frozen contracts, and CR-030 authorises each edit.

## Inputs
- CR-030 "Proposed change": the `index.d.ts` block (`HookKind`, `HookContext`, `HookFileInfo`, `OutboundFilenameHook`, `RouteFilterHook`, `EnvelopeOverrideHook`, `HookDef`, `defineHook`) and the port bullets (`ScriptInput.hook`, `ScriptResult.hookValue`).
- `packages/mapping-sdk/index.d.ts` (frozen; `MapContext`, `PartnerInfo`, `Identifier`, `Editype`, `Doc`), `index.js` (the placeholder that throws outside the sandbox), `api-extractor.json`, `etc/mapping-sdk.api.md`, `test/contract`.
- `packages/ports/src/script-runtime.ts` (frozen; `ScriptInput`, `ScriptResult`, `ScriptBundle.kind`). Ports depend on `@spur/domain` only, never on `@spur/mapping-sdk`.

## Deliverables
1. **SDK types (additive).** `index.d.ts` gains the CR-030 declarations word for word, each tagged `@public`, with the CR's doc comments. No existing declaration changes.
2. **SDK placeholder.** `index.js` exports `defineHook`, which throws the same outside-the-sandbox `INTERNAL` error as `defineMapping`.
3. **API report.** `etc/mapping-sdk.api.md` is regenerated with API Extractor in the same PR. The diff shows additions only.
4. **Port (additive).** `packages/ports/src/script-runtime.ts` gains:
   - `export type HookKind = 'outboundFilename' | 'routeFilter' | 'envelopeOverride'`;
   - `export interface HookFileInfoData` with the fields of the SDK's `HookFileInfo` (`editype`, `messageType`, `artifactId`, optional `controlRef`, `businessRef`, `filenameHint`, `templateName`), as plain data;
   - `ScriptInput.hook?: { kind: HookKind; file?: HookFileInfoData }`, with the doc comment from CR-030: present when `bundle.kind === 'hook'`; `document` carries the document for `routeFilter` and `envelopeOverride`;
   - `ScriptResult.hookValue?: string | boolean | Record<string, string>`, documented as the hook's return value, validated against its kind by the runtime.
   The port's doc comments state the CR-030 rule that a hook bundle's default export must be a `defineHook` result whose `kind` matches `input.hook.kind`, otherwise `MAPPING_ERROR`.
5. **Spec text.** Section 10 "SDK contract" gains the CR-030 declarations after `MapContext`, and REQ-SCR-012 gains "Entry points: `defineHook` (CR-030)."

## Acceptance criteria
- [ ] AC1 `index.d.ts` declares `HookKind`, `HookContext`, `HookFileInfo`, `OutboundFilenameHook`, `RouteFilterHook`, `EnvelopeOverrideHook`, `HookDef` and `defineHook` with the members and types CR-030 gives. A type test shows `HookContext` has no `emit`, `chain`, `skip`, `newDoc`, `counters`, `setBusinessRef`, `state.set` or `state.delete` (REQ-SCR-012, CR-030 "Limits").
- [ ] AC2 Type tests: a filename hook returning a number, a filter returning a string, an override returning `Record<string, number>`, and an object whose `kind` does not match its function fail type-checking. The three correct shapes pass through `defineHook` with their literal kind kept (`H extends HookDef`) (CR-030).
- [ ] AC3 Every existing SDK type test, typed-path test and the section 10 example still compile unchanged (CR-030 "Compatibility").
- [ ] AC4 `etc/mapping-sdk.api.md` is regenerated; the contract check passes and the report diff has additions only (section 17 "Contract").
- [ ] AC5 Calling `defineHook` from `@spur/mapping-sdk` outside the sandbox throws `INTERNAL`, like `defineMapping`.
- [ ] AC6 The port compiles with the new optional fields. Existing implementations and callers of `ScriptSession.run` (`packages/script-runtime`, `packages/engine`, the test bench) compile and pass their tests unchanged. `HookKind` in the port equals `HookKind` in the SDK, checked by a type-level equality test in `packages/mapping-sdk/test/contract` (CR-030 "Port").
- [ ] AC7 Section 10 shows the new declarations and the REQ-SCR-012 sentence.

## Test plan
- Type tests in `packages/mapping-sdk/test/contract` (expect-error cases) for AC1, AC2, AC6.
- The existing contract and API Extractor check for AC3 and AC4; one unit test for AC5.
- Test names carry the ids, for example `CR-030 REQ-SCR-012 HookContext has no emit or state writes`.

## Out of scope
- Running hooks, the sandbox's `defineHook`, return validation (WP-209).
- Any other frozen contract: `ScriptOutcome` keeps its codes (CR-030 decision 3, no new error code); `CompiledMappingBundle`, `packages/db/schema` and `apps/api/schema.graphql` do not change (Q-385, Q-386).
- Where hooks are referenced and how they are called (WP-318 to WP-321).

## Size
About 300 to 450 changed lines, most of them type tests and the regenerated report.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
