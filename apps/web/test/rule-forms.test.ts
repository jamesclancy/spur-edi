import { describe, expect, it } from 'vitest';
import type { RoutingChoices } from '../src/lib/routing-forms';
import { resolveInput, ruleInput, ruleParties } from '../src/lib/rule-forms';

const choices: RoutingChoices = {
  inChannels: [],
  outChannels: [],
  partners: [{ id: 'p1', label: 'GLOBEX' }],
  groups: [{ id: 'g1', label: 'RETAIL' }],
  envelopeProfiles: [],
  mappings: [{ id: 'm1', label: 'ORDERS-850' }],
  mappingVersions: [],
};

describe('translation rule forms (WP-515)', () => {
  it('REQ-API-004 empty values become nulls and defaults', () => {
    expect(ruleInput({ fromEditype: 'X12', fromMessageType: '850' }, choices)).toMatchObject({
      alt: '',
      fromPartnerId: null,
      mappingId: '',
      pinnedVersionId: null,
      priority: 0,
      active: true,
    });
    expect(
      resolveInput(
        { fromEditype: 'X12', fromMessageType: '850', alt: 'B', toPartnerId: 'GLOBEX' },
        choices,
      ),
    ).toEqual({
      fromEditype: 'X12',
      fromMessageType: '850',
      alt: 'B',
      fromPartnerId: null,
      toPartnerId: 'p1',
    });
  });

  it('REQ-PRT-011 rule parties name a partner before a group, or any partner', () => {
    const none = { fromPartner: null, fromGroup: null, toPartner: null, toGroup: null };
    expect(ruleParties(none, choices)).toBe('any partner');
    expect(
      ruleParties({ ...none, fromGroup: { id: 'g1' }, toPartner: { id: 'p1' } }, choices),
    ).toBe('from RETAIL to GLOBEX');
  });
});
