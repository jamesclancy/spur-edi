// The "Add a step" form of the visual canvas (WP-834 deliverable 1, REQ-WEB-015): function,
// action and guard nodes with small forms (format pickers, places, length and side, a code-list
// picker, counter key, state namespace and key, log template, guard condition and message), and
// the place the step goes. The form only describes fields and turns their values, validated with
// Zod at this boundary, into a call of the graph library's operations; user text only ever becomes
// a literal or template text there, never code. It is also the keyboard way to add these nodes
// (REQ-WEB-007). Pure data; components/mappings/canvas-step-form.tsx renders it.
import {
  type ActionSpec,
  addAction,
  addBinding,
  addGuard,
  buildValue,
  CONTEXT_VALUES,
  type Condition,
  type EditFailure,
  type EditResult,
  type FunctionSpec,
  type GuardStop,
  isEditFailure,
  listSteps,
  type MappingGraph,
  type StepPath,
  type ValueSpec,
  type WrapSpec,
} from '@spur/mapping-graph';
import { z } from 'zod';
import type { Canvas } from './canvas';
import { fieldOptions, fieldRequest, repeatingGroup, withFilter } from './canvas';
import type { WriteRequest } from './canvas-write';
import type { StudioGrammars } from './docs';

/** A tenant code list, as the `codeLists` query gives it. */
export interface CodeListOption {
  code: string;
  name: string;
  columns: string[];
}

export const STEP_CHOICES = [
  { id: 'fmt.date', group: 'Function', label: 'Format a date' },
  { id: 'fmt.decimal', group: 'Function', label: 'Round a decimal' },
  { id: 'fmt.pad', group: 'Function', label: 'Pad text' },
  { id: 'codes.lookup', group: 'Function', label: 'Look up a code' },
  { id: 'codes.reverse', group: 'Function', label: 'Look up a code in reverse' },
  { id: 'codes.require', group: 'Function', label: 'Look up a code that must exist' },
  { id: 'counters.next', group: 'Function', label: 'Next counter number' },
  { id: 'state.get', group: 'Function', label: 'Read saved state' },
  { id: 'setBusinessRef', group: 'Action', label: 'Set the business reference' },
  { id: 'log.info', group: 'Action', label: 'Log information' },
  { id: 'log.warn', group: 'Action', label: 'Log a warning' },
  { id: 'state.set', group: 'Action', label: 'Save state' },
  { id: 'state.delete', group: 'Action', label: 'Delete saved state' },
  { id: 'emit', group: 'Action', label: 'Emit a document' },
  { id: 'skip', group: 'Guard', label: 'Skip the input when' },
  { id: 'fail', group: 'Guard', label: 'Fail when' },
  { id: 'next', group: 'Guard', label: 'Skip the loop item when' },
] as const;
export type StepChoice = (typeof STEP_CHOICES)[number]['id'];

/** The date formats the picker offers: the grammar format language's common ones, and ISO. */
export const DATE_FORMATS = ['CCYYMMDD', 'YYMMDD', 'CCYYMMDDHHmm', 'DDMMCCYY', 'HHmm', 'ISO'];

export interface FormField {
  name: string;
  label: string;
  /** `value` picks where a value comes from; its text box is the field `${name}Text`. */
  kind: 'text' | 'number' | 'select' | 'value';
  options?: Array<{ value: string; label: string }>;
  optional?: boolean;
  hint?: string;
}

const option = (value: string, label = value) => ({ value, label });
export const CONTEXT_LABEL: Record<(typeof CONTEXT_VALUES)[number], string> = {
  'route.code': 'Route code',
  'partners.from.code': 'Sending partner code',
  'partners.to.code': 'Receiving partner code',
  'envelope.controlRef': 'Envelope control reference',
  now: 'Run time (now)',
  editype: 'Input editype',
  messageType: 'Input message type',
};

/**
 * Variable and loop item names of the graph, in step order, each once (two loops may both bind
 * `sg`; the library checks visibility).
 */
export function variableNames(graph: MappingGraph): string[] {
  const names = listSteps(graph).flatMap(({ step }) =>
    step.kind === 'bind' ? [step.name] : step.kind === 'loop' ? [step.item] : [],
  );
  return [...new Set(names)];
}

