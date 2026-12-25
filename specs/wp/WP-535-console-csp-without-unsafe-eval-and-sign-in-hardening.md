# WP-535: Console CSP without `'unsafe-eval'`, the route form keeps merge caps, and OIDC endpoints over https outside local
Phase: P5 · Packages: packages/grammar (`src/validate.ts`, a generated validator module and its generator script, `package.json` scripts), apps/web (`src/server/security-headers.ts`, the client bootstrap that configures Zod, `src/lib/routing-forms.ts`, their tests), packages/adapters-local (`src/token-oidc.ts`, `src/userinfo-oidc.ts`, their tests), apps/api (`src/config.ts` and its test) · Depends on: WP-534, WP-532, WP-306e, WP-515
Requirements: REQ-WEB-001, REQ-WEB-002, REQ-WEB-009, REQ-GRM-001, REQ-SEC-004, REQ-SEC-013, REQ-ENG-040..047; section 14 (grammar editor, mapping studio, routes screen), section 15; Q-481 (decided 2026-12-25), Q-480; CR-039; CR-040; follow-ups of PRs #281, #282 and #284

## Goal
Three console and sign-in hardening follow-ups land together. The grammar validator is shipped precompiled (Ajv standalone code), and Zod runs jitless in the browser, so the console's CSP drops `'unsafe-eval'` and the grammar editor and mapping studio still load (Q-481 decision). The route form keeps the merge policy keys `maxDocuments` and `maxBytes` that it does not show when it saves a leg (WP-306e). The API refuses OIDC issuer, discovery, JWKS and userinfo URLs over plain `http` outside the local profile, so a bearer token or signing key never crosses the network in clear text in a deployment (WP-532 review).

## Inputs
- `packages/grammar/src/validate.ts`: `new Ajv2020({...})` at module load, custom formats and keywords; `schema/grammar.v1.json` (frozen; read, never changed).
- `apps/web/src/server/security-headers.ts`: `script-src 'self' 'nonce-…' 'unsafe-eval'`, `// SPEC-Q-481`. Q-481: Zod 4 probes `new Function('')` once; `z.config({ jitless: true })` stops it.
- `apps/web/src/lib/routing-forms.ts`: `MERGE_POLICY` (`oneOf` with `none`, `per-run`, `window`), `routeFormValue`, `routeInput` (`mergePolicy: l.mergePolicy ?? { kind: 'none' }`); `packages/domain/src/config/route.ts` merge policy schema with `maxDocuments`, `maxBytes`.
- `packages/adapters-local/src/token-oidc.ts` (issuer, discovery, JWKS), `src/userinfo-oidc.ts` (`issuer`, `userinfoUri`, the discovered `userinfo_endpoint`); `apps/api/src/config.ts` (`SPUR_RUNTIME`, `SPUR_OIDC_*`).

## Deliverables
1. **Precompiled validator.** A generator script in `packages/grammar` writes the Ajv standalone module for the grammar schema with the same options, formats and keywords; the module is committed as a generated file and `validate.ts` uses it, with no `new Function` at run time. A test regenerates it and fails if the committed file differs.
2. **Jitless Zod** in the browser: the console's client entry sets `z.config({ jitless: true })` before any schema parses.
3. **CSP.** `'unsafe-eval'` is removed from `script-src`; the `// SPEC-Q-481` marker and comment go with it.
4. **Route form.** A leg's stored merge policy keys that the form does not show survive a save unchanged; if the form library drops them today, `routeInput` merges the edited fields over the stored policy of that leg. Whether to show the two fields is left to the builder; keeping them is required.
5. **OIDC over https.** Under `SPUR_RUNTIME=aws`, `SPUR_OIDC_ISSUER`, `SPUR_OIDC_JWKS_URI` and `SPUR_OIDC_USERINFO_URI` must be `https`, or the API stops at start with `CONFIG_INVALID` naming the variable, never its value. A discovered `jwks_uri` or `userinfo_endpoint` over `http` is refused at fetch time with the existing `INTERNAL` failure, without sending the token. `local` and `memory` keep accepting `http` (the mock OAuth2 server).

## Acceptance criteria
Each security case is a test written first: it fails on main and passes after the change.
- [ ] AC1 Every page response's CSP has no `'unsafe-eval'` and still no `'unsafe-inline'` in `script-src` (Q-481 decision, R-06).
- [ ] AC2 With that CSP, the grammar editor and the mapping studio load in the headless browser test, validate a grammar as the user types, and the browser reports no CSP violation, including none from Zod's probe (REQ-GRM-001, WP-534 AC5).
- [ ] AC3 The precompiled validator gives the same issues as the Ajv instance on main for the grammar test corpus (valid grammars, each custom keyword's failure, the nesting cap); the regeneration test fails when the schema changes without regenerating (REQ-GRM-001).
- [ ] AC4 Editing the name of a route whose window leg stores `{ kind: 'window', windowSeconds: 300, maxDocuments: 100, maxBytes: 1000000 }` saves the leg with all four keys unchanged; a `per-run` leg with `maxDocuments` likewise (WP-306e follow-up, REQ-WEB-009).
- [ ] AC5 With `SPUR_RUNTIME=aws`, an `http://` issuer, JWKS URI or userinfo URI stops the API at start with `CONFIG_INVALID` naming the variable, and the error text does not contain the URL (REQ-SEC-004).
- [ ] AC6 With `SPUR_RUNTIME=aws` and an `https` issuer whose discovery document names an `http://` `userinfo_endpoint` or `jwks_uri`, the request is refused and the local test server records no request on that endpoint, so no bearer token was sent (REQ-SEC-004, REQ-SEC-013).
- [ ] AC7 With `SPUR_RUNTIME=local` and `memory`, the mock-oauth2-server sign-in and the existing auth, userinfo and console tests pass unchanged (WP-532 AC10).

## Test plan
- `packages/grammar` unit tests for AC3; `apps/web` header tests and the headless browser test for AC1 and AC2; `apps/web` routing-form tests for AC4; `packages/adapters-local` and `apps/api` config tests with local HTTP servers for AC5 to AC7.
- Test names carry the ids, for example `Q-481 REQ-WEB-002 the console CSP allows no eval`.

## Out of scope
- Any change to `packages/grammar/schema` (frozen).
- Cognito settings (WP-601).
- Typed GraphQL fields for the merge cap.

## Size
About 700 to 1,100 changed lines, not counting the committed generated validator.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
