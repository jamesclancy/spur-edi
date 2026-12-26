'use client';
import { type ReactNode, useId, useState } from 'react';
import {
  FormProvider,
  get,
  type RegisterOptions,
  useFieldArray,
  useForm,
  useFormContext,
  useWatch,
} from 'react-hook-form';
import { cn } from './cn.ts';
import {
  discriminatorOf,
  fieldNameFor,
  fromFormValue,
  humanize,
  isPrimitive,
  type JsonSchema,
  kindOf,
  toFormValue,
  unwrap,
  variantFor,
  variantOptions,
} from './json-schema.ts';
import { Button, focusRing } from './primitives.tsx';

export type { JsonSchema } from './json-schema.ts';

/** A mutation problem as GraphQL `UserError` returns it (REQ-API-004). */
export interface FormUserError {
  field?: readonly string[] | null;
  code: string;
  message: string;
}

export interface SchemaFormProps {
  /** JSON Schema converted from a Zod schema at build time (REQ-WEB-009). */
  schema: JsonSchema;
  /** Accessible name of the form. */
  label: string;
  /** Stored values; write-only fields ignore them. */
  value?: Record<string, unknown>;
  /**
   * Receives the parsed values. Returned `UserError`s whose `field` path names a rendered field
   * show inline on it; the rest show above the form.
   */
  onSubmit?: (
    value: Record<string, unknown>,
  ) => Promise<readonly FormUserError[] | undefined> | readonly FormUserError[] | undefined;
  submitLabel?: string;
  /** Renders every field disabled and no submit button (REQ-WEB-004). */
  readOnly?: boolean;
  /** Extra controls next to the submit button. */
  actions?: ReactNode;
}

const control = cn(
  'rounded-md border border-border bg-surface px-2 py-1 text-sm text-fg aria-[invalid=true]:border-danger',
  focusRing,
);

/** A react-hook-form form generated from a JSON Schema; no per-type form code (REQ-WEB-009). */
export function SchemaForm({
  schema,
  label,
  value,
  onSubmit,
  submitLabel = 'Save',
  readOnly = false,
  actions,
}: SchemaFormProps) {
  const prefix = useId();
  const methods = useForm<Record<string, unknown>>({
    defaultValues: toFormValue(schema, value ?? {}) as Record<string, unknown>,
    shouldUnregister: true,
  });
  const [formErrors, setFormErrors] = useState<string[]>([]);
  const submit = methods.handleSubmit(async (raw) => {
    setFormErrors([]);
    let parsed: Record<string, unknown>;
    try {
      parsed = (fromFormValue(schema, raw) ?? {}) as Record<string, unknown>;
    } catch {
      setFormErrors(['A JSON field is not valid JSON']);
      return;
    }
    const errors = (await onSubmit?.(parsed)) ?? [];
    const unmatched: string[] = [];
    let focused = false;
    for (const error of errors) {
      const name = error.field ? fieldNameFor(schema, error.field, raw) : null;
      if (name) {
        methods.setError(
          name,
          { type: 'server', message: error.message },
          { shouldFocus: !focused },
        );
        focused = true;
      } else unmatched.push(error.message);
    }
    setFormErrors(unmatched);
  });
  return (
    <FormProvider {...methods}>
      <form aria-label={label} noValidate onSubmit={submit} className="flex flex-col gap-4">
        {formErrors.length > 0 && (
          <div role="alert" className="rounded-md border border-danger p-3 text-sm">
            <ul className="list-disc pl-5">
              {formErrors.map((m) => (
                <li key={m}>{m}</li>
              ))}
            </ul>
          </div>
        )}
        <fieldset disabled={readOnly} className="flex min-w-0 flex-col gap-4">
          <legend className="sr-only">{label}</legend>
          <ObjectFields schema={unwrap(schema)} name="" prefix={prefix} />
        </fieldset>
        {!readOnly && (
          <div className="flex gap-2">
            <Button type="submit" disabled={methods.formState.isSubmitting}>
              {submitLabel}
            </Button>
            {actions}
          </div>
        )}
      </form>
    </FormProvider>
  );
}

const join = (name: string, key: string) => (name ? `${name}.${key}` : key);

/**
 * The field's value when it mounts, for the server HTML. react-hook-form fills registered fields
 * only once the browser has hydrated, so without this the server-rendered form is empty until
 * then, and stays empty if hydration never happens. Call it after `register(name)`, which puts
 * the stored value (or an appended row's value) in the form values. Read once: later renders
 * leave the DOM to react-hook-form.
 */
function useInitialValue(name: string): unknown {
  const { getValues } = useFormContext();
  const [initial] = useState(() => getValues(name) as unknown);
  return initial;
}

