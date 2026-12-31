// The real inputs of the generated reference (WP-903): the console's form schemas, built by the
// same conversion and the same schema-only channel registry (REQ-WEB-009), and the error catalogue.
import {
  ERROR_CATALOGUE,
  envelopeProfileSettingsSchema,
  partnerAttributesSchema,
} from '@spur/domain';
import { buildFormSchemas } from '@spur/form-schemas';
import { createFormRegistry } from '@spur/form-schemas/registry';
import type { ChannelMode, ReferenceInput } from './generate.ts';

export function loadReferenceInput(): ReferenceInput {
  const registry = createFormRegistry();
  const forms = buildFormSchemas(registry, {
    envelopeProfileSettings: envelopeProfileSettingsSchema,
    partnerAttributes: partnerAttributesSchema,
  });
  const channels = forms.channels.map((form) => {
    const mode: ChannelMode =
      form.direction === 'IN'
        ? registry.get(form.type, 'in').poll === undefined
          ? 'pushed'
          : 'polled'
        : registry.get(form.type, 'out').supportsRename
          ? 'renames'
          : 'direct';
    return {
      type: form.type,
      direction: form.direction === 'IN' ? ('in' as const) : ('out' as const),
      mode,
      settings: form.settings,
      secretFields: form.secretFields,
    };
  });
  return {
    channels,
    envelope: forms.envelope,
    partnerAttributes: forms.partner.properties?.attributes ?? {},
    errors: ERROR_CATALOGUE,
  };
}
