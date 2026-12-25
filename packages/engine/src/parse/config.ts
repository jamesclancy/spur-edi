import { type Editype, SpurError } from '@spur/domain';
import {
  type EffectiveGrammar,
  type GrammarDocument,
  type GrammarSource,
  grammarSource,
  loadGrammar,
} from '@spur/grammar';
import type { CompiledConfig, CompiledInboundLeg, CompiledRoute } from '@spur/ports';

export interface InboundLeg {
  readonly route: CompiledRoute;
  readonly leg: CompiledInboundLeg;
}

/** The inbound leg that serves a channel: the lowest `seq`, then the snapshot's route order. */
export function inboundLegOf(
  config: CompiledConfig,
  channelId: string | undefined,
): InboundLeg | undefined {
  return config.routes
    .flatMap((route) => route.inbound.map((leg) => ({ route, leg })))
    .filter(({ leg }) => leg.channelId === channelId)
    .sort((a, b) => a.leg.seq - b.leg.seq)[0];
}

/** `inboundLegOf`, or CONFIG_INVALID when no leg serves the channel. */
export function findInboundLeg(config: CompiledConfig, channelId: string | undefined): InboundLeg {
  const first = inboundLegOf(config, channelId);
  if (first === undefined) {
    throw new SpurError('CONFIG_INVALID', 'No active route has an inbound leg for the channel', {
      details: { channelId: channelId ?? null },
    });
  }
  return first;
}

/** What an EDI envelope says about a document's type. */
export interface EnvelopeType {
  /** UNH S009 0065, or ST01. */
  readonly type: string | undefined;
  /** UNH S009 0052 and 0054 together (`D96A`), or GS08 (`005010`). */
  readonly version: string | undefined;
}

/**
 * Grammars of one snapshot. Each is resolved at most once per job.
 *
 * Tenant first (REQ-GRM-002): a tenant grammar shadows a shared one of the same name, at every
 * version. A name without a version gives the tenant's newest, else the newest shared one; a name
 * with a version gives the tenant's grammar of that version, else the shared one. Base layers that
 * a grammar extends are looked up by the same rule.
 */
export class GrammarLookup {
  readonly #docs: readonly GrammarDocument[];
  readonly #source: GrammarSource;
  readonly #loaded = new Map<string, EffectiveGrammar | undefined>();

  constructor(config: CompiledConfig) {
    const body = (g: CompiledConfig['grammars'][number]) => g.body as unknown as GrammarDocument;
    const tenant = config.grammars.filter((g) => g.tenantId !== undefined).map(body);
    const shared = config.grammars.filter((g) => g.tenantId === undefined).map(body);
    this.#docs = [...tenant, ...shared];
    const own = grammarSource(tenant);
    const packs = grammarSource(shared);
    this.#source = (editype, messageType, version) =>
      own(editype, messageType, version) ?? packs(editype, messageType, version);
  }

  /** The tenant's newest grammar of the message type, else the newest shared one. */
  find(editype: Editype, messageType: string): EffectiveGrammar | undefined {
    const key = `${editype}/${messageType}`;
    if (!this.#loaded.has(key)) {
      const top = this.#source(editype, messageType);
      this.#loaded.set(key, top && this.at(editype, messageType, top.version));
    }
    return this.#loaded.get(key);
  }

  /**
   * The grammar of this name at this version, loaded as `find` loads the version it picks, so a
   * grammar `find` gave is found again by its own name and version: the tenant's, when both the
   * tenant and a shared pack hold that name and version. Undefined when the snapshot no longer holds
   * that version.
   */
  at(editype: Editype, messageType: string, version: number): EffectiveGrammar | undefined {
    const key = `${editype}/${messageType}@${version}`;
    if (!this.#loaded.has(key)) {
      const source = this.#source;
      this.#loaded.set(
        key,
        source(editype, messageType, version) &&
          loadGrammar({ editype, messageType, version }, source).compiled,
      );
    }
    return this.#loaded.get(key);
  }

  get(editype: Editype, messageType: string | undefined): EffectiveGrammar {
    if (messageType === undefined) {
      throw new SpurError('CONFIG_INVALID', 'The inbound leg names no message type', {
        details: { editype },
      });
    }
    return this.find(editype, messageType) ?? noGrammar(editype, messageType);
  }

  /**
   * The grammar for a type named by an envelope. EDIFACT: `ORDERS_D96A`, the name the directory
   * importer gives, then `ORDERS`. X12: the grammar whose `syntax.transactionSetId` is ST01, then
   * one named after it; with several, the one whose `syntax.x12Version` GS08 starts with.
   */
  forEnvelope(editype: 'edifact' | 'x12', { type, version }: EnvelopeType): EffectiveGrammar {
    if (type === undefined) return noGrammar(editype, '');
    if (editype === 'edifact') {
      return (
        this.find(editype, `${type}_${version ?? ''}`) ??
        this.find(editype, type) ??
        noGrammar(editype, type)
      );
    }
    const names = new Set(this.#docs.filter((d) => d.editype === 'x12').map((d) => d.messageType));
    const found = [...names]
      .map((name) => this.find('x12', name) as EffectiveGrammar)
      .filter((g) => g.grammar.syntax?.transactionSetId === type);
    const sameVersion = found.filter((g) => {
      const own = g.grammar.syntax?.x12Version;
      // `00501` is the version of GS08 `005010`.
      return own !== undefined && version?.startsWith(own);
    });
    const [only, ...others] = found.length > 1 ? sameVersion : found;
    if (only !== undefined && others.length === 0) return only;
    if (found.length > 1) {
      throw new SpurError(
        'CONFIG_INVALID',
        'Several grammars fit the transaction set; name the message type on the inbound leg',
        { details: { editype, type: type.slice(0, MAX_NAME) } },
      );
    }
    return this.find('x12', type) ?? noGrammar(editype, type);
  }
}

/** Longest part of a type name read from a file that goes into error details. */
const MAX_NAME = 35;

function noGrammar(editype: Editype, messageType: string): never {
  throw new SpurError('CONFIG_INVALID', 'No published grammar for the message type', {
    details: { editype, messageType: messageType.slice(0, MAX_NAME) },
  });
}
