// The data segment layouts of an IDoc grammar: fixed-width records (section 9 fixed-width extras)
// whose record id is `SEGNAM` and whose field `start` counts from the first character of `SDATA`.
import { SpurError } from '@spur/domain';
import type { GrammarDocument } from '@spur/grammar';
import { type FixedLayout, fixedLayout } from '../fixed/layout.ts';
import { CONTROL_RECORD, DATA_HEADER, SDATA_LENGTH } from './records.ts';

const layouts = new WeakMap<GrammarDocument, FixedLayout>();

/**
 * The fixed-width layout of the grammar's data segments, built once per grammar document. The
 * control record is left out: its columns come from `records.ts`, whatever the grammar says. A
 * segment wider than `SDATA` or with a record id longer than `SEGNAM` is `GRAMMAR_INVALID`.
 */
export function idocLayout(grammar: GrammarDocument): FixedLayout {
  const cached = layouts.get(grammar);
  if (cached !== undefined) return cached;
  const { [CONTROL_RECORD]: _control, ...segments } = grammar.records ?? {};
  // The record id is not read from SDATA; a one-column id keeps the fixed layout's rules.
  const layout = fixedLayout({
    ...grammar,
    syntax: { ...grammar.syntax, recordId: { start: 1, length: 1 } },
    records: segments,
  });
  for (const record of layout.byRec.values()) {
    if (record.width > SDATA_LENGTH || record.recordId.length > DATA_HEADER.SEGNAM.length) {
      throw new SpurError('GRAMMAR_INVALID', 'An IDoc segment does not fit the data record', {
        details: { recordId: record.rec },
      });
    }
  }
  layouts.set(grammar, layout);
  return layout;
}
