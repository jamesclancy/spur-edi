import { SpurError, type UnknownPartnerPolicy } from '@spur/domain';
import {
  type EdifactInterchangeInfo,
  type InterchangeInfo,
  type X12EnvelopeInfo,
  x12EnvelopeInfo,
} from '@spur/edi-core';
import type { CompiledPartner } from '@spur/ports';

/** An identifier as an envelope carries it, with the element it came from. */
export interface EnvelopeParty {
  readonly element: string;
  /** Empty when the envelope has none, as for GS02 and GS03. */
  readonly qualifier: string;
  readonly id: string;
}

/** What the parse stage takes from an interchange header, whatever the syntax. */
export interface EnvelopeFacts {
  readonly test: boolean;
  /** Identifiers in lookup order, for a document in functional group `group` (REQ-PRT-001). */
  parties(group: number | undefined): Record<PartyRole, EnvelopeParty[]>;
  /** GS08 of functional group `group`. */
  groupVersion(group: number | undefined): string | undefined;
  /** UNB 0020 or ISA13. */
  readonly controlNumber: string | undefined;
  /** UNG 0048 or GS06 of functional group `group`. */
  groupNumber(group: number | undefined): string | undefined;
}

export type PartyRole = 'sender' | 'receiver';

export function envelopeFacts(
  editype: 'edifact' | 'x12' | 'tradacoms',
  interchange: InterchangeInfo,
): EnvelopeFacts {
  if (editype === 'tradacoms') return tradacomsFacts(interchange);
  return editype === 'x12' ? x12Facts(interchange) : edifactFacts(interchange);
}

const party = (element: string, id: string | undefined, qualifier = ''): EnvelopeParty[] =>
  id === undefined || id === '' ? [] : [{ element, qualifier, id }];

function edifactFacts(interchange: InterchangeInfo): EnvelopeFacts {
  const { sender, recipient, testIndicator, reference, groups } = (
    interchange as EdifactInterchangeInfo
  ).edifact;
  const parties = {
    sender: party('UNB S002', sender.id, sender.qualifier),
    receiver: party('UNB S003', recipient.id, recipient.qualifier),
  };
  return {
    test: testIndicator,
    parties: () => parties,
    groupVersion: () => undefined,
    controlNumber: reference,
    groupNumber: (group) => (group === undefined ? undefined : groups[group]?.reference),
  };
}

function x12Facts(interchange: InterchangeInfo): EnvelopeFacts {
  const info: X12EnvelopeInfo = x12EnvelopeInfo(interchange);
  return {
    test: info.usageIndicator === 'T',
    parties(group) {
      const gs = group === undefined ? undefined : info.groups[group];
      return {
        sender: [
          ...party('ISA06', info.senderId, info.senderQualifier),
          ...party('GS02', gs?.applicationSenderCode),
        ],
        receiver: [
          ...party('ISA08', info.receiverId, info.receiverQualifier),
          ...party('GS03', gs?.applicationReceiverCode),
        ],
      };
    },
    groupVersion(group) {
      const value = group === undefined ? undefined : interchange.groups[group]?.header.fields.GS08;
      return typeof value === 'string' ? value : undefined;
    },
    controlNumber: info.controlNumber,
    groupNumber: (group) => (group === undefined ? undefined : info.groups[group]?.controlNumber),
  };
}

/**
 * TRADACOMS (section 9, Q-741 point 6, WP-703): partners from the codes of STX elements 2 and 3,
 * with no qualifier, and STX element 5, the sender's transmission reference, as the control number.
 * Batches carry no number and the syntax has no test indicator.
 */
function tradacomsFacts({ header: { fields } }: InterchangeInfo): EnvelopeFacts {
  const value = (element: string, component?: string): string | undefined => {
    const found = fields[element];
    if (typeof found === 'string')
      return component === undefined || component === '01' ? found : undefined;
    if (component === undefined || found === undefined || Array.isArray(found)) return undefined;
    const part = (found as Record<string, unknown>)[component];
    return typeof part === 'string' ? part : undefined;
  };
  // SPEC-Q-887: point 2. The codes carry no qualifier, so a partner's identifier has an empty one.
  const parties = {
    sender: party('STX02', value('STX02', '01')),
    receiver: party('STX03', value('STX03', '01')),
  };
  return {
    test: false,
    parties: () => parties,
    groupVersion: () => undefined,
    controlNumber: value('STX05'),
    groupNumber: () => undefined,
  };
}

export interface ResolvedPartners {
  fromPartnerId?: string;
  toPartnerId?: string;
}

/** The standards whose envelopes name partners (REQ-PRT-001). */
export type PartnerStandard = 'edifact' | 'x12' | 'idoc' | 'tradacoms';

/** Finds partners by envelope identifier in the config snapshot (REQ-PRT-001). */
export class PartnerLookup {
  readonly #byIdentifier = new Map<string, string>();
  readonly #standard: PartnerStandard;
  readonly #policy: UnknownPartnerPolicy;

  constructor(
    partners: readonly CompiledPartner[],
    standard: PartnerStandard,
    policy: UnknownPartnerPolicy,
  ) {
    this.#standard = standard;
    this.#policy = policy;
    for (const { id, identifiers } of partners) {
      for (const i of identifiers) {
        if (i.standard === standard) this.#byIdentifier.set(key(i.qualifier, i.value), id);
      }
    }
  }

  /**
   * An unknown identifier under policy `error` throws, so it fails the file (Q-266). A retry of the
   * file then resolves the partner; a retried document would skip this step.
   */
  resolve(parties: Record<PartyRole, EnvelopeParty[]>, offset: number): ResolvedPartners {
    const from = this.#require('sender', parties.sender, offset);
    const to = this.#require('receiver', parties.receiver, offset);
    return {
      ...(from === undefined ? {} : { fromPartnerId: from }),
      ...(to === undefined ? {} : { toPartnerId: to }),
    };
  }

  /** The partner that has the first known identifier, whatever the policy for unknown ones. */
  find(parties: readonly EnvelopeParty[]): string | undefined {
    for (const { qualifier, id } of parties) {
      const found = this.#byIdentifier.get(key(qualifier, id));
      if (found !== undefined) return found;
    }
    return undefined;
  }

  #require(role: PartyRole, parties: EnvelopeParty[], offset: number): string | undefined {
    const found = this.find(parties);
    if (found !== undefined) return found;
    if (this.#policy === 'accept') return undefined;
    // Where the identifier is, not its value: details never hold content of the file.
    throw new SpurError('PARTNER_UNKNOWN', `No partner has the ${role} identifier`, {
      details: {
        role,
        standard: this.#standard,
        elements: parties.map((p) => p.element),
        documentOffset: offset,
      },
    });
  }
}

const key = (qualifier: string, value: string): string => JSON.stringify([qualifier, value]);
