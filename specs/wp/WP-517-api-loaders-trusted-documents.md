# WP-517: API area sources, loaders and trusted documents
Phase: P5 · Packages: packages/graphql, apps/api · Depends on: WP-513
Requirements: REQ-API-006, REQ-API-007 (loaders for every remaining relation)

## Goal
The data-source seam has a sub-interface for every area, the mock world serves all of them, and a per-request DataLoader exists for every id-to-record relation the schema exposes, so no resolver calls a source once per parent row. Production accepts only trusted documents: operations whose hash is in the persisted-document manifests of the web and CLI builds. Development keeps ad-hoc queries and GraphiQL. This package was split out of WP-513 after PR #54 (WP-513 AC7 and AC8, originally WP-501 AC7 and AC8); the criterion numbers below are the WP-513 ones.

## Inputs
- Section 13 (REQ-API-006, REQ-API-007).
- WP-501: `SpurContext`, the identity area of `sources`, `createMockSources(world)`, user and tenant loaders, `server.ts`, `local.ts`, `lambda.ts`.
- WP-513 (PR #54): the depth and cost rule, the uploads area of the seam, `ctx.audit`, `ctx.log`, the `apps/api` config schema.
- WP-008: the mock world and schema modules.
- WP-506: the persisted-document manifest format (GraphQL Codegen client preset `persistedDocuments`, `apps/web/src/gql/persisted-documents.json`).
- ADR-011 (Yoga 5, Pothos).
- Starting point: the pushed branch `wp-513-loaders-trusted-documents-wip` (one commit, `3b1b086`, on an older main). It holds the area sub-interfaces and mock sources, the loaders and resolver changes, trusted documents (`apps/api/src/persisted-documents.ts`, a fixture manifest) and their tests, alongside the WP-513 parts that PR #54 now delivers. Rebase it on main after PR #54 merges, keep only the AC7 and AC8 parts, and review it as new code.
- Decided questions this package follows: Q-069 point 2 (`@graphql-yoga/plugin-persisted-operations`).
- Decided: Q-193 (plain list fields multiply cost by 10 instead of 50; connections still multiply by `first`). Q-075 point 3 is amended to match in a separate docs PR.
- Decided: Q-179 (a `first` from a variable counts its declared default, else 200).

## Deliverables
- **Sources for every area** (`packages/graphql/src/sources/`): one sub-interface per area (identity from WP-501 and uploads from WP-513, plus partners, channels, routes, rules, grammars, mappings, code lists, counters, artifacts and runs, stats, admin). Each holds at least the batch `getMany(ids)` methods the loaders below need. `createMockSources(world)` implements every area over the WP-008 mock world. WP-502 to WP-505 add the remaining read and write methods of their own areas and the real implementations.
- **DataLoader** (REQ-API-007): a per-request loader for every remaining id-to-record relation the schema exposes (partner, partner group, channel, route, envelope profile, mapping, mapping version, run), each built on its source's `getMany(ids)`. Resolvers of these relations, and of list relations such as `Partner.groups` and `PartnerGroup.members`, read through the loaders, never one source call per parent row.
- **Trusted documents** (REQ-API-006): with `SPUR_ENV=production` (or the builder's documented equivalent) the server accepts only operations whose hash is in the loaded persisted-document manifests (web and CLI builds), and rejects ad-hoc queries. Development allows ad-hoc queries and GraphiQL. The manifest format matches the GraphQL Codegen client preset `persistedDocuments` output that WP-506 produces; tests use a fixture manifest in that format. The manifest paths come from a `SPUR_PERSISTED_DOCUMENTS` setting (comma-separated), validated with Zod in the `apps/api` config, and required when `SPUR_ENV=production`, so production cannot start without a manifest.
- **Cost model change** (REQ-API-007, Q-193): in `packages/graphql/src/limits.ts` (the WP-513 rule), a plain list field multiplies its subtree by 10 instead of 50. Connections still multiply by `first` (default 50). The 10,000 limit and depth limit 10 are unchanged. Update the WP-513 limit tests and add one showing a plain list counts 10 and a connection counts its `first`.
- **Allowed new dependency** (Q-069 point 2, ADR-011 P5 table): `@graphql-yoga/plugin-persisted-operations`, pinned to the version that matches the installed Yoga (3.24.6 with Yoga 5.24.6 on the WIP branch), MIT, passing the section 17 license gate.

## Acceptance criteria
- [ ] AC7 Resolving `partners(first: 50) { edges { node { groups { members { id } } } } }` calls the partner group source's batch method once per nesting level, not once per partner, as counted by a spy on the source. Under the Q-193 cost model the query costs about 5,600, within the default limit, so it also runs through the server with the limit rule installed (REQ-API-007, Q-193).
- [ ] AC8 With production mode on, an operation not in the manifest is rejected and a manifest operation sent by hash runs. In development mode ad-hoc queries run and GraphiQL loads (REQ-API-006).

## Test plan
- Unit tests in `packages/graphql/test/` for loader batching against spy sources (AC7), and for the plain list factor of 10 in the cost rule (Q-193).
- Server tests in `apps/api/test/` for trusted documents in both modes with a fixture manifest, and for the config refusing production without `SPUR_PERSISTED_DOCUMENTS` (AC8).
- `pnpm api:mock` smoke (WP-008 AC6 and WP-501 AC13) stays green with the new mock sources.
- Test names carry ids, for example `REQ-API-006 production rejects an operation not in the manifest`.

## Out of scope
- Everything WP-501 and WP-513 deliver. The only change to the WP-513 cost rule is the Q-193 plain list factor; the limit, the depth limit and the connection multiplier stay as they are.
- Amending Q-075 point 3 (a separate docs PR).
- Real resolvers and Postgres sources for config, grammars, mappings, monitoring and admin areas (WP-502 to WP-505).
- Generating the persisted-document manifest in the web build (WP-506) or the CLI build. Deploy-time wiring of `SPUR_PERSISTED_DOCUMENTS` (P6).
- Any edit to `apps/api/schema.graphql`, `packages/ports/src` or `packages/db/schema`. If one is needed, write a CR and stop.

## Size
The WIP branch is about 1,900 changed lines including the WP-513 parts PR #54 delivers; the AC7 and AC8 parts alone should stay under about 1,500. If they will clearly exceed it, finish the sources and loaders (AC7) first, since WP-502 to WP-505 need them, then stop and report.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
