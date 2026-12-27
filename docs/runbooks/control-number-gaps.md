# Control-number gaps from a merged file over the size cap

An operational runbook (WP-715), not an alarm's. It explains why a partner can see control numbers
skipped after a merged file failed with `FILE_TOO_LARGE`, and why nothing was lost.

## What happens

A merge batch is written by the `flush` job (section 8 stage 4). The job takes its control numbers
first, as one range per level and partner, owned by the merged file (CR-040):

- X12: the interchange number (ISA13), the group numbers (GS06) and the set numbers (ST02);
- EDIFACT: the interchange reference (UNB 0020) and the message references (UNH 0062).

Only then is the interchange written and its size checked against the file cap, `SPUR_MAX_FILE_BYTES`
(default 50 MB, NFR-06). The worker reads the cap from its environment, for received files and
merged files alike. A merged file over the cap is neither stored nor sent: the batch's file ends in
`error` with `FILE_TOO_LARGE`, the batch stays `flushing`, and its documents stay `ok` (Q-447).

The range stays taken: the next file for that partner starts after it. Until the batch is sent,
its numbers are a gap in the partner's sequence. Nothing is lost: the documents are still in the
batch, and the numbers belong to that batch's merged file alone.

## How to recognise it

- The partner reports a skipped interchange, group or message number.
- The Errors queue holds a file for that partner's merge leg with `FILE_TOO_LARGE` from about the
  time the gap starts. Its details give `batchId`, `bytes`, `maxBytes` and `documents`; never any
  payload.
- Logs by `tenantId`, `artifactId` (the batch's file) and `code` = `FILE_TOO_LARGE` show the flush.
- The counters page (`counters`, key prefix `ctl:<standard>:<level>:<partnerId>`) shows the counter
  moved on past the numbers that were never sent.
- No acknowledgement is expected for it: the group numbers of a merged file are recorded for
  acknowledgement matching only once it is written, so no `ack-overdue` alarm follows.

## What to do

- **Send the batch.** Make it fit the cap, then retry the batch's file (`retryArtifacts`). The retry
  writes the same members with the same range (REQ-ENG-005, WP-714), so the file goes out with
  exactly the skipped numbers, later than files with higher ones. The gap closes.
  - Raise `SPUR_MAX_FILE_BYTES` on the worker only within what the Lambda limits allow.
  - Lower the leg's merge batch caps (CR-040) so later batches stay under the cap. That does not
    change a batch already `flushing`.
- **Leave it.** If the documents are sent some other way (for example a reprocess on a leg that
  does not merge), the batch's numbers stay unused for good.

Do not reset the counter to close the gap: a reset makes later files reuse numbers the batch
owns, which a retry would then send twice.

## What to tell the partner

The skipped numbers belonged to one interchange that was held back for its size. It was never sent,
so they received nothing under those numbers and nothing is missing. Either it arrives later with
those numbers, or the numbers stay unused. A partner should not treat the gap as a lost interchange
or ask for a resend of it.
