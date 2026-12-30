'use client';
import type { EditResult, MappingGraph } from '@spur/mapping-graph';
import { Button, cn, focusRing } from '@spur/ui';
import { type FormEvent, useId, useMemo, useState } from 'react';
import { type Canvas, scopeOptions } from '../../lib/mappings/canvas';
import {
  type CodeListOption,
  type FormField,
  formFields,
  positionOptions,
  STEP_CHOICES,
  type StepChoice,
  stepEdit,
} from '../../lib/mappings/canvas-forms';
import type { StudioGrammars } from '../../lib/mappings/docs';

const control = cn(
  'rounded-md border border-border bg-surface px-2 py-1 text-sm text-fg',
  focusRing,
);

export interface CanvasStepFormProps {
  graph: MappingGraph;
  canvas: Canvas;
  grammars?: StudioGrammars;
  codeLists: readonly CodeListOption[];
  /** Applies the edit; returns whether it was made. */
  onApply: (result: EditResult, done: string) => boolean;
}

/**
 * "Add a step" (WP-834): a function, an action or a guard, with the small form for its kind and
 * the place it goes (before a chosen step of a scope, or at the end). Every field is a native
 * control with a label, so the form is the keyboard way to add these nodes (REQ-WEB-007).
 */
export function CanvasStepForm({
  graph,
  canvas,
  grammars,
  codeLists,
  onApply,
}: CanvasStepFormProps) {
  const ids = useId();
  const [choice, setChoice] = useState<StepChoice>('fmt.date');
  const [scopeKey, setScopeKey] = useState('');
  const [before, setBefore] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const scopes = useMemo(() => scopeOptions(canvas), [canvas]);
  const scope = scopes.find((s) => s.key === scopeKey) ?? scopes[0];
  const positions = useMemo(() => positionOptions(canvas, scope?.scope ?? []), [canvas, scope]);
  const fields = useMemo(
    () =>
      formFields(
        choice,
        { graph, canvas, ...(grammars ? { grammars } : {}) },
        codeLists,
        values.list,
      ),
    [choice, graph, canvas, grammars, codeLists, values.list],
  );
  const set = (name: string, value: string) => setValues((v) => ({ ...v, [name]: value }));
  // A select shows its first option until changed; the edit reads the same default.
  const current = (f: FormField) =>
    values[f.name] ?? (f.kind === 'select' ? (f.options?.[0]?.value ?? '') : '');

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    const filled = Object.fromEntries(
      fields.flatMap((f) => [
        [f.name, current(f)],
        ...(f.kind === 'value' ? [[`${f.name}Text`, values[`${f.name}Text`] ?? '']] : []),
      ]),
    );
    const index = before === '' ? undefined : Number(before);
    const result = stepEdit(graph, canvas, grammars, {
      choice,
      scope: scope?.scope ?? [],
      ...(index === undefined ? {} : { before: index }),
      values: filled,
    });
    const label = STEP_CHOICES.find((c) => c.id === choice)?.label ?? choice;
    if (onApply(result, `Added a step: ${label}.`)) setBefore('');
  };

  const fieldControl = (f: FormField) => {
    const id = `${ids}-${f.name}`;
    const label = `${f.label}${f.optional ? ' (optional)' : ''}`;
    if (f.kind === 'text' || f.kind === 'number') {
      return (
        <span key={f.name} className="flex flex-col gap-1">
          <label htmlFor={id}>{label}</label>
          <input
            id={id}
            className={control}
            inputMode={f.kind === 'number' ? 'numeric' : undefined}
            value={current(f)}
            aria-describedby={f.hint ? `${id}-hint` : undefined}
            onChange={(e) => set(f.name, e.target.value)}
          />
          {f.hint && (
            <span id={`${id}-hint`} className="text-xs text-fg-muted">
              {f.hint}
            </span>
          )}
        </span>
      );
    }
    const select = (
      <label key={f.name} className="flex flex-col gap-1">
        {label}
        <select
          id={id}
          className={control}
          value={current(f)}
          onChange={(e) => set(f.name, e.target.value)}
        >
          {f.kind === 'value' && <option value="">{f.optional ? 'None' : 'Choose…'}</option>}
          {f.options?.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
    );
    if (f.kind !== 'value' || current(f) !== 'text') return select;
    return (
      <span key={f.name} className="flex flex-wrap items-end gap-2">
        {select}
        <label className="flex flex-col gap-1">
          {`${f.label} text`}
          <input
            className={control}
            value={values[`${f.name}Text`] ?? ''}
            onChange={(e) => set(`${f.name}Text`, e.target.value)}
          />
        </label>
      </span>
    );
  };

  return (
    <form
      aria-labelledby={`${ids}-title`}
      onSubmit={onSubmit}
      className="flex flex-wrap items-end gap-3 text-sm"
    >
      <h3 id={`${ids}-title`} className="w-full font-semibold">
        Add a step
      </h3>
      <label className="flex flex-col gap-1">
        Step
        <select
          className={control}
          value={choice}
          onChange={(e) => {
            setChoice(e.target.value as StepChoice);
            setValues({});
          }}
        >
          {(['Function', 'Action', 'Guard'] as const).map((group) => (
            <optgroup key={group} label={group}>
              {STEP_CHOICES.filter((c) => c.group === group).map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </label>
      <label className="flex flex-col gap-1">
        Where
        <select
          className={control}
          value={scopeKey}
          onChange={(e) => {
            setScopeKey(e.target.value);
            setBefore('');
          }}
        >
          {scopes.map((s) => (
            <option key={s.key} value={s.key}>
              {s.label}
            </option>
          ))}
        </select>
      </label>
      <label className="flex flex-col gap-1">
        Position
        <select className={control} value={before} onChange={(e) => setBefore(e.target.value)}>
          {positions.map((p) => (
            <option key={p.value} value={p.value}>
              {p.label}
            </option>
          ))}
        </select>
      </label>
      {fields.map(fieldControl)}
      <Button type="submit">Add step</Button>
    </form>
  );
}