/** Where a value can come from: input fields, variables, context values and typed text. */
export function valueOptions(
  graph: MappingGraph,
  canvas: Canvas,
  grammars?: StudioGrammars,
): Array<{ value: string; label: string }> {
  return [
    ...fieldOptions(canvas, grammars).inputs.map((f) => option(`in:${f.key}`, `Input: ${f.label}`)),
    ...variableNames(graph).map((n) => option(`var:${n}`, `Variable: ${n}`)),
    ...CONTEXT_VALUES.map((c) => option(`ctx:${c}`, `Context: ${CONTEXT_LABEL[c]}`)),
    option('text', 'Text…'),
  ];
}

const TESTS = [
  option('missing', 'is missing'),
  option('present', 'is present'),
  option('equals', 'equals'),
  option('differs', 'differs from'),
];

/** The fields of the form for a choice; `codeList` is the chosen list, for its columns. */
export function formFields(
  choice: StepChoice,
  values: { graph: MappingGraph; canvas: Canvas; grammars?: StudioGrammars },
  codeLists: readonly CodeListOption[],
  codeList?: string,
): FormField[] {
  const sources = valueOptions(values.graph, values.canvas, values.grammars);
  const value = (name: string, label: string, optional = false): FormField => ({
    name,
    label,
    kind: 'value',
    options: sources,
    optional,
  });
  const text = (name: string, label: string, extra: Partial<FormField> = {}): FormField => ({
    name,
    label,
    kind: 'text',
    ...extra,
  });
  const number = (name: string, label: string, optional = false): FormField => ({
    name,
    label,
    kind: 'number',
    optional,
  });
  const template = { hint: '{name} inserts a variable; {{ is a brace.' };
  const condition: FormField[] = [
    value('value', 'Value'),
    { name: 'test', label: 'Test', kind: 'select', options: TESTS },
    text('compare', 'Compared with', { optional: true }),
  ];
  const name = text('name', 'Variable name');
  switch (choice) {
    case 'fmt.date': {
      const formats = DATE_FORMATS.map((f) => option(f));
      return [
        name,
        value('value', 'Date'),
        { name: 'from', label: 'From format', kind: 'select', options: formats },
        { name: 'to', label: 'To format', kind: 'select', options: formats },
      ];
    }
    case 'fmt.decimal':
      return [name, value('value', 'Number'), number('places', 'Places')];
    case 'fmt.pad':
      return [
        name,
        value('value', 'Text'),
        number('length', 'Length'),
        text('char', 'Pad character', { optional: true }),
        { name: 'side', label: 'Side', kind: 'select', options: [option('left'), option('right')] },
      ];
    case 'codes.lookup':
    case 'codes.reverse':
    case 'codes.require': {
      const columns = codeLists.find((l) => l.code === codeList)?.columns ?? [];
      return [
        name,
        {
          name: 'list',
          label: 'Code list',
          kind: 'select',
          options: codeLists.map((l) => option(l.code, `${l.name} (${l.code})`)),
        },
        value('key', choice === 'codes.reverse' ? 'Value' : 'Key'),
        {
          name: 'column',
          label: 'Column',
          kind: 'select',
          optional: true,
          options: [option('', 'Default'), ...columns.map((c) => option(c))],
        },
      ];
    }
    case 'counters.next':
      return [
        name,
        text('key', 'Counter key'),
        number('pad', 'Pad to digits', true),
        {
          name: 'reset',
          label: 'Reset',
          kind: 'select',
          options: ['never', 'daily', 'yearly'].map((r) => option(r)),
        },
      ];
    case 'state.get':
      return [name, text('ns', 'State namespace'), value('key', 'State key')];
    case 'setBusinessRef':
      return [value('value', 'Business reference')];
    case 'log.info':
    case 'log.warn':
      return [text('message', 'Message', template)];
    case 'state.set':
      return [
        text('ns', 'State namespace'),
        value('key', 'State key'),
        value('value', 'Value'),
        number('ttl', 'Time to live in seconds', true),
      ];
    case 'state.delete':
      return [text('ns', 'State namespace'), value('key', 'State key')];
    case 'emit':
      return [
        {
          name: 'doc',
          label: 'Document',
          kind: 'select',
          options: variableNames(values.graph).map((n) => option(n)),
        },
        value('businessRef', 'Business reference', true),
        text('toPartner', 'To partner', { optional: true }),
        text('filenameHint', 'File name hint', { optional: true }),
      ];
    case 'skip':
      return [...condition, text('reason', 'Reason', template)];
    case 'fail':
      return [...condition, text('code', 'Tenant code'), text('message', 'Message', template)];
    case 'next':
      return condition;
  }
}

