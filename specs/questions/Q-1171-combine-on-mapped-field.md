# Q-1171: What "combine" builds when a field is dropped on an output field that is already mapped

- Raised by: Planner (P9 visual mapper drag and drop), 2026-12-31
- Spec: REQ-WEB-024 (new), REQ-WEB-015; Q-1011 (today's drop replaces the field's value in the write
  of the node's step); WP-922; spec owner's decision of 2026-12-31 ("dropping onto an output field
  that is already mapped asks whether to replace the mapping or combine it, with a confirm step")
- Status: answered

## Question

The spec owner asked that a drop onto a mapped output field offer to replace the mapping or combine
it. Replace is clear: today's behaviour behind a confirm step. "Combine" is not defined anywhere.
What expression should it build from the current value and the new one?

## Facts

- Every canvas output field node stands for a field some step already sets, so every drop on a canvas
  output field is a drop on a mapped field. The form and the M command can also target a mapped field.
- The graph models `??` and `+` binary expressions and template literals (`model.ts`), so these
  combine forms parse back into the graph rather than becoming code nodes; moves stay on.
- `nodes.ts` already writes `value ?? ''` (`orEmpty`) so a missing value prints as empty text, and
  `templateRaw` escapes typed text into a template literal's raw text.
- `inn.value` gives `string | undefined`; joining two values with `+` would print `undefined` for a
  missing one.

## Options

- **(a) Two combine forms in the dialog**:
  - **Use the first that is present**: `current ?? new`. The new value fills the field only when the
    current one is missing (a fallback, such as a buyer's code when the delivery party's is absent).
  - **Join as text**: `` `${current ?? ''}<separator>${new ?? ''}` `` with a separator the user types
    (default one space, may be empty), escaped as template text.
  The dialog shows the printed line for each.
- **(b) Join as text only.**
- **(c) Fallback only.**
- **(d) Let the user type any expression** (would add user-written code to the script; the canvas
  never splices user text in as code, `nodes.ts`).

## Reading taken (recommended)

Option (a): the two common meanings, both built only from expression kinds the graph models, with no
user text spliced in as code. WP-922 builds to it. Combining more than two values or across two
writes stays out of scope.

## Decision needed

Before WP-922 is built.

## Decision

Decided by the spec owner on 2026-12-31: option (a), the reading taken, as written. The dialog offers
both combine forms: "Use the first that is present" (`current ?? new`) and "Join as text" with a
separator the user types, one space by default. WP-922 builds to it.