/** `defaultValue` for a text input, textarea or select; nothing when the form has no value. */
const initialText = (v: unknown) =>
  typeof v === 'string' || typeof v === 'number' ? { defaultValue: String(v) } : {};

interface NodeProps {
  schema: JsonSchema;
  name: string;
  prefix: string;
}

function ObjectFields({ schema, name, prefix, skip }: NodeProps & { skip?: string }) {
  const required = new Set(schema.required ?? []);
  return (
    <>
      {Object.entries(schema.properties ?? {})
        .filter(([key]) => key !== skip)
        .map(([key, child]) => (
          <FieldNode
            key={key}
            schema={unwrap(child)}
            name={join(name, key)}
            label={child.title ?? humanize(key)}
            required={required.has(key)}
            prefix={prefix}
          />
        ))}
    </>
  );
}

interface FieldProps extends NodeProps {
  label: string;
  required: boolean;
}

function FieldNode(props: FieldProps) {
  const kind = kindOf(props.schema);
  switch (kind) {
    case 'const':
      return null; // a fixed value, such as a union tag; it stays in the form values
    case 'object':
    case 'variant':
      return props.required || props.schema.default !== undefined ? (
        <Group {...props} />
      ) : (
        <OptionalGroup {...props} />
      );
    case 'array':
      return <ArrayField {...props} />;
    case 'record':
      return <RecordField {...props} />;
    default:
      return <LeafField {...props} kind={kind} />;
  }
}

function Group({ schema, name, label, prefix }: FieldProps) {
  return (
    <fieldset className="flex flex-col gap-3 rounded-md border border-border p-3">
      <legend className="px-1 text-sm font-medium">{label}</legend>
      {schema.description && <p className="text-xs text-fg-muted">{schema.description}</p>}
      {kindOf(schema) === 'variant' ? (
        <VariantFields schema={schema} name={name} prefix={prefix} />
      ) : (
        <ObjectFields schema={schema} name={name} prefix={prefix} />
      )}
    </fieldset>
  );
}

/** An optional object: a checkbox adds it; unchecked, its fields are unregistered (left out). */
function OptionalGroup(props: FieldProps) {
  const { getValues } = useFormContext();
  const [on, setOn] = useState(() => getValues(props.name) !== undefined);
  const id = `${props.prefix}-${props.name}-set`;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2 text-sm">
        <input
          id={id}
          type="checkbox"
          checked={on}
          onChange={(e) => setOn(e.currentTarget.checked)}
          className={focusRing}
        />
        <label htmlFor={id}>Set {props.label.toLowerCase()}</label>
      </div>
      {on && <Group {...props} />}
    </div>
  );
}

function VariantFields({ schema, name, prefix }: NodeProps) {
  const options = variantOptions(schema);
  const key = discriminatorOf(options) as string;
  const tagName = join(name, key);
  const { register } = useFormContext();
  const tagField = register(tagName);
  const initialTag = useInitialValue(tagName);
  const tag = useWatch({ name: tagName });
  const option = variantFor(schema, { [key]: tag }) ?? options[0] ?? {};
  const id = `${prefix}-${tagName}`;
  return (
    <>
      <div className="flex flex-col gap-1 text-sm">
        <label htmlFor={id}>{humanize(key)}</label>
        <select id={id} className={control} {...initialText(initialTag)} {...tagField}>
          {options.map((o) => {
            const v = String(o.properties?.[key]?.const);
            return (
              <option key={v} value={v}>
                {v}
              </option>
            );
          })}
        </select>
      </div>
      <ObjectFields key={String(tag)} schema={option} name={name} prefix={prefix} skip={key} />
    </>
  );
}