const VALUES = z.record(z.string(), z.string());
const WHOLE = z
  .string()
  .regex(/^\d{1,9}$/)
  .transform(Number);
const TEST = z.enum(['missing', 'present', 'equals', 'differs']);
const RESET = z.enum(['never', 'daily', 'yearly']);

/**
 * The form's values by field, typed by field kind: a `value` field is a ValueSpec, a number field
 * a number, the rest strings; an empty optional field is absent.
 */
// biome-ignore lint/suspicious/noExplicitAny: each field is validated by its kind in stepEdit, and the library checks every spec it is given
type Filled = Record<string, any>;

/** How each choice turns its filled fields into a library call. */
const BUILD: Record<
  StepChoice,
  (
    r: Filled,
  ) => { fn: FunctionSpec } | { action: ActionSpec } | { when: Condition; stop: GuardStop }
> = {
  'fmt.date': (r) => ({ fn: { fn: 'fmt.date', value: r.value, from: r.from, to: r.to } }),
  'fmt.decimal': (r) => ({ fn: { fn: 'fmt.decimal', value: r.value, places: r.places } }),
  'fmt.pad': (r) => ({
    fn: {
      fn: 'fmt.pad',
      value: r.value,
      length: r.length,
      side: r.side,
      ...(r.char ? { char: r.char } : {}),
    },
  }),
  'codes.lookup': (r) => ({
    fn: { fn: 'codes.lookup', list: r.list, key: r.key, ...(r.column ? { column: r.column } : {}) },
  }),
  'codes.reverse': (r) => ({
    fn: {
      fn: 'codes.reverse',
      list: r.list,
      key: r.key,
      ...(r.column ? { column: r.column } : {}),
    },
  }),
  'codes.require': (r) => ({
    fn: {
      fn: 'codes.require',
      list: r.list,
      key: r.key,
      ...(r.column ? { column: r.column } : {}),
    },
  }),
  'counters.next': (r) => ({
    fn: {
      fn: 'counters.next',
      key: r.key,
      reset: RESET.parse(r.reset),
      ...(r.pad === undefined ? {} : { pad: r.pad }),
    },
  }),
  'state.get': (r) => ({ fn: { fn: 'state.get', ns: r.ns, key: r.key } }),
  setBusinessRef: (r) => ({ action: { action: 'setBusinessRef', value: r.value } }),
  'log.info': (r) => ({ action: { action: 'log.info', message: r.message } }),
  'log.warn': (r) => ({ action: { action: 'log.warn', message: r.message } }),
  'state.set': (r) => ({
    action: {
      action: 'state.set',
      ns: r.ns,
      key: r.key,
      value: r.value,
      ...(r.ttl === undefined ? {} : { ttlSeconds: r.ttl }),
    },
  }),
  'state.delete': (r) => ({ action: { action: 'state.delete', ns: r.ns, key: r.key } }),
  emit: (r) => ({
    action: {
      action: 'emit',
      doc: r.doc,
      ...(r.businessRef ? { businessRef: r.businessRef } : {}),
      ...(r.toPartner ? { toPartner: r.toPartner } : {}),
      ...(r.filenameHint ? { filenameHint: r.filenameHint } : {}),
    },
  }),
  skip: (r) => ({ when: condition(r), stop: { stop: 'skip', reason: r.reason } }),
  fail: (r) => ({ when: condition(r), stop: { stop: 'fail', code: r.code, message: r.message } }),
  next: (r) => ({ when: condition(r), stop: { stop: 'next' } }),
};
function condition(r: Filled): Condition {
  return {
    test: TEST.parse(r.test),
    value: r.value,
    ...(r.compare === undefined ? {} : { text: r.compare }),
  };
}

