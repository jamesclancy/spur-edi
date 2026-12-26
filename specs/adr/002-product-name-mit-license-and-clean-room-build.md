# ADR-002: Product name, MIT license and clean-room build

Status: Proposed
Date: 2026-12-21
Deciders: (gatekeeper to fill in)
Spec refs: D-11; section 1 clean-room rules; section 17 PR gate 5 (license allowlist); REQ-SEC-010

## Context
- D-11 (section 20) records the product name and license as decided: Spur EDI, MIT license, to confirm before the first external release.
- Section 1: Spur is an original implementation built only from the spec. It must contain no source code, grammar files, plugins or mapping examples from any other EDI translator, so it can be released under MIT.
- Section 20 risk: clean-room contamination, where an agent reads third-party EDI translator code, causes license or copyright exposure.
- Section 17 gate 5: the dependency license allowlist is MIT, MIT-0, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, 0BSD, CC0-1.0, Unlicense and MPL-2.0 (unmodified). MIT-0 was added on 2026-12-21 by the spec owner's Q-130 decision. Anything else, including GPL, AGPL, LGPL, SSPL and unknown, fails.
- REQ-SEC-010: pinned lockfile, Renovate (Dependabot since CR-045), osv-scanner, CycloneDX SBOM per build, license allowlist.

## Decision
- The product is Spur EDI, released under the MIT license. Every workspace `package.json` declares `"license": "MIT"`.
- The build is clean room, as section 1 sets out:
  - Agents never open, fetch, search or paste source code, grammar files, plugins or example mappings from any third-party EDI translator, open source or commercial.
  - Allowed sources are the spec, public standards (UNECE UN/EDIFACT directories), public RFCs and the docs of approved dependencies. Builder agents reach the network only through an allowlist: package registries, approved library docs, UNECE.
  - Spur uses its own vocabulary and APIs; generic industry terms are fine.
  - Each PR description lists the sources consulted.
  - The humans running the factory keep a private provenance record of how the spec was written; agents never receive it.
- Dependencies must pass the section 17 license allowlist; the gate runs in `pnpm verify` and CI.

## Alternatives
- None. Section 20 lists no alternative for D-11 and records it as decided.

## Consequences
- `tools/repo-checks` enforces the MIT `license` field and the dependency license allowlist (WP-001); a dependency under GPL, AGPL, LGPL, SSPL or an unknown license cannot be added.
- Container images are not covered by the npm license gate, so choices such as the local S3 service are reviewed separately (Q-012, ADR-001).
- X12 transaction-set definitions are not shipped (ADR-012).
- Section 1: if Spur will be sold or distributed, counsel reviews the process. The spec is not legal advice.
- Risks from section 20: clean-room contamination; X12 definitions are copyrighted.

## Revisit when
- Before the first external release (the D-11 gate): counsel review of the clean-room process and of the name.
- A contamination incident is found, or the license allowlist needs to change.