function rulesFor(schema: JsonSchema, label: string, required: boolean): RegisterOptions {
  const kind = kindOf(schema);
  const rules: RegisterOptions = {};
  if (required && kind !== 'boolean') rules.required = `${label} is required`;
  if (kind === 'string') {
    if (schema.minLength !== undefined && schema.minLength > (required ? 1 : 0))
      rules.minLength = {
        value: schema.minLength,
        message: `At least ${schema.minLength} characters`,
      };
    if (schema.maxLength !== undefined)
      rules.maxLength = {
        value: schema.maxLength,
        message: `At most ${schema.maxLength} characters`,
      };
    if (schema.pattern !== undefined) {
      const pattern = new RegExp(schema.pattern);
      rules.pattern = { value: pattern, message: `Does not match the expected format` };
    }
    if (schema.format === 'uri')
      rules.validate = (v: string) => v === '' || URL.canParse(v) || 'Enter a full URL';
  }
  if (kind === 'number') {
    const integer = schema.type === 'integer';
    rules.validate = (raw: string) => {
      if (raw === '') return true;
      const n = Number(raw);
      if (!Number.isFinite(n)) return 'Enter a number';
      if (integer && !Number.isInteger(n)) return 'Enter a whole number';
      if (schema.minimum !== undefined && n < schema.minimum) return `At least ${schema.minimum}`;
      if (schema.maximum !== undefined && n > schema.maximum) return `At most ${schema.maximum}`;
      if (schema.exclusiveMinimum !== undefined && n <= schema.exclusiveMinimum)
        return `More than ${schema.exclusiveMinimum}`;
      if (schema.exclusiveMaximum !== undefined && n >= schema.exclusiveMaximum)
        return `Less than ${schema.exclusiveMaximum}`;
      return true;
    };
  }
  if (kind === 'json') {
    rules.validate = (raw: string) => {
      if (raw.trim() === '') return true;
      try {
        JSON.parse(raw);
        return true;
      } catch {
        return 'Enter valid JSON';
      }
    };
  }
  return rules;
}

function useFieldError(name: string): string | undefined {
  const { formState } = useFormContext();
  const error = get(formState.errors, name) as { message?: string } | undefined;
  return error?.message;
}

function Help({ id, text, error }: { id: string; text?: string; error?: string }) {
  return (
    <>
      {text && (
        <p id={`${id}-help`} className="text-xs text-fg-muted">
          {text}
        </p>
      )}
      {error && (
        <p id={`${id}-error`} role="alert" className="text-xs font-medium text-danger">
          {error}
        </p>
      )}
    </>
  );
}

function describedBy(id: string, help?: string, error?: string): string | undefined {
  const ids = [help ? `${id}-help` : '', error ? `${id}-error` : ''].filter(Boolean);
  return ids.length ? ids.join(' ') : undefined;
}

function LeafField({
  schema,
  name,
  label,
  required,
  prefix,
  kind,
}: FieldProps & { kind: ReturnType<typeof kindOf> }) {
  const { register } = useFormContext();
  const error = useFieldError(name);
  const id = `${prefix}-${name}`;
  const help = schema.writeOnly
    ? [schema.description, 'Write-only: the stored value is never shown.'].filter(Boolean).join(' ')
    : schema.description;
  const aria = {
    'aria-invalid': error ? true : undefined,
    'aria-describedby': describedBy(id, help, error),
    'aria-required': required || undefined,
  };
  const field = register(name, rulesFor(schema, label, required));
  const initial = useInitialValue(name);
  const triState = kind === 'boolean' && !required && schema.default === undefined;
  if (kind === 'boolean' && !triState) {
    return (
      <div className="flex flex-col gap-1 text-sm">
        <div className="flex items-center gap-2">
          <input
            id={id}
            type="checkbox"
            className={focusRing}
            defaultChecked={initial === true}
            {...aria}
            {...field}
          />
          <label htmlFor={id}>{label}</label>
        </div>
        <Help id={id} text={help} error={error} />
      </div>
    );
  }
  let input: ReactNode;
  if (kind === 'enum' || triState) {
    const choices = triState
      ? [
          ['true', 'Yes'],
          ['false', 'No'],
        ]
      : (schema.enum ?? []).map((v) => [String(v), String(v)]);
    input = (
      <select id={id} className={control} {...initialText(initial)} {...aria} {...field}>
        {(!required || schema.default === undefined) && (
          <option value="">{required ? 'Choose…' : 'Not set'}</option>
        )}
        {choices.map(([v, text]) => (
          <option key={v} value={v}>
            {text}
          </option>
        ))}
      </select>
    );
  } else if (kind === 'json') {
    input = (
      <textarea
        id={id}
        rows={4}
        className={cn(control, 'font-mono')}
        {...initialText(initial)}
        {...aria}
        {...field}
      />
    );
  } else {
    input = (
      <input
        id={id}
        className={control}
        type={schema.writeOnly ? 'password' : kind === 'number' ? 'number' : 'text'}
        autoComplete={schema.writeOnly ? 'new-password' : 'off'}
        inputMode={kind === 'number' ? 'decimal' : undefined}
        placeholder={schema.default !== undefined ? String(schema.default) : undefined}
        {...initialText(initial)}
        {...aria}
        {...field}
      />
    );
  }
  return (
    <div className="flex flex-col gap-1 text-sm">
      <label htmlFor={id}>
        {label}
        {required && <span aria-hidden> *</span>}
      </label>
      {input}
      <Help id={id} text={help} error={error} />
    </div>
  );
}

