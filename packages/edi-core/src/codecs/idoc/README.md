# IDoc flat file codec (WP-704)

Reads and writes SAP IDoc flat files of record type version 40, as section 9 "SAP IDoc (flat
file)" describes them. IDoc XML is read with the `xml` editype.

**The record positions are provisional (Q-826).** They are derived from the field order and
lengths of `EDI_DC40` and `EDI_DD40` and have not been checked against a real IDoc flat file.
Check them against real samples before production use. Every position the codec uses is in
`records.ts`, so a correction changes that one table.

- `scan.ts`: one document per control record (Q-742 point 2); the control record is the header.
- `reader.ts`: the control record becomes an `EDI_DC40` record; each data record a record of the
  segment its `SEGNAM` names, with fields cut from `SDATA` like a fixed-width record.
- `writer.ts`: computes `SEGNUM`, `PSGNUM` and `HLEVEL` from the tree and repeats `DOCNUM`. A group
  whose first record is a data segment makes that segment the parent of the group's other
  children.

Readings taken where the sources say nothing (Q-845, accepted as provisional): LF ends each record
on write (CR LF is accepted on read); records are padded to full width with blanks; numeric header
fields are zero-filled; data records carry `EDI_DD40` in `TABNAM`; a top-level segment has `PSGNUM`
0 and `HLEVEL` 01. Control record columns outside the table are written blank and ignored on read.
The scan starts a document only at a line whose whole `TABNAM` is `EDI_DC40` and that reaches the
`IDOCTYP` column, which bounds the scan's memory on hostile input.
