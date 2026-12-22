// The X12 definition template, version 1 (REQ-GRM-012, ADR-012): how a customer describes one of
// their own X12 transaction sets. Spur ships no transaction-set content; see
// packages/grammar/docs/x12-definition-template.md. Pure: no I/O (REQ-CON-002).
import { X12_VERSIONS } from '@spur/domain';
import { z } from 'zod';
import { USAGES } from '../../types.ts';

/** Longest `description` a template may carry, as in grammar.v1.json (REQ-GRM-015). */
export const X12_TEMPLATE_DESCRIPTION_MAX = 4000;

/** X12 data types a template element may use. `Nn` is `N0` to `N9`. */
export const X12_ELEMENT_TYPES = [
  'AN',
  'ID',
  'R',
  'DT',
  'TM',
  'B',
  'N0',
  'N1',
  'N2',
  'N3',
  'N4',
  'N5',
  'N6',
  'N7',
  'N8',
  'N9',
] as const;
export type X12ElementType = (typeof X12_ELEMENT_TYPES)[number];

// Same rule as the grammar loader's seeAlso check: an absolute URI.
const URI = /^[A-Za-z][A-Za-z0-9+.-]*:\S+$/;
const NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const ELEMENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const CODE_LIST_CODE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

const documentation = {
  title: z.string().min(1).optional(),
  description: z
    .string()
    .max(X12_TEMPLATE_DESCRIPTION_MAX, 'must be at most 4,000 characters (REQ-GRM-015)')
    .optional(),
  usage: z.enum(USAGES).optional(),
  example: z.string().optional(),
  notes: z.string().optional(),
  seeAlso: z.array(z.string().regex(URI, 'must be an absolute URI')).optional(),
  deprecated: z.strictObject({ reason: z.string().min(1) }).optional(),
};

const elementType = z.enum(X12_ELEMENT_TYPES, {
  error: 'must be one of AN, ID, Nn (n from 0 to 9), R, DT, TM or B',
});
const elementId = z.string().regex(ELEMENT_ID, 'must be letters, digits, "_" or "-"');
const lengthMin = z.int().min(0).optional();
const lengthMax = z.int().min(1).optional();
const codes = z.string().min(1).optional();
const format = z.string().min(1).optional();

const subElement = z.strictObject({
  id: elementId,
  ...documentation,
  type: elementType,
  req: z.boolean().optional(),
  min: lengthMin,
  max: lengthMax,
  format,
  codes,
});

/** A simple element (with `type`) or a composite (with `composite`); the importer checks which. */
const element = z.strictObject({
  id: elementId,
  ...documentation,
  type: elementType.optional(),
  req: z.boolean().optional(),
  min: lengthMin,
  max: lengthMax,
  format,
  codes,
  repeat: z.int().min(1).optional(),
  composite: z.array(subElement).min(1).optional(),
});

const segment = z.strictObject({
  ...documentation,
  elements: z.array(element).min(1),
});

/** A structure entry: `{ segment, min?, max? }` or `{ loop, min?, max?, children }`. */
export interface X12TemplateNode {
  segment?: string | undefined;
  loop?: string | undefined;
  min?: number | undefined;
  max?: number | undefined;
  children?: X12TemplateNode[] | undefined;
  title?: string | undefined;
  description?: string | undefined;
  usage?: (typeof USAGES)[number] | undefined;
  example?: string | undefined;
  notes?: string | undefined;
  seeAlso?: string[] | undefined;
  deprecated?: { reason: string } | undefined;
}

// One object shape for both kinds, so every problem in a node is reported at once; the importer
// checks that a node is exactly one kind.
const structureNode: z.ZodType<X12TemplateNode> = z.lazy(() =>
  z.strictObject({
    segment: z.string().optional(),
    loop: z
      .string()
      .regex(NAME, 'must start with a letter, then letters, digits or "_"')
      .optional(),
    min: z.int().min(0).optional(),
    max: z.int().min(1).optional(),
    children: z.array(structureNode).min(1).optional(),
    ...documentation,
  }),
);

const codeList = z.strictObject({
  name: z.string().min(1),
  entries: z
    .record(z.string().min(1), z.strictObject({ meaning: z.string().min(1) }))
    .refine((entries) => Object.keys(entries).length > 0, 'must hold at least one code'),
});

/** Zod schema for template version 1. Cross-references are checked by `importX12Definition`. */
export const x12TemplateSchema = z.strictObject({
  templateVersion: z.literal(1),
  /** The ST01 value of this transaction set. */
  transactionSet: z.string().regex(/^[A-Z0-9]{3}$/, 'must be 3 upper-case letters or digits'),
  messageType: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/, 'must be letters, digits, "_", "." or "-"'),
  version: z.int().min(1),
  x12Version: z.enum(X12_VERSIONS),
  ...documentation,
  structure: z.array(structureNode).min(1),
  segments: z.record(z.string(), segment),
  codeLists: z
    .record(z.string().regex(CODE_LIST_CODE, 'must be letters, digits, "_", "." or "-"'), codeList)
    .optional(),
});

export type X12Template = z.infer<typeof x12TemplateSchema>;
export type X12TemplateSegment = z.infer<typeof segment>;
export type X12TemplateElement = z.infer<typeof element>;
export type X12TemplateSubElement = z.infer<typeof subElement>;
