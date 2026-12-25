// Pure helpers behind SchemaForm (REQ-WEB-009): classify a JSON Schema node, turn stored values
// into form values and back, and find the form field a server `UserError.field` path names.

/** The subset of JSON Schema (draft 2020-12) that Zod 4's `toJSONSchema` emits for settings. */
export interface JsonSchema {
  type?: string | string[];
  title?: string;
  description?: string;
  default?: unknown;
  const?: unknown;
  enum?: readonly unknown[];
  properties?: Record<string, JsonSchema>;
  required?: readonly string[];
  additionalProperties?: boolean | JsonSchema;
  propertyNames?: JsonSchema;
  items?: JsonSchema;
  oneOf?: readonly JsonSchema[];
  anyOf?: readonly JsonSchema[];
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  format?: string;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  minItems?: number;
  maxItems?: number;
  /** Write-only: a secret input that never shows a stored value (REQ-CH-004). */
  writeOnly?: boolean;
}

export type FieldKind =
  | 'const'
  | 'enum'
  | 'string'
  | 'number'
  | 'boolean'
  | 'object'
  | 'record'
  | 'array'
  | 'variant'
  | 'json';

const PRIMITIVE = new Set<FieldKind>(['enum', 'string', 'number', 'boolean']);

const typeOf = (s: JsonSchema): string | undefined =>
  Array.isArray(s.type) ? s.type.find((t) => t !== 'null') : (s.type as string | undefined);

/** Options of a union, without a `null` branch. */
const unionOf = (s: JsonSchema): readonly JsonSchema[] | undefined => {
  const options = s.oneOf ?? s.anyOf;
  return options?.filter((o) => o.type !== 'null');
};

/** The property every union option fixes with `const`, if there is one. */
export function discriminatorOf(options: readonly JsonSchema[]): string | undefined {
  const [first] = options;
  if (!first?.properties) return undefined;
  return Object.keys(first.properties).find((key) =>
    options.every((o) => o.properties?.[key] !== undefined && 'const' in o.properties[key]),
  );
}

/** Unwraps a nullable union (`anyOf: [X, {type: null}]`) to X. */
export function unwrap(s: JsonSchema): JsonSchema {
  const options = unionOf(s);
  if (options?.length === 1 && options[0]) {
    const { oneOf: _o, anyOf: _a, ...rest } = s;
    return { ...rest, ...options[0] };
  }
  return s;
}

export function kindOf(raw: JsonSchema): FieldKind {
  const s = unwrap(raw);
  if ('const' in s) return 'const';
  if (Array.isArray(s.enum) && s.enum.every((v) => typeof v === 'string' || typeof v === 'number'))
    return 'enum';
  const options = unionOf(s);
  if (options) return discriminatorOf(options) ? 'variant' : 'json';
  switch (typeOf(s)) {
    case 'string':
      return 'string';
    case 'number':
    case 'integer':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'object':
      if (s.properties) return 'object';
      if (typeof s.additionalProperties === 'object' && isPrimitive(s.additionalProperties))
        return 'record';
      return 'json';
    case 'array':
      return s.items && (isPrimitive(s.items) || kindOf(s.items) === 'object') ? 'array' : 'json';
    default:
      return 'json';
  }
}

export const isPrimitive = (s: JsonSchema): boolean => PRIMITIVE.has(kindOf(s));

/** The union option a value (or the schema default) selects; undefined when none applies. */
export function variantFor(s: JsonSchema, value: unknown): JsonSchema | undefined {
  const options = unionOf(unwrap(s)) ?? [];
  const key = discriminatorOf(options);
  if (!key) return undefined;
  const tag = (value as Record<string, unknown> | undefined)?.[key];
  return options.find((o) => o.properties?.[key]?.const === tag);
}