/**
 * The edit a filled form makes: a function bound to a new variable, an action or a guard, at
 * `before` (an index of `scope`, or the end). Field values are validated here by kind; the library
 * checks the rest (names, visibility, keys, ranges) and says why when it refuses.
 */
export function stepEdit(
  graph: MappingGraph,
  canvas: Canvas,
  grammars: StudioGrammars | undefined,
  input: { choice: StepChoice; scope: StepPath; before?: number; values: unknown },
): EditResult {
  const fail = (reason: string): EditResult => ({ kind: 'failure', reason });
  const parsed = VALUES.safeParse(input.values);
  const build = BUILD[input.choice];
  if (!parsed.success || !build) return fail('The form values are not valid');
  const v = parsed.data;
  const inputs = fieldOptions(canvas, grammars).inputs;
  const source = (key: string, text: string): ValueSpec | null => {
    if (key === 'text') return { kind: 'text', text };
    const [kind, rest] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
    if (kind === 'var') return { kind: 'variable', name: rest };
    const context = CONTEXT_VALUES.find((c) => c === rest);
    if (kind === 'ctx' && context) return { kind: 'context', name: context };
    const field = inputs.find((f) => f.key === rest);
    return kind === 'in' && field ? { kind: 'field', path: field.path, field: field.field } : null;
  };
  const filled: Filled = {};
  for (const f of formFields(input.choice, { graph, canvas }, [], v.list)) {
    const raw = v[f.name] ?? '';
    if (raw === '') {
      if (!f.optional) return fail(`${f.label} is needed`);
      continue;
    }
    if (f.kind === 'number') {
      const n = WHOLE.safeParse(raw);
      if (!n.success) return fail(`${f.label} must be a whole number`);
      filled[f.name] = n.data;
    } else if (f.kind === 'value') {
      const value = source(raw, v[`${f.name}Text`] ?? '');
      if (!value) return fail(`Choose where ${f.label.toLowerCase()} comes from`);
      filled[f.name] = value;
    } else filled[f.name] = raw;
  }
  let spec: ReturnType<(typeof BUILD)[StepChoice]>;
  try {
    spec = build(filled);
  } catch {
    return fail('The form values are not valid');
  }
  const where = {
    scope: input.scope,
    ...(input.before === undefined ? {} : { before: input.before }),
  };
  if ('fn' in spec) {
    return addBinding(graph, { ...where, name: filled.name, value: { kind: 'call', fn: spec.fn } });
  }
  if ('action' in spec) return addAction(graph, { ...where, action: spec.action });
  return addGuard(graph, { ...where, when: [spec.when], stop: spec.stop });
}

/** A function the palette offers (WP-923): every function kind of `FunctionSpec`. */
export type PaletteKind = FunctionSpec['fn'];

const NO_GRAPH: MappingGraph = {
  kind: 'mapping',
  preamble: '',
  from: { editype: '', messageType: '' },
  to: { editype: '', messageType: '' },
  params: ['inn', 'ctx'],
  body: [],
};
const NO_CANVAS: Canvas = { nodes: [], edges: [], steps: [] };

/**
 * The settings a palette function asks for after a drop (WP-923 deliverable 4): the step form's
 * fields for that function, without the variable name and the input, which the drop chooses.
 */
export function paletteFields(
  kind: PaletteKind,
  codeLists: readonly CodeListOption[],
  codeList?: string,
): FormField[] {
  return formFields(kind, { graph: NO_GRAPH, canvas: NO_CANVAS }, codeLists, codeList).filter(
    (f) => f.name !== 'name' && f.kind !== 'value',
  );
}

/**
 * A palette function's settings, validated here by field kind as `stepEdit` validates them, as a
 * `WrapSpec`; the library checks the rest (ranges, keys) and says why when it refuses.
 */
