# WP-701b: TRADACOMS and IDoc syntax descriptions in section 9
Phase: P7 · Packages: specs/sections/09-grammar-system.md (two new subsections only), specs/sections/08-processing-pipeline.md (sniffing sentence, if WP-701 has not already added it) · Depends on: WP-701
Requirements: section 9 (grammar document, per-editype extras, REQ-GRM-007 and REQ-GRM-008 as the pattern); section 2 (`idoc`, `tradacoms` in v1.1); CR-043; Q-740 (decided 2026-12-26), Q-741, Q-742
Start condition: the AGENTS.md "Clean room" allowed list names the two Q-740 sources (a change for the spec owner to make). A builder that finds this unmet reports BLOCKED and stops; the factory's status script reads only WP ids, so it may list this package as ready.

## Goal
Section 9 holds a short, self-contained syntax description of TRADACOMS and of the SAP IDoc flat file,
so WP-702 and WP-704 build from the spec alone, as Q-740 decided. The text is written from the two
sources Q-740 allows, for syntax only: the GS1 UK TRADACOMS manual (public pages) and the SAP Help
Portal pages describing the IDoc record type version 40 control and data record layout. It cites the
pages it used. It describes the syntax and envelope only, never a message definition or an IDoc type,
and it matches the decided Q-741 and Q-742. The spec owner reviews the text in this package's PR; that
review is the gate for WP-702 and WP-704.

## Inputs
- Q-740, Q-741 and Q-742 (decided); CR-043 (approved); the existing EDIFACT and X12 text of section 9 (REQ-GRM-007, REQ-GRM-008) as the model for length and tone.
- The AGENTS.md "Clean room" allowed list, which must name the two Q-740 sources before this package reads them.

## Deliverables
1. `### TRADACOMS` under section 9 "Per-editype extras": transmission (STX..END), batches (BAT..EOB), messages (MHD..MTR), the fixed separators, the release character and the `=` tag separator, the counts the reader checks and the writer fills, and the STX, MHD and END fields the engine reads for partners, message types and references (Q-741).
2. `### SAP IDoc (flat file)`: control record and data record layout of record type version 40 as positions and lengths of the fields the codec and engine use (record name, segment name, segment number, parent segment number, hierarchy level, segment data area, IDoc number, sender and receiver partner fields, message and basic type), how documents are bounded, and what the writer fills (Q-742).
3. A "Sources" line under each subsection listing the pages used (Q-740).
4. No other section changes, and no code.

## Acceptance criteria
- [ ] AC1 The TRADACOMS subsection states every separator, every envelope segment the codec handles, and each count check, so that WP-702's acceptance criteria can be tested from it alone (Q-741 points 1, 2, 4, 6).
- [ ] AC2 The IDoc subsection gives positions and lengths for every field WP-704 reads or writes, and the document boundary rule (Q-742 points 2 to 5).
- [ ] AC3 Each subsection cites only the sources Q-740 names, and the PR description lists them as sources consulted.
- [ ] AC4 The text contains no TRADACOMS message definition and no SAP IDoc type definition, and any example uses an invented message type inside a real envelope (Q-740 point 3).
- [ ] AC5 The spec owner approves the PR (the gate for WP-702 and WP-704).

## Test plan
No tests: documentation only. `pnpm lint` and `pnpm repo:check` pass.

## Out of scope
Any code, grammar or fixture. Any source beyond the two Q-740 names. Any third-party translator's material.

## Size
About 100 to 200 changed lines of spec text.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
