import type { CompiledPartnerGroup, CompiledTranslationRule } from '@spur/ports';
import type { TranslationInput } from '../../src/index.ts';

/** An EDIFACT ORDERS rule; its mapping version is `mv-<id>`. */
export const rule = (
  id: string,
  over: Partial<CompiledTranslationRule> = {},
): CompiledTranslationRule => ({
  id,
  fromEditype: 'edifact',
  fromMessageType: 'ORDERS',
  alt: '',
  mappingId: `m-${id}`,
  mappingVersionId: `mv-${id}`,
  priority: 0,
  ...over,
});

export const group = (id: string, ...partnerIds: string[]): CompiledPartnerGroup => ({
  id,
  code: id,
  name: id,
  partnerIds,
});

/** ORDERS from partner S to partner R. */
export const orders: TranslationInput = {
  fromEditype: 'edifact',
  fromMessageType: 'ORDERS',
  fromPartnerId: 'S',
  toPartnerId: 'R',
};

export const groups = [group('GS', 'S', 'S2'), group('GR', 'R', 'R2'), group('OTHER', 'X')];
