# Q-1135: What "keep" and "skip" do for an imported code list the tenant already has

- Raised by: Builder (WP-916), 2026-12-31
- Spec: WP-916 Deliverable 1 ("offers keep, replace or skip for one that exists") and AC2 ("not
  changed unless the user picks replace. Skip leaves it as it was")
- Status: answered

## Question

The saver offers keep, replace or skip for an imported code list whose code the tenant already
has. AC2 says only replace changes the list, so keep and skip both leave it as it was. How do they
differ, which is the default, and what is offered for a code the tenant does not have yet?

## Options

1. **Both leave the list unchanged and differ in the report (taken).** Keep means "use the
   tenant's list": the grammar's `codes` reference is satisfied by the list already there, and the
   result says "the existing list was kept as it was". Skip means "do not save this list" and the
   result says "skipped; nothing was saved". Keep is the default, so nothing changes unless the
   user picks replace. A list the tenant does not have is always created, as Deliverable 1 says;
   one the tenant already holds with the same name, columns and entries needs no choice and is
   reported as already saved, so running the step again creates nothing twice (AC3).
2. **Keep merges.** Keep adds the imported entries the tenant's list lacks, as a CSV import in
   MERGE mode does. This changes the list without replace, against AC2.
3. **Skip also applies to new lists.** Each new list gets a create or skip choice. More clicks for
   the common case, and Deliverable 1 says new lists are created.

## Conservative reading taken

Option 1. `apps/web/src/lib/grammars/code-list-saver.ts` is marked `// Q-1135`.

## Decision

Decided by the spec owner on 2026-12-31.

Accepted option 1: keep and skip both leave the existing list unchanged and differ only in the
reported result ("kept as it was" or "skipped"); keep is the default, and new lists are always
created.
