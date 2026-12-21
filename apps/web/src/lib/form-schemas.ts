import type { JsonSchema } from '@spur/ui';
import { z } from 'zod';

// REQ-WEB-009: channel and envelope forms come from the Zod settings schemas, converted to JSON
// Schema at build time (scripts/emit-form-schemas.ts). Adding a channel type to the registry
// adds its form; there is no per-type form code.

/** What the converter needs from a channel registry (packages/channels `ChannelRegistry`). */
export interface FormSchemaRegistry {
  types(): { type: string; directions: ('in' | 'out')[] }[];
  get(type: string, direction: 'in' | 'out'): { settings: z.ZodType };
  secretFields(type: string): { name: string; required: boolean; description?: string }[];
}

export interface ChannelFormSchema {
  type: string;
  direction: 'IN' | 'OUT';
  settings: JsonSchema;
  secretFields: { name: string; required: boolean; description?: string }[];
}

export interface FormSchemas {
  channels: ChannelFormSchema[];
  /** Envelope profile settings per GraphQL `Editype` with envelopes (REQ-ENV-005). */
  envelope: Record<string, JsonSchema>;
  /** `PartnerInput` without `id`, with `attributes` from the domain schema. */
  partner: JsonSchema;
}

/** The domain schemas the console's generated forms use besides channel settings. */
export interface DomainFormSchemas {
  envelopeProfileSettings: z.ZodType;
  partnerAttributes: z.ZodType;
}

/** Section 13 `PartnerInput` as a form: identifiers, ack SLA and attributes (section 12). */
export function partnerFormZod(attributes: z.ZodType) {
  return z.object({
    code: z.string().min(1).max(64),
    name: z.string().min(1).max(200),
    isSelf: z.boolean().default(false),
    active: z.boolean().default(true),
    ackSlaMinutes: z.number().int().positive().optional(),
    identifiers: z
      .array(
        z.object({
          standard: z.string().min(1),
          qualifier: z.string(),
          value: z.string().min(1),
        }),
      )
      .default([]),
    attributes: attributes.optional(),
  });
}

/** A Zod schema as the JSON Schema of its input, without the `$schema` marker. */
export function toFormJsonSchema(schema: z.ZodType): JsonSchema {
  const { $schema: _, ...json } = z.toJSONSchema(schema, {
    io: 'input',
    unrepresentable: 'any',
  }) as Record<string, unknown>;
  return json as JsonSchema;
}

/**
 * Every registered channel type and direction, and each envelope profile variant, as form
 * schemas. `envelope` is the profile settings union; each option is keyed by its upper-cased
 * `editype` tag, which matches the GraphQL enum.
 */
export function buildFormSchemas(
  registry: FormSchemaRegistry,
  domain: DomainFormSchemas,
): FormSchemas {
  const channels = registry.types().flatMap(({ type, directions }) =>
    directions.map((d) => ({
      type,
      direction: d === 'in' ? ('IN' as const) : ('OUT' as const),
      settings: toFormJsonSchema(registry.get(type, d).settings),
      secretFields: registry.secretFields(type),
    })),
  );
  const union = toFormJsonSchema(domain.envelopeProfileSettings);
  const options = union.oneOf ?? union.anyOf ?? [union];
  const envelopeByEditype: Record<string, JsonSchema> = {};
  for (const option of options) {
    const tag = option.properties?.editype?.const;
    if (typeof tag === 'string') envelopeByEditype[tag.toUpperCase()] = option;
  }
  return {
    channels,
    envelope: envelopeByEditype,
    partner: toFormJsonSchema(partnerFormZod(domain.partnerAttributes)),
  };
}
