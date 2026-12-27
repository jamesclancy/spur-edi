import { childId, SpurError } from '@spur/domain';
import type { EffectiveGrammar } from '@spur/grammar';
import type { Artifact, CompiledConfig, CompiledOutboundLeg } from '@spur/ports';
import type { GrammarLookup } from '../parse/config.ts';
import { envelopeFacts } from '../parse/partners.ts';
import { type RecordedGrammar, recordedGrammar } from '../parse/recorded-grammar.ts';
import { registry } from '../parse/stage.ts';
import { acknowledgementLeg, CONTRL_VERSION, legGone } from './generate.ts';
import { TA1_GRAMMAR } from './x12.ts';

/** An acknowledgement is an outbound document made from the received file itself. */
export const isAcknowledgement = (artifact: Artifact, file: Artifact): boolean =>
  artifact.stage === 'translated' && artifact.parentIds[0] === file.id;

/**
 * What the envelope step needs to send a stored acknowledgement again: its leg in the current
 * settings of the partner, and its grammar. The grammar is the one its record names (`named`,
 * WP-715, SPEC-Q-540). Without a record, from before WP-715, it is looked up again: the grammar the
 * group it answers asks for, read from the file's `bytes`. A TA1 has its built-in grammar.
 */
export function acknowledgementSource(
  artifact: Artifact,
  file: Artifact,
  bytes: Uint8Array | undefined,
  config: CompiledConfig,
  grammars: GrammarLookup,
  named?: RecordedGrammar,
): { grammar: EffectiveGrammar; parentId: string; leg?: CompiledOutboundLeg } {
  const { id, messageType, toPartnerId, routeId } = artifact;
  const partner = config.partners.find((p) => p.id === toPartnerId);
  const legId = partner?.attributes.acknowledgement?.outboundLegId;
  // WP-320: the leg the generator set, found again, so a restart runs no filter hook either.
  const route = config.routes.find((r) => r.id === routeId);
  const leg = acknowledgementLeg(config, route, artifact, legId);
  if (legId !== undefined && leg === undefined) {
    const { code, message, details } = legGone(legId);
    throw new SpurError(code, message, { details });
  }
  const rest = { parentId: file.id, ...(leg === undefined ? {} : { leg }) };
  if (messageType === 'TA1') return { grammar: TA1_GRAMMAR, ...rest };
  if (named !== undefined) {
    const editype = artifact.editype ?? (messageType === 'CONTRL' ? 'edifact' : 'x12');
    return { grammar: recordedGrammar(grammars, editype, messageType, named), ...rest };
  }
  if (messageType === 'CONTRL') {
    const type = { type: messageType, version: CONTRL_VERSION };
    return { grammar: grammars.forEnvelope('edifact', type), ...rest };
  }
  // The same numbers as in `Acknowledger.run`: they make the ids.
  if (bytes === undefined) throw new SpurError('INTERNAL', 'The file bytes are needed');
  let slot = 0;
  for (const interchange of registry.get('x12').scanEnvelope?.(bytes) ?? []) {
    for (const index of interchange.groups.keys()) {
      if (childId(file.id, 'translated', slot + 1 + index) !== id) continue;
      const version = envelopeFacts('x12', interchange).groupVersion(index);
      return { grammar: grammars.forEnvelope('x12', { type: messageType, version }), ...rest };
    }
    slot += 1 + interchange.groups.length;
  }
  throw new SpurError('NOT_FOUND', 'The file has no group for the acknowledgement');
}
