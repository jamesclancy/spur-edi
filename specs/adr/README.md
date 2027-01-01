# Architecture decision records

One file per decision: `NNN-kebab-title.md` (REQ-CON-009). ADR-001 to ADR-012 come from spec sections 5 and 20 (WP-009, numbering from Q-010).

Each ADR starts with `# ADR-NNN: <title>`, then the lines `Status:`, `Date:`, `Deciders:` and `Spec refs:`, then these headings in order: `## Context`, `## Decision`, `## Alternatives`, `## Consequences`, `## Revisit when`. `pnpm verify` checks this through `tools/repo-checks` (adr-check).

Status is `Proposed` until the gatekeeper sets `Accepted` at Gate G0. ADR-003, 005, 006, 008, 009, 010 and 011 were accepted at Gate G0 on 2026-12-21. ADR-001 and ADR-012 (D-01, D-10) were accepted at Gate G1 on 2026-12-22. D-04 and D-05 stay `Proposed — decide by G2/G6` until their gates.

## Index

| ADR | Title | Status | Decide by |
| --- | --- | --- | --- |
| [ADR-001](001-language-runtime-and-monorepo-toolchain.md) | Language, runtime and monorepo toolchain | Accepted | G1 |
| [ADR-002](002-product-name-mit-license-and-clean-room-build.md) | Product name, MIT license and clean-room build | Proposed | Before first external release |
| [ADR-003](003-data-stores.md) | Data stores | Accepted | G0 |
| [ADR-004](004-script-engine.md) | Script engine | Proposed — decide by G2 | G2 |
| [ADR-005](005-search-engine.md) | Search engine | Accepted | G0 |
| [ADR-006](006-tenancy-model.md) | Tenancy model | Accepted | G0 |
| [ADR-007](007-compute-for-the-process-stage.md) | Compute for the process stage | Proposed — decide by G6 | G6 |
| [ADR-008](008-infrastructure-as-code.md) | Infrastructure as code | Accepted | G0 |
| [ADR-009](009-web-stack-and-hosting.md) | Web stack and hosting | Accepted | G0 |
| [ADR-010](010-identity-provider.md) | Identity provider | Accepted | G0 |
| [ADR-011](011-api-validation-and-observability-libraries.md) | API, validation and observability libraries | Accepted | G0 |
| [ADR-012](012-x12-definitions.md) | X12 definitions | Accepted | G1 |
| [ADR-013](013-mcp-server-sdk.md) | MCP server SDK | Accepted (2026-12-28) | Before WP-816 (Q-958) |
| [ADR-014](014-search-on-dynamodb.md) | Search on DynamoDB (replaces ADR-005 when accepted) | Proposed | After Q-1235 to Q-1243 (WP-850) |

## Section 20 decisions

| Decision | ADR |
| --- | --- |
| D-01 | ADR-001 |
| D-02 | ADR-003 |
| D-03 | ADR-005 |
| D-04 | ADR-007 |
| D-05 | ADR-004 |
| D-06 | ADR-006 |
| D-07 | ADR-008 |
| D-08 | ADR-009 |
| D-09 | ADR-010 |
| D-10 | ADR-012 |
| D-11 | ADR-002 |

## Section 5 stack rows

| Row | ADR |
| --- | --- |
| Language | ADR-001 |
| Runtime | ADR-001 |
| Monorepo | ADR-001 |
| Frontend | ADR-009 |
| UI kit | ADR-009 |
| GraphQL server | ADR-011 |
| Schema | ADR-011 |
| GraphQL client | ADR-009 |
| Configuration database | ADR-003 |
| Tracking store | ADR-003 |
| Search index | ADR-005 |
| Analytics | ADR-003 |
| ORM and migrations | ADR-003 |
| Validation | ADR-011 |
| Script sandbox | ADR-004 |
| Script compiler | ADR-004 |
| EDI codecs | ADR-011 (codec language: ADR-001) |
| Compression | ADR-003 |
| Channel clients | ADR-011 |
| Infrastructure as code | ADR-008 |
| Observability | ADR-011 |
| Tests | ADR-001 |
| Lint and format | ADR-001 |
| Local services | ADR-001 |
