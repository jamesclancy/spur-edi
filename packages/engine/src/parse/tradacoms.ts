// Documents of a TRADACOMS file (WP-703, Q-741): one per MHD..MTR message, with partners from the
// codes of STX elements 2 and 3 and the sender's transmission reference (STX element 5) as the
// file's control number (REQ-ENV-004, section 9 "TRADACOMS").
import { SpurError } from '@spur/domain';
import type { EffectiveGrammar } from '@spur/grammar';
import { NumberScan } from './control-numbers.ts';
import { fileIssues } from './envelope.ts';
import { envelopeFacts, PartnerLookup } from './partners.ts';
import type { DocumentPlan, FilePlan, PlanInput } from './plan.ts';

/** Longest part of a type name read from a file that goes into error details. */
const MAX_NAME = 35;

/**
 * Plans each message of the file's transmissions as a document. A broken envelope (END count, MHD
 * sequence, segments outside a message) fails the file; a message's own MTR count fails only that
 * message when it is parsed. A chunk job takes the messages whose scan range lies inside its chunk:
 * the ranges the chunk planner cut at, never widened (WP-704 review). A message is parsed on its
 * own: TRADACOMS separators are fixed, so it needs no header. No acknowledgement is generated
 * (Q-741 point 5).
 */
export function planTradacoms(input: PlanInput): FilePlan {
  const { bytes, chunk, leg, config, registry } = input;
  const interchanges = registry.get('tradacoms').scanEnvelope?.(bytes) ?? [];
  const issues = fileIssues(bytes, 'tradacoms', interchanges);
  if (issues.length > 0) return { issues, interchanges };

  const partners = new PartnerLookup(config.partners, 'tradacoms', leg.unknownPartnerPolicy);
  const scan = new NumberScan(partners);
  const total = interchanges.reduce((n, i) => n + i.documents.length, 0);
  const documents: DocumentPlan[] = [];
  let index = 0;
  for (const interchange of interchanges) {
    const facts = envelopeFacts('tradacoms', interchange);
    for (const document of interchange.documents) {
      const { range, messageType = '', reference } = document;
      const at = index++;
      // Q-825: MHD references count 1..n in every transmission, so only the transmission's own
      // reference is a control number.
      const { reference: _reference, ...boundary } = document;
      const numbers = scan.of(facts, interchange, boundary);
      if (chunk !== undefined && (range.start < chunk.start || range.end > chunk.end)) continue;
      const parties = facts.parties(undefined);
      const [sender] = parties.sender;
      const [receiver] = parties.receiver;
      documents.push({
        range,
        index: at,
        grammar: grammarOf(input, messageType),
        identifiers: {
          ...(sender && { sender: { qualifier: sender.qualifier, value: sender.id } }),
          ...(receiver && { receiver: { qualifier: receiver.qualifier, value: receiver.id } }),
        },
        numbers,
        fields: {
          ...partners.resolve(parties, range.start),
          test: false,
          ...(reference === undefined ? {} : { controlRef: reference }),
        },
      });
    }
  }
  return { documents, single: total === 1, interchanges };
}

/**
 * The leg's message type, else the grammar the MHD type and version name (`WIDGET_1`), then one
 * named after the type alone, as for EDIFACT.
 */
function grammarOf({ leg, grammars }: PlanInput, messageType: string): EffectiveGrammar {
  if (leg.messageType !== undefined) return grammars.get('tradacoms', leg.messageType);
  const type = messageType.includes('_') ? messageType.slice(0, messageType.lastIndexOf('_')) : '';
  const found =
    grammars.find('tradacoms', messageType) ??
    (type === '' ? undefined : grammars.find('tradacoms', type));
  if (found !== undefined) return found;
  throw new SpurError('CONFIG_INVALID', 'No published grammar for the message type', {
    details: { editype: 'tradacoms', messageType: messageType.slice(0, MAX_NAME) },
  });
}
