# WP-916: Saving an imported grammar's code lists from the browser
Phase: P9 · Packages: apps/web (lib/grammars: code-list saver; the X12 import dialog's result step) · Depends on: WP-825, WP-515, WP-523
Requirements: REQ-CL-001, REQ-CL-002, REQ-GRM-020, REQ-WEB-004, REQ-WEB-011; Q-1103 (the backlog item it left), Q-1082; P7 backlog entry of 2026-12-31 ("code-list saving"), moved to P9

## Goal
When a grammar import in the browser brings code lists with it, the console can save them to the
tenant as well as the grammar draft. Today the X12 template import only names its code lists (Q-1103).
A shared saver creates each code list, or handles a code list with the same code that already exists.
The X12 import uses it now, and the EDIFACT import (WP-918) uses it later.

## Inputs
Q-1103 (decision: the X12 import saves the grammar only and names the code lists; saving them went to
the backlog); the existing mutations `upsertCodeList(input: CodeListInput!)` with `entries`, and the
Code lists screen (WP-515, WP-523); the X12 import dialog (WP-825).

## Deliverables
1. A code-list saver in `apps/web/src/lib/grammars`. Input: the imported code lists, each a code, a
   name, columns and entries. For each list it looks up the tenant's list with that code, then creates
   it, or offers keep, replace or skip for one that exists, showing how many entries differ. It saves
   through `upsertCodeList`, reports each list's result, and keeps going after one list fails.
2. The X12 import's result step offers "Also save N code lists", for Developer and Admin only.
3. Size handling: when a list has more entries than one request may carry under the API's limits, it
   is saved by the documented route for that, or the step stops with a clear message. If no existing
   mutation can carry it, raise a question and stop at the clear message.

## Acceptance criteria
- [ ] AC1 An X12 template import with two code lists saves the grammar draft and both lists. The Code
  lists screen shows them with their entries (component test with mocked API; REQ-CL-001).
- [ ] AC2 A list whose code exists is not changed unless the user picks replace. Skip leaves it as it
  was (test).
- [ ] AC3 When one list fails, the step reports it and saves the others. Running the step again does
  not create duplicates (test).
- [ ] AC4 Viewers and Operators do not see the option (REQ-WEB-004). The API still refuses them, which
  the existing API tests already cover.
- [ ] AC5 It needs no change to `apps/api/schema.graphql`. If one is needed, the builder writes a CR
  and stops.

## Test plan
Unit tests for the saver; component tests for the X12 result step.

## Out of scope
EDIFACT import (WP-917, WP-918); CSV import changes; server-side bulk import.

## Frozen contracts
None expected. `apps/api/schema.graphql` and `packages/db/schema` are read only; a needed change goes
to a CR (CR-141 is the next free number).

## Size
About 500 to 800 changed lines.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