export const variantOptions = (s: JsonSchema): readonly JsonSchema[] => unionOf(unwrap(s)) ?? [];

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** A camelCase key as a label: `connectTimeoutMs` becomes `Connect timeout ms`. */
export function humanize(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Stored value to form value. Numbers and enums become strings, optional booleans a tri-state
 * string, primitive arrays `{ value }` rows, records `{ key, value }` rows and anything else
 * JSON text. Write-only fields always start empty: a stored secret is never shown.
 */
export function toFormValue(raw: JsonSchema, stored: unknown, required = true): unknown {
  const s = unwrap(raw);
  if (s.writeOnly) return '';
  const value = stored === undefined ? s.default : stored;
  switch (kindOf(s)) {
    case 'const':
      return s.const;
    case 'enum':
    case 'string':
    case 'number':
      return value === undefined || value === null ? '' : String(value);
    case 'boolean':
      if (required || s.default !== undefined) return value === true;
      return value === undefined || value === null ? '' : String(value);
    case 'object': {
      if (value === undefined && !required) return undefined;
      const obj = isRecord(value) ? value : {};
      const req = new Set(s.required ?? []);
      return Object.fromEntries(
        Object.entries(s.properties ?? {}).map(([key, child]) => [
          key,
          toFormValue(child, obj[key], req.has(key)),
        ]),
      );
    }
    case 'record':
      return Object.entries(isRecord(value) ? value : {}).map(([key, v]) => ({
        key,
        value: v === undefined || v === null ? '' : String(v),
      }));
    case 'array': {
      const items = s.items ?? {};
      const list = Array.isArray(value) ? value : [];
      return isPrimitive(items)
        ? list.map((v) => ({ value: toFormValue(items, v) }))
        : list.map((v) => toFormValue(items, v));
    }
    case 'variant': {
      if (value === undefined && !required) return undefined;
      const option = variantFor(s, value) ?? variantOptions(s)[0] ?? {};
      return toFormValue(option, isRecord(value) ? value : {});
    }
    default:
      return value === undefined ? '' : JSON.stringify(value, null, 2);
  }
}

/** Form value back to a stored value; empty inputs become undefined (left out). */
export function fromFormValue(raw: JsonSchema, form: unknown): unknown {
  const s = unwrap(raw);
  if (form === undefined || form === null) return undefined;
  switch (kindOf(s)) {
    case 'const':
      return s.const;
    case 'enum': {
      if (form === '') return undefined;
      return (s.enum ?? []).find((v) => String(v) === form) ?? form;
    }
    case 'string':
      return form === '' ? undefined : form;
    case 'number':
      return form === '' ? undefined : Number(form);
    case 'boolean':
      if (typeof form === 'boolean') return form;
      return form === '' ? undefined : form === 'true';
    case 'object': {
      if (!isRecord(form)) return undefined;
      const out: Record<string, unknown> = {};
      const req = new Set(s.required ?? []);
      for (const [key, child] of Object.entries(s.properties ?? {})) {
        // A fixed `const` property renders no field, so the form (which unregisters fields it
        // does not render) drops it; an object always carries it, such as an envelope's editype.
        const fixed = kindOf(child) === 'const';
        const v = fixed ? unwrap(child).const : fromFormValue(child, form[key]);
        // SPEC-Q-345: an optional record without rows is left out, not sent as `{}`. In an
        // envelope profile layer `{}` would replace the inherited `functionalIds` (Q-335 point 4).
        if (!req.has(key) && kindOf(unwrap(child)) === 'record' && isEmptyRecord(v)) continue;
        // SPEC-Q-440: an optional list without rows (after blank rows are dropped) is left out too,
        // not sent as `[]`, which would replace an inherited `overridableFields` (Q-335 point 4).
        // The form cannot keep a stored `[]` either; set one through the API (SPEC-Q-500).
        // SPEC-Q-506: a list with a schema default keeps sending `[]`, so emptying a partner's
        // `identifiers` still clears them; only an optional list without a default is left out.
        const emptyList = Array.isArray(v) && v.length === 0;
        const noDefault = unwrap(child).default === undefined;
        if (!req.has(key) && kindOf(unwrap(child)) === 'array' && emptyList && noDefault) continue;
        if (v !== undefined) out[key] = v;
      }
      return out;
    }
    case 'record': {
      if (!Array.isArray(form)) return undefined;
      const value = typeof s.additionalProperties === 'object' ? s.additionalProperties : {};
      const out: Record<string, unknown> = {};
      for (const row of form as { key: string; value: unknown }[]) {
        const v = fromFormValue(value, row.value);
        if (row.key !== '' && v !== undefined) out[row.key] = v;
      }
      return out;
    }
    case 'array': {
      if (!Array.isArray(form)) return undefined;
      const items = s.items ?? {};
      const rows = isPrimitive(items)
        ? (form as { value: unknown }[]).map((r) => fromFormValue(items, r.value))
        : form.map((r) => fromFormValue(items, r));
      return rows.filter((v) => v !== undefined);
    }
    case 'variant': {
      const option = variantFor(s, form);
      return option ? fromFormValue(option, form) : undefined;
    }
    default:
      return typeof form === 'string' && form.trim() !== '' ? JSON.parse(form) : undefined;
  }
}

/**
 * The form field name a server error path points at (REQ-API-004), or null when the path names
 * nothing the form renders. Inside records, JSON fields and unknown variants the error attaches
 * to the nearest rendered field.
 */
export function fieldNameFor(
  root: JsonSchema,
  path: readonly string[],
  formValues?: unknown,
): string | null {
  const names: string[] = [];
  let s = unwrap(root);
  let value: unknown = formValues;
  for (const segment of path) {
    const kind = kindOf(s);
    if (kind === 'object') {
      const child = s.properties?.[segment];
      if (!child) return null;
      names.push(segment);
      s = unwrap(child);
      value = isRecord(value) ? value[segment] : undefined;
    } else if (kind === 'variant') {
      const option = variantFor(s, value) ?? variantOptions(s).find((o) => o.properties?.[segment]);
      const child = option?.properties?.[segment];
      if (!child) return null;
      names.push(segment);
      s = unwrap(child);
      value = isRecord(value) ? value[segment] : undefined;
    } else if (kind === 'array' && /^\d+$/.test(segment)) {
      names.push(segment);
      const items = s.items ?? {};
      value = Array.isArray(value) ? value[Number(segment)] : undefined;
      if (isPrimitive(items)) {
        names.push('value');
        return names.join('.');
      }
      s = unwrap(items);
    } else if (kind === 'record' || kind === 'json') {
      return names.join('.') || null;
    } else {
      return null;
    }
  }
  return names.join('.') || null;
}

/** A channel type's secret fields (WP-401 `SecretField`) as a schema of write-only strings. */
export function secretFieldsSchema(
  fields: readonly { name: string; required: boolean; description?: string }[],
): JsonSchema {
  return {
    type: 'object',
    properties: Object.fromEntries(
      fields.map((f) => [
        f.name,
        { type: 'string', minLength: 1, writeOnly: true, description: f.description },
      ]),
    ),
    required: fields.filter((f) => f.required).map((f) => f.name),
  };
}

function isEmptyRecord(value: unknown): boolean {
  return isRecord(value) && Object.keys(value).length === 0;
}