export function paletteSpec(kind: PaletteKind, values: unknown): WrapSpec | EditFailure {
  const fail = (reason: string): EditFailure => ({ kind: 'failure', reason });
  const parsed = VALUES.safeParse(values);
  if (!parsed.success) return fail('The form values are not valid');
  const v = parsed.data;
  const filled: Filled = {};
  for (const f of paletteFields(kind, [], v.list)) {
    const raw = v[f.name] ?? '';
    if (raw === '') {
      if (!f.optional) return fail(`${f.label} is needed`);
      continue;
    }
    if (f.kind === 'number') {
      const n = WHOLE.safeParse(raw);
      if (!n.success) return fail(`${f.label} must be a whole number`);
      filled[f.name] = n.data;
    } else filled[f.name] = raw;
  }
  let built: ReturnType<(typeof BUILD)[StepChoice]>;
  try {
    built = BUILD[kind](filled);
  } catch {
    return fail('The form values are not valid');
  }
  if (!('fn' in built)) return fail('Not a function the palette offers');
  // The input (value or key) is the drop's: it is not part of the settings.
  const {
    value: _value,
    key,
    ...rest
  } = built.fn as FunctionSpec & { value?: unknown; key?: unknown };
  return (built.fn.fn === 'counters.next' ? { ...rest, key } : rest) as WrapSpec;
}

/** The places a step can go in `scope`: before each of its steps, or at the end. */
export function positionOptions(
  canvas: Canvas,
  scope: StepPath,
): Array<{ value: string; label: string }> {
  const key = scope.join('.');
  return [
    option('', 'At the end'),
    ...canvas.steps
      .filter((s) => s.at.slice(0, -1).join('.') === key)
      .map((s) => option(String(s.at.at(-1)), `Before step ${s.number}: ${s.text}`)),
  ];
}

/**
 * What else the "Add a mapping line" form can write to an output field besides an input field
 * (WP-836 AC1): a variable, such as a formatted date, or a context value, such as the sending
 * partner's code. Keys start `var:` and `ctx:`; input fields keep their plain keys.
 */
export function lineSourceOptions(graph: MappingGraph): {
  variables: Array<{ value: string; label: string }>;
  context: Array<{ value: string; label: string }>;
} {
  return {
    variables: variableNames(graph).map((n) => option(`var:${n}`, n)),
    context: CONTEXT_VALUES.map((c) => option(`ctx:${c}`, CONTEXT_LABEL[c])),
  };
}

/**
 * The write of the "Add a mapping line" form and of the canvas's map command: the chosen input
 * field (with an optional qualifier filter), variable or context value written to the chosen
 * output field in `scope`. Inside a loop, a new write adds the output's repeating group per item,
 * as section 10's `out.add('lines').add('line', …)` does (SPEC-Q-1111). WP-922: `planWrite`
 * (canvas-write.ts) writes it, or asks first when the field is already mapped.
 */
export function mappingLineRequest(
  graph: MappingGraph,
  canvas: Canvas,
  grammars: StudioGrammars | undefined,
  input: { input: string; output: string; scope: StepPath; filter?: string },
): WriteRequest | EditFailure {
  const fail = (reason: string): EditFailure => ({ kind: 'failure', reason });
  const { inputs, outputs } = fieldOptions(canvas, grammars);
  const to = outputs.find((o) => o.key === input.output);
  if (!to || input.input === '') return fail('Choose an input field and an output field');
  const target = { path: to.path, field: to.field };
  const repeat = input.scope.length > 0 ? repeatingGroup(grammars?.to, to.path) : undefined;
  const filter = input.filter?.trim() ?? '';
  const sep = input.input.indexOf(':');
  const [kind, rest] = [input.input.slice(0, sep), input.input.slice(sep + 1)];
  const context = CONTEXT_VALUES.find((c) => c === rest);
  const spec: ValueSpec | null =
    kind === 'var' && variableNames(graph).includes(rest)
      ? { kind: 'variable', name: rest }
      : kind === 'ctx' && context
        ? { kind: 'context', name: context }
        : null;
  if (spec) {
    if (filter !== '') return fail('Only an input field takes a filter');
    const value = buildValue(graph, { scope: input.scope, value: spec });
    if (isEditFailure(value)) return value;
    return {
      scope: input.scope,
      to: target,
      value,
      ...(repeat === undefined ? {} : { repeat }),
    };
  }
  const from = inputs.find((o) => o.key === input.input);
  if (!from) return fail('Choose an input field and an output field');
  const path = filter === '' ? from.path : withFilter(from.path, filter);
  if (typeof path !== 'string') return path as EditFailure;
  return fieldRequest(graph, input.scope, { path, field: from.field }, target, undefined, repeat);
}
