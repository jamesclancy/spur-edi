# ADR-012: X12 definitions

Status: Accepted (Gate G1, 2026-12-22)
Date: 2026-12-21
Deciders: spec owner (gatekeeper), Gate G1
Spec refs: D-10; REQ-GRM-012; section 20 X12 licensing risk; Q-007

## Context
- REQ-GRM-012: Spur ships X12 envelope grammars only until licensing is settled. An importer accepts customer-supplied definitions in a documented CSV or JSON template. The X12 syntax (separators, ISA layout, envelope nesting, counts) is not the licensed part; ASC X12's transaction-set definitions, segment and element dictionaries and code lists are.
- Section 20 risk: X12 definitions are copyrighted, so Spur cannot ship X12 grammars.
- Q-007: the x12 sample grammar is the real envelope wrapping an invented, clearly fictional transaction set with invented segment ids.
- Section 2: X12 support comes from customer-supplied definitions.

## Decision
Working decision until G1 (the spec's default): X12 definitions are customer-supplied and imported. Spur ships the X12 envelope grammars (ISA, GS, ST, SE, GE, IEA) only.

Decided at Gate G1 (2026-12-22): X12 definitions are customer-supplied and imported, as the working decision above. Spur ships the envelope grammars only; the WP-114 importer and template deliver the rest.

## Alternatives
- License from ASC X12 or an authorised data partner. Not the default: licensing is not settled (REQ-GRM-012), and section 20 calls for legal review before bundling anything beyond envelopes. The spec gives no other reason.

## Consequences
- The grammar importer for customer-supplied X12 definitions and its CSV or JSON template are part of P1.
- Samples, tests and golden files use invented transaction sets and segment ids only (Q-007); nothing is copied from ASC X12 guides.
- Section 1 counsel review still applies before release; the spec is not legal advice.
- Risk from section 20: X12 definitions are copyrighted; mitigated by the importer and legal review before bundling.

## Revisit when
- Gate G1: the gatekeeper settles X12 licensing. Evidence: a licence offer from ASC X12 or an authorised data partner, and legal review of what may be bundled.
