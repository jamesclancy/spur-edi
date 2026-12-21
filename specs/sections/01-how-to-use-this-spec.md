# 1. How to use this spec

Agents build Spur in fixed stations, each with one input and one output. Contracts are frozen first, work is cut into small packages, and humans approve each phase gate.

## Factory stations

| Station | Who | Input | Output |
| --- | --- | --- | --- |
| Spec owner | Human | Business goals | This spec, change requests, gate decisions |
| Architect | Agent, human approves | This spec | ADRs and frozen contracts (sections 6, 7, 9, 10, 13) |
| Planner | Agent | Spec and contracts | Work package files `specs/wp/WP-xxx.md` (section 18) |
| Builder | Agent, one per work package | One work package | One pull request on its own branch or worktree |
| Reviewer | Agent that did not build it | PR, spec, work package | Verdict against each acceptance criterion and the rules in section 19 |
| Integrator | Agent plus CI | Approved PRs | Merged main, full test run, holdout scenario report |
| Gatekeeper | Human | Phase report | Go or no-go for the next phase |

## Rules of the line

1. Contracts first. Phase 0 freezes the ports, database schema, grammar schema, mapping SDK and GraphQL schema. Builders never edit a frozen contract; they file a change request in `specs/cr/CR-xxx.md` and stop.
2. One work package, one PR, ideally one package. A work package fits one agent session: target under 1,500 changed lines, not counting committed generated files (emitted SDL, API reports, lockfile).
3. Tests come from acceptance criteria, written before or alongside the code, never derived from the implementation.
4. Holdout scenarios are end-to-end cases kept in a separate repository that builders cannot read. The integrator runs them to judge real behaviour, not test-fitting (section 17).
5. Digital twins stand in for trading partners and servers (SFTP, FTP, SMTP, IMAP, HTTP, AS2 stub), so complete flows run without real partners.
6. Each phase ends at a gate. A human decides from a generated report: tests, coverage, holdout pass rate, open change requests.

## Clean-room rules

Spur is an original implementation built only from this spec. It must contain no source code, grammar files, plugins or mapping examples from any other EDI translator, so it can be released under the MIT license.

- Agents must not open, fetch, search or paste source code, grammar files, plugins or example mappings from any third-party EDI translator, open source or commercial. Builder agents reach the network only through an allowlist: package registries, approved library docs, UNECE.
- Allowed sources: this spec, public standards (UNECE UN/EDIFACT directories), public RFCs (for example RFC 4130 for AS2), and the docs of approved dependencies.
- Spur uses its own vocabulary and APIs as defined here. Generic industry terms such as route, channel, partner, translation and grammar are fine.
- Each PR description lists the sources consulted.
- The dependency license gate (section 17) blocks GPL, AGPL and LGPL packages.
- The humans running the factory keep a private provenance record of how this spec was written. Agents never receive it.
- If Spur will be sold or distributed, have counsel review this process. This spec is not legal advice.

## Conventions in this document

- MUST, SHOULD and MAY follow RFC 2119.
- Requirement ids look like `REQ-ENG-012`. Work packages cite them, and test names include them.
- Tenant means an isolated workspace. Operator means a person running day-to-day EDI.
- Where this spec and the code disagree, the spec wins until a change request updates it.
- The spec lives in the repo as `specs/SPEC.md`, one file per section, versioned with the code.
