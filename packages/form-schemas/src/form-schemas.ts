import type { JsonSchema } from '@spur/ui';
import { z } from 'zod';

// REQ-WEB-009: channel and envelope forms come from the Zod settings schemas, converted to JSON
// Schema at build time (apps/web/scripts/emit-form-schemas.ts). Adding a channel type to the
// registry adds its form; there is no per-type form code. The guide's generated reference
// (tools/docs-site, WP-903) uses the same conversion.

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

/** Help text of the partner's acknowledgement deadline (CR-032). */
export const ACK_SLA_HELP =
  "Minutes to wait for the partner's acknowledgement. Empty uses the tenant default, then 24 hours. Only used when the partner acknowledges our files.";

/** Section 13 `PartnerInput` as a form: identifiers, ack SLA and attributes (section 12). */
export function partnerFormZod(attributes: z.ZodType) {
  return z.object({
    code: z.string().min(1).max(64),
    name: z.string().min(1).max(200),
    isSelf: z.boolean().default(false),
    active: z.boolean().default(true),
    // CR-032: an emptied field is sent as null, which clears the deadline.
    ackSlaMinutes: z.number().int().positive().optional().meta({ description: ACK_SLA_HELP }),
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

type PipeDef = { type: string; in?: z.ZodType; out?: z.ZodType };

/**
 * The schema a form edits. A pipe from `unknown` or `any` is a check on the raw value run before
 * the real schema (the domain's REQ-DB-006 secret-key check); its input says nothing about the
 * fields, so the form uses the schema it pipes into.
 */
function formInput(schema: z.ZodType): z.ZodType {
  const def = schema._zod.def as PipeDef;
  const from = (def.in?._zod.def as PipeDef | undefined)?.type;
  if (def.type === 'pipe' && def.out && (from === 'unknown' || from === 'any')) {
    return formInput(def.out);
  }
  return schema;
}

/** A Zod schema as the JSON Schema of its input, without the `$schema` marker. */
export function toFormJsonSchema(schema: z.ZodType): JsonSchema {
  const { $schema: _, ...json } = z.toJSONSchema(formInput(schema), {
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
