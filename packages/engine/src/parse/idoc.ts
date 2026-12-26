// Documents of an IDoc flat file (WP-704, Q-742): one per control record, with partners from the
// control record's sender and receiver partner number and type (section 9 "Envelope data").
import { SpurError } from '@spur/domain';
import type { InterchangeInfo, Issue } from '@spur/edi-core';
import type { EffectiveGrammar } from '@spur/grammar';
import { type EnvelopeParty, PartnerLookup } from './partners.ts';
import type { DocumentPlan, FilePlan, PlanInput } from './plan.ts';

const broken = (message: string, offset: number): Issue => ({
  code: 'ENVELOPE_INVALID',
  severity: 'error',
  message,
  offset,
});

/** Longest part of a type name read from a file that goes into error details. */
const MAX_NAME = 35;

/**
 * Plans each IDoc as a document. A file with no control record, or with data records before the
 * first one, fails whole with ENVELOPE_INVALID. IDoc numbers are not checked for duplicates and no
 * IDoc is a test document (Q-742 point 5).
 */
export function planIdoc(input: PlanInput): FilePlan {
  const { bytes, chunk, leg, config, grammars, registry } = input;
  const interchanges = registry.get('idoc').scanEnvelope?.(bytes) ?? [];
  const first = interchanges[0]?.range.start;
  if (first === undefined) return { issues: [broken('The file holds no IDoc', 0)], interchanges };
  // A UTF-8 byte order mark may come first; anything else before the first IDoc would be lost.
  if (first > 3 || (first > 0 && bytes[0] !== 0xef)) {
    return { issues: [broken('Data records come before the first control record', 0)] };
  }
  const partners = new PartnerLookup(config.partners, 'idoc', leg.unknownPartnerPolicy);
  const documents: DocumentPlan[] = [];
  for (const [index, interchange] of interchanges.entries()) {
    const [document] = interchange.documents;
    if (document === undefined) continue;
    const { messageType = '', reference } = document;
    // Chunks are cut at the scan's own ranges, so the chunk filter compares those. The first
    // IDoc's range to parse then takes in a byte order mark before it.
    const own = document.range;
    if (chunk !== undefined && (own.start < chunk.start || own.end > chunk.end)) continue;
    const range = index === 0 ? { start: 0, end: own.end } : own;
    const grammar: EffectiveGrammar =
      leg.messageType === undefined
        ? (grammars.find('idoc', messageType) ?? noGrammar(messageType))
        : grammars.get('idoc', leg.messageType);
    const parties = partiesOf(interchange);
    const [sender] = parties.sender;
    const [receiver] = parties.receiver;
    documents.push({
      range,
      index,
      grammar,
      identifiers: {
        ...(sender && { sender: { qualifier: sender.qualifier, value: sender.id } }),
        ...(receiver && { receiver: { qualifier: receiver.qualifier, value: receiver.id } }),
      },
      fields: {
        ...partners.resolve(parties, range.start),
        test: false,
        ...(reference === undefined ? {} : { controlRef: reference }),
      },
    });
  }
  return { documents, single: interchanges.length === 1, interchanges };
}

/** SNDPRN with SNDPRT as qualifier, and RCVPRN with RCVPRT (section 9 "Envelope data"). */
function partiesOf({
  header: { fields },
}: InterchangeInfo): Record<'sender' | 'receiver', EnvelopeParty[]> {
  const party = (number: string, type: string): EnvelopeParty[] => {
    const id = fields[number];
    const qualifier = fields[type];
    return typeof id === 'string'
      ? [{ element: number, qualifier: typeof qualifier === 'string' ? qualifier : '', id }]
      : [];
  };
  return { sender: party('SNDPRN', 'SNDPRT'), receiver: party('RCVPRN', 'RCVPRT') };
}

function noGrammar(messageType: string): never {
  throw new SpurError('CONFIG_INVALID', 'No published grammar for the message type', {
    details: { editype: 'idoc', messageType: messageType.slice(0, MAX_NAME) },
  });
}