function arrayRules(schema: JsonSchema, label: string, required: boolean) {
  const min = Math.max(schema.minItems ?? 0, required && schema.minItems ? 1 : 0);
  return {
    validate: (rows: unknown[]) => {
      const n = rows?.length ?? 0;
      // SPEC-Q-505: an optional list with no rows is left out on save (SPEC-Q-440), so its
      // minItems does not apply; without this an untouched `min(1)` list blocks every save.
      if (!required && n === 0) return true;
      if (min > 0 && n < min) return `${label}: add at least ${min}`;
      if (schema.maxItems !== undefined && n > schema.maxItems)
        return `${label}: at most ${schema.maxItems}`;
      return true;
    },
  };
}

function ArrayField({ schema, name, label, required, prefix }: FieldProps) {
  const items = unwrap(schema.items ?? {});
  const primitive = isPrimitive(items);
  const { fields, append, remove } = useFieldArray({
    name,
    rules: arrayRules(schema, label, required),
  });
  const error = useFieldError(`${name}.root`);
  const id = `${prefix}-${name}`;
  return (
    <fieldset
      className="flex flex-col gap-2 rounded-md border border-border p-3"
      aria-describedby={describedBy(id, schema.description, error)}
    >
      <legend className="px-1 text-sm font-medium">{label}</legend>
      <Help id={id} text={schema.description} error={error} />
      {fields.map((f, i) => (
        <div key={f.id} className="flex items-end gap-2">
          <div className="flex flex-1 flex-col gap-2">
            {primitive ? (
              <LeafField
                schema={items}
                name={`${name}.${i}.value`}
                label={`${label} ${i + 1}`}
                required
                prefix={prefix}
                kind={kindOf(items)}
              />
            ) : (
              <Group
                schema={items}
                name={`${name}.${i}`}
                label={`${label} ${i + 1}`}
                {...{ prefix }}
                required
              />
            )}
          </div>
          <Button variant="secondary" onClick={() => remove(i)}>
            Remove {label.toLowerCase()} {i + 1}
          </Button>
        </div>
      ))}
      <div>
        <Button
          variant="secondary"
          onClick={() => append(primitive ? { value: '' } : (toFormValue(items, {}) as object))}
        >
          Add {label.toLowerCase()}
        </Button>
      </div>
    </fieldset>
  );
}

function RecordField({ schema, name, label, prefix }: FieldProps) {
  const value = typeof schema.additionalProperties === 'object' ? schema.additionalProperties : {};
  const { fields, append, remove } = useFieldArray({ name });
  const keyRules: RegisterOptions = { required: 'Name is required' };
  if (schema.propertyNames?.pattern)
    keyRules.pattern = {
      value: new RegExp(schema.propertyNames.pattern),
      message: 'Does not match the expected format',
    };
  return (
    <fieldset className="flex flex-col gap-2 rounded-md border border-border p-3">
      <legend className="px-1 text-sm font-medium">{label}</legend>
      {schema.description && <p className="text-xs text-fg-muted">{schema.description}</p>}
      {fields.map((f, i) => {
        const keyId = `${prefix}-${name}.${i}.key`;
        return (
          <div key={f.id} className="flex items-end gap-2">
            <RecordKey id={keyId} name={`${name}.${i}.key`} label={`${label} ${i + 1} name`}>
              <RecordKeyInput id={keyId} name={`${name}.${i}.key`} rules={keyRules} />
            </RecordKey>
            <LeafField
              schema={unwrap(value)}
              name={`${name}.${i}.value`}
              label={`${label} ${i + 1} value`}
              required={false}
              prefix={prefix}
              kind={kindOf(value)}
            />
            <Button variant="secondary" onClick={() => remove(i)}>
              Remove {label.toLowerCase()} {i + 1}
            </Button>
          </div>
        );
      })}
      <div>
        <Button variant="secondary" onClick={() => append({ key: '', value: '' })}>
          Add {label.toLowerCase()}
        </Button>
      </div>
    </fieldset>
  );
}

function RecordKeyInput({ id, name, rules }: { id: string; name: string; rules: RegisterOptions }) {
  const { register } = useFormContext();
  const field = register(name, rules);
  const initial = useInitialValue(name);
  return <input id={id} className={control} {...initialText(initial)} {...field} />;
}

function RecordKey({
  id,
  name,
  label,
  children,
}: {
  id: string;
  name: string;
  label: string;
  children: ReactNode;
}) {
  const error = useFieldError(name);
  return (
    <div className="flex flex-col gap-1 text-sm">
      <label htmlFor={id}>{label}</label>
      {children}
      <Help id={id} error={error} />
    </div>
  );
}
