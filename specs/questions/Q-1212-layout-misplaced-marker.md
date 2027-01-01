# Q-1212: What a node move does with a `spur-layout` comment that is not at the fixed place

- Raised by: Builder (WP-924), 2026-12-31
- Spec: REQ-WEB-025; WP-924 deliverable 3 ("a marked block elsewhere is left as ordinary comment
  text"); WP-924b deliverable 4 ("the next node move or Reset rewrites it"); Q-1170
- Status: answered

## Question

A marked comment before the export, or a second one, makes the layout unusable with a warning.
A node move or Reset rewrites the block at the fixed place. Should it also remove the other marked
comments, so the warning goes away?

## Facts

- A comment before the export sits in the preamble, which the printer keeps byte for byte and
  which the user wrote.
- While another marked comment stays, the script has two markers, so the rewritten block is still
  ignored with the "more than one" warning after the next parse.

## Options

1. Leave every marked comment that is not at the fixed place untouched; the warning stays until
   the user removes it in the Code tab.
2. Remove such comments on the next move or Reset.

## Conservative reading taken

Option 1: the library never deletes text the user wrote outside the block, as deliverable 3
says. The warning names the cause. Marked `Q-1212` (decided) in `packages/mapping-graph/src/layout.ts`
(`findLayoutBlock`).

## Decision needed

Before WP-924b is built (its warning text can tell the user to remove the extra comment).

## Decision

Decided by the spec owner on 2027-01-01: option 1, the reading taken, as written ("Accept"). A
marked comment that is not at the fixed place is never removed by a move or a Reset; WP-924b's
warning tells the user to remove it.
