import type { Editype } from '@spur/domain';
import type { EffectiveGrammar } from '@spur/grammar';
import { CONTRL_VERSION } from '../acks/generate.ts';
import type { GrammarLookup } from './config.ts';

/** The name and version of the grammar a stored tree was checked with (SPEC-Q-540). */
export interface RecordedGrammar {
  readonly messageType: string;
  readonly version: number;
}

/**
 * The grammar a stored tree is written with (SPEC-Q-540): by a merge member in the flush, and by a
 * document or acknowledgement restarted from its stage (WP-715: one helper for both).
 *
 * A tree's record names the grammar it was checked with: that name at that version, or, when the
 * snapshot no longer holds that version (a tenant may publish a newer one while a document waits),
 * the newest grammar of that name. A tree stored before its stage wrote the record gets the grammar
 * its message type names, then for EDIFACT and X12 the one the envelope lookup finds for that type
 * (WP-308): a 997, 999 or CONTRL has the grammar of its transaction set or version, and a CONTRL
 * the one at the version the acknowledgement step writes.
 */
export function recordedGrammar(
  grammars: GrammarLookup,
  editype: Editype,
  messageType: string | undefined,
  named: RecordedGrammar | undefined,
): EffectiveGrammar {
  // SPEC-Q-540
  if (named !== undefined) {
    return (
      grammars.at(editype, named.messageType, named.version) ??
      grammars.get(editype, named.messageType)
    );
  }
  const own = messageType === undefined ? undefined : grammars.find(editype, messageType);
  if (own !== undefined) return own;
  if (messageType !== undefined && (editype === 'edifact' || editype === 'x12')) {
    const version = messageType === 'CONTRL' ? CONTRL_VERSION : undefined;
    return grammars.forEnvelope(editype, { type: messageType, version });
  }
  return grammars.get(editype, messageType);
}
