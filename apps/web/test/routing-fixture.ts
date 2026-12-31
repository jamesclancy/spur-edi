import type { RouteRow, RoutingChoices } from '../src/lib/routing-forms';

// Shared data for the Routes and Translations component tests (WP-515).

// happy-dom's <select> has no `size`; react-hook-form reads it to tell an untouched select from an
// edited one, and without it never applies a stored value. Browsers report 0 when unset.
if (!('size' in HTMLSelectElement.prototype)) {
  Object.defineProperty(HTMLSelectElement.prototype, 'size', {
    get(this: HTMLSelectElement) {
      return Number(this.getAttribute('size') ?? 0);
    },
  });
}

export const choices: RoutingChoices = {
  inChannels: [
    { id: 'c-in', label: 'SFTP-IN', scheduleCron: '*/5 * * * *', timezone: 'Europe/Berlin' },
  ],
  outChannels: [{ id: 'c-out', label: 'AS2-OUT' }],
  partners: [
    { id: 'p-globex', label: 'GLOBEX' },
    { id: 'p-initech', label: 'INITECH' },
  ],
  groups: [{ id: 'g-retail', label: 'RETAIL' }],
  envelopeProfiles: [{ id: 'e-1', label: 'GLOBEX EDIFACT' }],
  mappings: [{ id: 'm-1', label: 'ORDERS-850' }],
  mappingVersions: [{ id: 'mv-1', label: 'ORDERS-850 v1' }],
};

export const route: RouteRow = {
  archivedAt: null,
  id: 'r-1',
  code: 'GLOBEX-ORDERS',
  name: 'Globex orders',
  mode: 'TRANSLATE',
  active: true,
  settings: {},
  inbound: [
    {
      id: 'ri-1',
      channel: {
        id: 'c-in',
        code: 'SFTP-IN',
        scheduleCron: '*/5 * * * *',
        timezone: 'Europe/Berlin',
        archivedAt: null,
      },
      editype: null,
      messageType: null,
      fixedFromPartner: null,
      fixedToPartner: null,
      unknownPartnerPolicy: 'ERROR',
      seq: 0,
    },
  ],
  outbound: [
    {
      id: 'ro-1',
      channel: { id: 'c-out', code: 'AS2-OUT', archivedAt: null },
      editype: 'X12',
      messageType: '850',
      toPartner: { id: 'p-globex', archivedAt: null },
      toGroup: null,
      testIndicator: false,
      envelopeProfile: { id: 'e-1' },
      mergePolicy: { kind: 'window', windowSeconds: 300 },
      seq: 0,
    },
  ],
};
