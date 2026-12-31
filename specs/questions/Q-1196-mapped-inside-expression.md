# Q-1196: Is a field "mapped" when the write sets it only inside an expression?

- Raised by: Builder (WP-922), 2026-12-31
- Spec: REQ-WEB-024; WP-922 deliverable 1 (`writeState` "says whether the target field is mapped in
  that write and returns its current value"); Q-1011 review round 2 (the separate `set`); Q-1171
- Status: answered

## Question

WP-922 asks before changing a field that a write already sets. Most writes name their fields in an
object literal, so the current value is plain to see: `out.set('header', { orderNumber: po })`.
Some writes pass a composite, or all their fields, as an expression:
`out.set('header', { buyer: b })` or `out.set('header', fields)`. A drop on `header · buyer.id`
then cannot tell whether `b` holds an `id`, and has no expression for its current value to show
or to combine with. Q-1011 round 2 already handles such a drop: in `map`'s body a separate
`out.set('header', { buyer: { id: … } })` goes straight after the write, and in a loop the drop is
refused. Should WP-922's dialog also appear for these drops?

## Options

1. **Not mapped.** `writeState` reports a field as mapped only when the write's own object literal
   names it. A drop onto a field inside an expression keeps Q-1011's behaviour with no dialog (a
   separate `set` in `map`'s body, a refusal in a loop).
2. **Mapped, with replace only.** The dialog appears, says the current value is not known, and
   offers Replace and Cancel; Combine is not offered, since there is no current value to combine.
3. **Refuse the drop** and ask the user to change the step in the code view.

## Conservative reading taken

Option 1: the dialog shows only what the canvas knows, combine always has a real current value,
and no existing behaviour changes. Marked `SPEC-Q-1196` (now `Q-1196`, decided) in `packages/mapping-graph/src/edit.ts`
(`writeState`). The canvas does not draw an output field node for a field held in an expression,
so only the "Add a mapping line" form and the M command can reach this case.

## Decision needed

Before the P9 visual mapper is released to users.

## Decision

Decided by the spec owner on 2026-12-31: option 1, "Accept: not mapped". A field the write sets
only inside an expression does not count as mapped, so no dialog opens; the new line overrides it
at run time (Q-1011's separate `set` in `map`'s body, a refusal in a loop). A later package could
detect nested writes.
