# WP-850: Spec and ADR edits for search on DynamoDB
Phase: P8 · Packages: specs/sections (04, 05, 06, 07, 15, 16, 17, 20), specs/adr (README, 003, 005, 014) · Depends on: WP-845b, WP-846
Requirements: REQ-CON-009 (ADR format); ADR-014; spec owner decision of 2027-01-01

## Goal
The spec says what the code does after ADR-014: search lives in a DynamoDB table fed by the
stream, with counters for stats, and OpenSearch is gone. No requirement is added or weakened
beyond what the spec owner decides on Q-1235 to Q-1243. Where a question is still open, the
text names it instead of choosing an answer.

## Inputs
- ADR-014 and the questions it raises.
- Every section line that names OpenSearch:
  - section 4: diagram node `SRCH`, components table row, `SearchIndex` comment, AWS topology
    bullet "use DynamoDB, S3, SQS and OpenSearch", local topology `pnpm dev` list;
  - section 5: stack row Search index, Local services row, AWS services list;
  - section 6: `search/` and `adapters-aws/` lines;
  - section 7: intro, the "Search index (OpenSearch)" subsection, REQ-TRK-005;
  - section 15: REQ-SEC-001 ("OpenSearch queries");
  - section 16: the alarm "OpenSearch cluster health not green", housekeeping "index
    lifecycle";
  - section 17: Integration row;
  - section 20: D-02 and D-03 rows.
- ADR README index, ADR-003 consequences, ADR-005 status.

## Deliverables
1. Section 7's "Search index" subsection is rewritten from ADR-014's Items and GSIs tables in
   short form:
   - a separate table, keys built in `packages/search`;
   - versioned upserts;
   - counters kept in the same transaction;
   - TTL retention;
   - no OpenSearch.

   Add `REQ-SRCH-003` only if the spec owner accepts Q-1235 ("a list page may hold fewer than
   `first` items when the read budget is spent; the cursor continues"). Until then, leave a
   `Q-1235` note.
2. REQ-TRK-005 reads "lists, search and stats read the search table". REQ-SEC-001 reads
   "DynamoDB keys for the tracking and search tables carry the tenant id".
3. Section 4:
   - The diagram node reads "Search<br/>DynamoDB".
   - The components row reads "DynamoDB search table, fed by the Streams indexer Lambda |
     dynamodb-local fed in-process, or memory".
   - The `SearchIndex` comment reads "DynamoDB in AWS and locally; memory for unit tests".
   - Remove `opensearch` from the `pnpm dev` list.
4. Section 5: the Search index row reads "Amazon DynamoDB (search table, ADR-014); dynamodb-local
   locally". Remove OpenSearch from the services lists.
5. Section 16: replace the cluster-health alarm with "search table throttling; search read budget
   exhausted (ADR-014)". Housekeeping reads "TTL on the search table".
6. Section 17's Integration row: remove OpenSearch.
7. Section 20: D-03's default reads "DynamoDB search table (ADR-014)". OpenSearch moves to the
   alternatives.
8. ADRs:
   - Set ADR-005's status to "Superseded by ADR-014 (2027-01-01)".
   - Set ADR-014's status to "Accepted", with its date, when the spec owner has decided Q-1235 to
     Q-1243. If they are not all decided, leave it "Proposed" and say so in the PR.
   - Add ADR-014 to the README index.
   - ADR-003's decision line reads "DynamoDB for console search (ADR-014)".
   - `tools/repo-checks/test/adr-check.test.ts` (WP-009 AC3) expects exactly one ADR to own each
     section 20 decision. It maps D-03 to ADR-005, so ADR-014's `Spec refs` does not name D-03
     yet. When the spec owner accepts ADR-014, move D-03 to ADR-014's `Spec refs`, remove it from
     ADR-005's, and update that test's mapping to `'D-03': '014'`. The PR explains the change:
     the spec change moved the decision's owner.
9. Record in section 7 that the frozen port's comment "OpenSearch in AWS and locally" is stale
   and harmless, rather than raising a CR for a comment.

## Acceptance criteria
- [ ] AC1 `grep -i opensearch specs/sections` finds only the D-03 alternatives entry and a
  history note in section 7 (ADR-014).
- [ ] AC2 The ADR check (`tools/repo-checks` adr-check) passes, with ADR-014 in the index
  (REQ-CON-009).
- [ ] AC3 No requirement id is removed. Each changed requirement's new text is quoted in the PR
  description next to the old text.
- [ ] AC4 Every open question ADR-014 raises is named where the spec depends on it, and no text
  takes an answer the spec owner has not given.

## Test plan
- Repository checks (`pnpm verify`'s adr-check and markdown lint).

## Out of scope
- Code.
- Sections 18 and 19 beyond the P8 table rows this plan already added.

## Definition of done
PR gates in section 17 pass; reviewer verdict is approve; no open SPEC-Q markers without a question file.
