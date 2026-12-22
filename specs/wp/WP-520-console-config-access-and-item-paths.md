# WP-520: Config screens for every role, per-item config paths, trace links
Phase: P5 · Packages: apps/web (`lib/nav.ts`, a new `lib/config-paths.ts`, `lib/trace.ts`, `lib/trace-query.ts`, `components/trace/node-details.tsx`, their tests and e2e specs) · Depends on: WP-506, WP-508, WP-519
Requirements: REQ-WEB-003, REQ-WEB-004, REQ-WEB-007, REQ-API-011; section 14 screens table and the two paragraphs after it (as amended by PR #56); section 15 role matrix; CR-020; Q-140, Q-143, Q-147, Q-151 (decided)

## Goal
The merged console follows the 2026-12-21 decisions. Partners, Channels, Routes, Translations, Grammars, Mapping studio and Code lists have minimum role Viewer: they appear in every role's navigation and open read-only below Developer (Q-151, Q-147). Counters and state stays at Developer. Every config item has its own path (`/config/partners/[id]` and the others in section 14), built by one shared helper that later screens, the command palette and cross-screen links use. Trace node details link to config items by those paths, and a mapping version links to `/config/mappings/[mappingId]?version=<n>` through `MappingVersion.mapping` (CR-020). This package changes the navigation WP-506 merged and the trace links WP-508 merged. The config screens themselves, and their per-item pages, come from WP-509 to WP-511, WP-515 and WP-516.

## Inputs
- Section 14 screens table and the paragraphs "Config screens ... open for every role" and "Every config item has its own path", on the `docs-question-decisions` branch (PR #56). Section 15 role matrix.
- Decisions: Q-151 point 1 and Q-147 (Viewer, read-only below Developer), Q-140 (per-item paths, `/config/translations/[id]` for rules), Q-143 and CR-020 (mapping version links).
- WP-506: `apps/web/src/lib/nav.ts` (`SCREENS`, `visibleScreens`, `screenForPath`), `apps/web/test/nav.test.ts`, `apps/web/e2e/shell.spec.ts` (the Globex Viewer check `Partners` count 0), `packages/ui` `useCan` and `RoleGate`.
- WP-508: `apps/web/src/lib/trace.ts` (`configHref`, the `SPEC-Q-143` comment), `lib/trace-query.ts`, `components/trace/node-details.tsx` (`ConfigLink` gated on `editConfig`), `apps/web/e2e/trace.spec.ts`.
- WP-519: `MappingVersion.mapping` in the schema and the mock server.

## Deliverables
- `lib/nav.ts`: the seven config screens move to `minRole: 'VIEWER'`; Counters and state stays `DEVELOPER`. `screenForPath` maps `config/<screen>/<id>` to its screen for Partners, Channels, Routes, Translations, Code lists, Grammars and Mapping studio. The route guard that uses it then lets every member open those paths.
- `lib/config-paths.ts`: `configItemHref(tenant, kind, id, opts?)` for kinds `partner`, `channel`, `route`, `rule`, `codeList`, `grammar`, `mapping`, giving the section 14 paths (`rule` maps to `/config/translations/[id]`). `mappingVersionHref(tenant, mappingId, version)` gives `/config/mappings/[mappingId]?version=<n>`. Path segments are URI-encoded.
- Trace: `configHref` and its `?id=` form are replaced by the helper, and the `SPEC-Q-143` comment goes. `ConfigLink` shows the link to every role, since config screens open for every role. The trace query asks for `mappingVersion { version mapping { id name } }`, and node details link the mapping version to `mappingVersionHref`.
- Tests: `nav.test.ts` puts the seven config screens in the Viewer list. The e2e Globex Viewer check expects `Partners` visible and `Counters and state` absent.

## Acceptance criteria
- [ ] AC1 Navigation for Viewer, Operator, Developer and Admin each shows Partners, Channels, Routes, Translations, Grammars, Mapping studio and Code lists. Counters and state shows for Developer and Admin only. Admin screens show for Admin only (REQ-WEB-004, section 14, Q-151).
- [ ] AC2 `screenForPath` maps `config/partners/p1`, `config/channels/c1`, `config/routes/r1`, `config/translations/t1`, `config/code-lists/l1`, `config/grammars/g1` and `config/mappings/m1` to their screens, and rejects `config/counters/x` and deeper paths (REQ-WEB-003, Q-140).
- [ ] AC3 `configItemHref` gives the section 14 path for each kind, `rule` included, with ids URI-encoded. `mappingVersionHref(t, 'm1', 3)` gives `/t/<t>/config/mappings/m1?version=3` (Q-140, CR-020).
- [ ] AC4 On the trace page, as a Viewer, node details link the route, channel, partner and mapping version to their per-item paths. The mapping version link carries `?version=<n>` from the mock API (REQ-API-011, REQ-WEB-004, CR-020).
- [ ] AC5 In e2e, a Viewer sees Partners in the navigation and can open `/t/<slug>/config/partners` without the not-authorized page. The page may be a placeholder until WP-509 lands (REQ-WEB-004).
- [ ] AC6 The shell and trace pages still pass axe with no serious or critical violations in both themes, and the new links are reachable by keyboard (REQ-WEB-007).

## Test plan
- Vitest: `nav.test.ts` (AC1, AC2), a new `config-paths.test.ts` (AC3), `trace-view.test.tsx` with the trace fixture extended by `mapping { id name }` (AC4).
- Playwright: `shell.spec.ts` Viewer navigation (AC5), `trace.spec.ts` links as a Viewer (AC4), axe runs (AC6).
- Test names carry ids, for example `REQ-WEB-004 Q-151 viewer sees every config screen in navigation`.

## Out of scope
- Config screens, their per-item pages and read-only handling (WP-509, WP-510, WP-511, WP-515, WP-516).
- The Errors screen's "open mapping" link and the command palette (WP-507, then WP-521).
- The Mapping studio reading `?version=<n>` (WP-511).
- Any change to `packages/ui` role capabilities. If the edit capabilities need a change, raise it in a question.

## Size
About 300 to 500 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
