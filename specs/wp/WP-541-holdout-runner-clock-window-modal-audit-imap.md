# WP-541: Holdout runner: artifact reads after clock steps, audits over modal dialogs, missing imap mailboxes
Phase: P4 · Packages: tools/holdout-runner (`src/local/worker.ts`, `src/local/env.ts`, `src/console/journey.ts`, `src/console/browser.ts`, `src/local/twins/mailbox.ts`, their tests and stubs) · Depends on: WP-314e, WP-314h, WP-314m, WP-314o
Requirements: CR-037 sections 3, 10, 12 and 13 (as approved); `specs/holdout-format.md` `expect.artifacts`, `expect.acks`, `expect.errors` and "Twin channels"; Q-287 point 6; Q-395 point 1; REQ-WEB-007; Q-668

Holdout runner fixes for gates G4 and G5 (findings HB-6, HB-7 and HB-8). These are runner bugs, not product bugs: no scenario changes and no product package changes.

## Goal
A scenario that moves its clock forward still sees every artifact of its tenant in `expect.artifacts`, `expect.acks`, `expect.errors` and `expect.events`. A console journey's `audit` item audits the page while a modal dialog is open, instead of failing because the dialog hides the main landmark. And a mailbox an `imap` channel names is created before the scenario when GreenMail answers a plain `NO` for it, as it is when a server answers `NONEXISTENT`.

## Inputs
- HB-6: `tenantArtifacts` (`src/local/worker.ts`) queries the search index over `[now - 1 day, now + 1 day)` of the scenario's clock. A `clock` step may add up to 30 days (`MAX_ADVANCE_SECONDS`, WP-314o) and steps add up without a limit, so artifacts created before the advance fall outside the window. Q-287 point 6: the search index finds the tenant's artifacts, each is read again from the tracking store and its lineage walked. `inProcessApi` (`src/local/env.ts`) reads through the API's adapters, whose clock is the scenario's offset clock.
- HB-7: the `audit` item in `src/console/journey.ts` first calls `page.hasContent()`, which in `browser.ts` looks for `getByRole('main')`. An open modal dialog (Radix, `aria-modal`) hides the rest of the page from the accessibility tree, as it must, so no main landmark is found and the item fails with "the page has no main landmark with text to audit" before axe runs. CR-037 section 10: `audit` "runs an automated WCAG 2.2 AA check of the current page".
- HB-7, second part: CR-037 section 3 says a failed step fails the scenario and no later step runs; section 10 says a serious or critical violation fails the step. So a failed audit must still end the journey (Q-668).
- HB-8: `imapflowConnect` (`src/local/twins/mailbox.ts`) treats a failed `mailboxOpen` as a missing mailbox only when `serverResponseCode` is `NONEXISTENT`. GreenMail answers `SELECT` of a missing mailbox with a plain `NO` and no response code, so `prepare` throws instead of creating it (Q-395 point 1: the runner creates a missing remote location).

## Deliverables
1. **HB-6: artifact window.** The local target remembers when the scenario's stack started (its clock's time before any `clock` step), and `tenantArtifacts` queries from one day before that start to one day after the scenario clock's current time, so any number of `clock` steps keeps every artifact of the tenant in range. The other reads that use the clock (runs, channel health, archives) are checked for the same fault and fixed the same way if they have it.
2. **HB-7: audits over modal dialogs.** The content check that guards `audit` accepts an open modal dialog: when a visible `dialog` or `alertdialog` with text is present, the page has content; otherwise the main landmark rule stays. Axe still runs on the whole document, so the dialog and anything the dialog leaves exposed are audited. The `ConsolePage` doc comment and the symptom text are updated ("the page has no main landmark or open dialog with text to audit"). The page with the dialog open is never reported as empty, and an empty or error page still fails as before (review of #304).
3. **HB-7: failure still ends the journey.** No change to `runJourney`: a failed `audit` ends the journey, as CR-037 section 3 says (Q-668). If the spec owner decides Q-668 otherwise, that is a follow-up package after a CR.
4. **HB-8: missing mailbox.** `count` treats a failed `mailboxOpen` as "missing" when the error carries `NONEXISTENT`, or when it is a plain `NO` and a `LIST` of that exact mailbox name (with the server's delimiter) returns nothing. Any other failure, and a `NO` for a mailbox that `LIST` shows, still throws, so a refused login or a permission error is never taken for a missing mailbox. `clear` and `prepare` use the same rule. Marked `// SPEC-Q-395` as now.
5. **Report rules unchanged.** Symptoms still name the step, item number and kind only; no mailbox name, page text or axe node detail is printed (CR-037 section 15).

## Acceptance criteria
- [ ] AC1 With a fake search index and tracking store, a tenant with artifacts created at the scenario's start, after a `clock` step of 30 days, and after two further steps of 30 days each, `tenantArtifacts` returns all of them; the query's window starts at most one day before the stack's start and ends at least one day after the moved clock (CR-037 sections 12 and 13, Q-287 point 6).
- [ ] AC2 On the local stack (integration tag), a scenario-like test drops a file, advances the clock 30 days, and `expect.artifacts`, `expect.acks` and `expect.errors` still match the file's artifacts (CR-037 section 13, `expect.artifacts`).
- [ ] AC3 With a fake `ConsolePage`, an `audit` item while only an open modal dialog has text runs the audit and passes when it finds nothing serious; a page with neither a main landmark nor an open dialog with text still fails with the updated symptom (CR-037 section 10).
- [ ] AC4 In a real browser (the runner's console browser integration test), an `audit` item with a console modal dialog open (for example a confirm dialog) runs axe and passes, in the light and the dark theme; an injected serious violation inside the dialog fails the item with its rule id only (REQ-WEB-007, CR-037 sections 10 and 15).
- [ ] AC5 A failed `audit` item still ends the journey: the next item does not run, and the scenario's symptom names the audit item (CR-037 section 3, Q-668).
- [ ] AC6 With the mail twin stub, `prepare` on an `imap` channel whose mailbox the server answers with a plain `NO` (no response code) and does not list creates the mailbox and then finds it empty; a `NO` with `NONEXISTENT` behaves the same; a `NO` for a mailbox that `LIST` shows, and a refused login, fail the setup with the existing symptom (Q-395 point 1, "Twin channels").
- [ ] AC7 On the local stack's GreenMail (integration tag), an `imap` channel naming a mailbox that does not exist is prepared, a dropped message is appended to it and the channel receives it (Q-395 point 1).

## Test plan
- Unit tests in `tools/holdout-runner/test/` (`worker.test.ts`, `console.test.ts`, `twins-mail.test.ts` with `mail-twin-stubs.ts` taught a plain `NO`) for AC1, AC3, AC5 and AC6.
- Integration tests under the existing integration tag (`clock.int.test.ts`, `console-browser.int.test.ts`, `stack.int.test.ts`) for AC2, AC4 and AC7. They use the runner's own test fixtures, never holdout scenarios.
- Test names carry the ids, for example `CR-037 section 10 audit runs while a modal dialog hides the main landmark`.

## Out of scope
- Reading or changing any holdout scenario, `specs/holdout-format.md` or CR-037 (Q-668 decides whether a CR follows).
- Product changes in `apps/web` (WP-540) or elsewhere.
- Any frozen contract; none is involved.

## Size
About 300 to 500 changed lines with tests.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
