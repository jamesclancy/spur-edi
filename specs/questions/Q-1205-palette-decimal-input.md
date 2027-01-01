# Q-1205: How a palette function converts a value that is not text

- Raised by: Builder (WP-923), 2026-12-31
- Spec: REQ-WEB-023; WP-923 deliverable 1 ("the input converts as the step form's `buildValue` does
  for that function (for example a decimal read for `fmt.decimal`), or the edit is refused with the
  reason when the value cannot be the function's input")
- Status: answered

## Question

WP-923 says a wrapped value converts as `buildValue` converts it, and gives "a decimal read for
`fmt.decimal`" as the example. `buildValue` never makes a decimal read: for `fmt.decimal` it reads
the field as text (`inn.value(path, field)`), which is what `ctx.fmt.decimal(v: string | null,
places)` takes. A palette drop does not choose how a field is read; it wraps the expression that is
already there. What should happen when that expression is a decimal read (`inn.decimal(...)`, a
`Decimal | null`), a number (`inn.count(...)`), a record or true/false?

## Facts

- `ctx.fmt.date`, `ctx.fmt.decimal`: `string | null`. `ctx.fmt.pad`, `ctx.codes.*` keys and
  `ctx.state.get` keys: `string`; the step form adds `?? ''` to a value that may be missing.
- The wrapped expression's text must stay unchanged inside the call (WP-923 AC2).

## Options

1. Text as it is; `?? ''` for a value that may be missing where the parameter is `string`; a decimal
   read for `fmt.decimal` becomes `<read>?.toFixed() ?? null` (exact, keeps the read's text);
   anything else not text (numbers, other decimal uses, records, true/false) is refused with the
   reason.
2. As option 1, but refuse a decimal read too.
3. Convert numbers with `String(...)` as well.

## Conservative reading taken

Option 1: it keeps the wrapped text unchanged, converts only where the conversion is exact and
the WP names it, and refuses the rest with the reason. A value whose type the canvas cannot tell
(a code expression, `ctx.now()`, a state read) is treated as text that may be missing, as the step
form treats a variable. Marked `SPEC-Q-1205` (now `Q-1205`, decided) in `packages/mapping-graph/src/nodes.ts` (`asInput`).

## Decision needed

Before the P9 visual mapper is released to users.

## Decision

Decided by the spec owner on 2026-12-31: option 1, the reading taken, as written ("Accept"). A
decimal read is converted with `x?.toFixed() ?? null` only for "Round a decimal"
(`ctx.fmt.decimal`); any other value that is not text is refused with the reason.
