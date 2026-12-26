# WP-722: Console, token verifier and grammar validator small fixes
Phase: P7 · Packages: apps/web (`lib/routing-forms.ts`, `e2e/monitoring.spec.ts`), packages/adapters-local (`token-oidc.ts` discovery fetch), packages/grammar (`scripts/generate-validator.ts`, regenerated `src/generated/grammar-validator.ts`) · Depends on: WP-535, WP-322, WP-509
Requirements: section 14 (route list, command palette); REQ-SEC-002, ADR-010 (generic OIDC); CR-040 (merge caps); P7 backlog (`specs/backlog/P7.md`), entries of 2026-12-25: #313 (WP-535) "show merge caps in the route list text"; #313 (WP-535) "the token verifier's discovery fetch follows redirects while the userinfo client refuses them"; #313 (WP-535) "the palette e2e test can press Ctrl+K before hydration"; #313 review "the generated grammar validator's `uri` check builds a new RegExp on every call"

## Goal
Four small fixes. The route list text shows a leg's `maxDocuments` and `maxBytes` when set. The OIDC
discovery fetch refuses redirects, like the userinfo client. The palette e2e test waits for hydration
before pressing Ctrl+K. The generated grammar validator hoists its `uri` RegExp like its other
patterns.

## Inputs
- `apps/web/src/lib/routing-forms.ts:332-336`, `components/config/routes-screen.tsx:91`, `e2e/monitoring.spec.ts:138-139,168-169,190`; `packages/adapters-local/src/token-oidc.ts:168`, `userinfo-oidc.ts:90`; `packages/grammar/scripts/generate-validator.ts:40-44`, `src/generated/grammar-validator.ts:169`.

## Deliverables
1. `mergePolicyText` adds the caps (for example "per-run, up to 1,000 documents or 10 MB").
2. `fetch(discoveryUrl, { redirect: 'error' })`; a redirect fails verification setup with a clear log reason.
3. e2e waits for a hydration marker before keyboard shortcuts.
4. Generator hoists the `uri` pattern; regenerated validator (generated file, not counted in size).

## Acceptance criteria
- [ ] AC1 The route list shows the caps of a leg that sets them and nothing extra for one that does not (unit test) (backlog #313).
- [ ] AC2 A discovery URL that redirects is refused, and the verifier does not follow it (unit test with a local server) (backlog #313).
- [ ] AC3 The palette e2e test waits for hydration and passes 10 runs in a row (backlog #313).
- [ ] AC4 The generated validator creates the `uri` RegExp once (test inspects the generated source or counts constructions) and validates the same fixtures (backlog #313 review).

## Test plan
apps/web unit and e2e tests; adapters-local unit tests; grammar validator tests.

## Out of scope
Any other console change.

## Size
About 200 to 400 changed lines with tests, not counting the regenerated validator.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
