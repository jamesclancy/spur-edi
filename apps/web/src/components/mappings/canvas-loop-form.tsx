'use client';
import { addLoop, type EditResult, type MappingGraph } from '@spur/mapping-graph';
import { Button, cn, focusRing } from '@spur/ui';
import { type FormEvent, useId, useMemo, useState } from 'react';
import { type Canvas, loopOptions, scopeOptions } from '../../lib/mappings/canvas';
import type { StudioGrammars } from '../../lib/mappings/docs';

const control = cn(
  'rounded-md border border-border bg-surface px-2 py-1 text-sm text-fg',
  focusRing,
);

export interface CanvasLoopFormProps {
  graph: MappingGraph;
  canvas: Canvas;
  grammars?: StudioGrammars;
  onApply: (result: EditResult, done: string) => boolean;
}

/**
 * "Add a loop" (WP-836 AC1): `for (const item of ….all(path)) {}` over an input group or record,
 * at the end of a chosen scope, through the graph library's add loop operation (WP-833). The
 * keyboard way to start a loop, so the section 10 example can be built without code (SPEC-Q-1111).
 */
export function CanvasLoopForm({ graph, canvas, grammars, onApply }: CanvasLoopFormProps) {
  const ids = useId();
  const [item, setItem] = useState('');
  const [over, setOver] = useState('');
  const [scopeKey, setScopeKey] = useState('');
  const options = useMemo(() => loopOptions(canvas, grammars), [canvas, grammars]);
  const scopes = useMemo(() => scopeOptions(canvas), [canvas]);

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    const scope = scopes.find((s) => s.key === scopeKey) ?? scopes[0];
    const result: EditResult =
      over === '' || item.trim() === ''
        ? { kind: 'failure', reason: 'Name the loop item and choose what it goes over' }
        : addLoop(graph, { scope: scope?.scope ?? [], item: item.trim(), path: over });
    if (onApply(result, `Added a loop over ${over}.`)) setItem('');
  };

  return (
    <form
      aria-labelledby={`${ids}-title`}
      onSubmit={onSubmit}
      className="flex flex-wrap items-end gap-3 text-sm"
    >
      <h3 id={`${ids}-title`} className="w-full font-semibold">
        Add a loop
      </h3>
      <label className="flex flex-col gap-1">
        Loop item name
        <input className={control} value={item} onChange={(e) => setItem(e.target.value)} />
      </label>
      <label className="flex flex-col gap-1">
        For each
        <select className={control} value={over} onChange={(e) => setOver(e.target.value)}>
          <option value="">Choose…</option>
          {options.map((o) => (
            <option key={o.key} value={o.key}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
      <label className="flex flex-col gap-1">
        Where
        <select className={control} value={scopeKey} onChange={(e) => setScopeKey(e.target.value)}>
          {scopes.map((s) => (
            <option key={s.key} value={s.key}>
              {s.label}
            </option>
          ))}
        </select>
      </label>
      <Button type="submit">Add loop</Button>
    </form>
  );
}
