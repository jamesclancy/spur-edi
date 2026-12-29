'use client';
import { fieldDocs } from '@spur/grammar/typegen';
import { Button, cn, focusRing, Input } from '@spur/ui';
import { useId, useMemo, useState } from 'react';
import { recordFields, type SideGrammar } from '../../lib/mappings/docs';
import { type FilterOp, lastStep, setStepFilter } from '../../lib/mappings/filters';

const MAX_CODES = 50;

export interface FilterEditorProps {
  grammar: SideGrammar;
  /** The path whose last step gets the filter, with or without filters already. */
  path: string;
  onApply: (path: string) => void;
}

/**
 * The qualifier filter editor (WP-832, spike section 3): picks a field of the step's record and
 * a value, offering the code meanings `fieldDocs` returns, and writes `SEG[field=value]` in the
 * section 9 path syntax that WP-830's parser and the runtime read back. The step's other filters
 * and its index stay as written. Keyed by path, so a new path starts from its own filter.
 */
export function FilterEditor(props: FilterEditorProps) {
  return <FilterForm key={props.path} {...props} />;
}

function FilterForm({ grammar, path, onApply }: FilterEditorProps) {
  const step = lastStep(path);
  const initial = step?.filters[0];
  const [field, setField] = useState(initial?.field ?? '');
  const [op, setOp] = useState<FilterOp>(initial?.op ?? '=');
  const [value, setValue] = useState(initial?.value ?? '');
  const ids = { field: useId(), op: useId(), value: useId() };

  const fields = useMemo(() => recordFields(grammar, path), [grammar, path]);
  const doc = useMemo(
    () =>
      field
        ? fieldDocs(grammar.resolved, path, field, { codeLists: grammar.codeLists })
        : undefined,
    [grammar, path, field],
  );

  let preview: string | null = null;
  let problem: string | null = null;
  if (!step) problem = 'The last step of this path cannot be read; edit it in the code view.';
  else if (!field) problem = 'Choose a field.';
  else {
    try {
      preview = setStepFilter(path, { field, op, value });
    } catch {
      problem = 'A value cannot hold both quote characters.';
    }
  }

  return (
    <form
      aria-label={`Filter on ${step?.name ?? path}`}
      className="flex flex-col gap-2 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        if (preview) onApply(preview);
      }}
    >
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex flex-col">
          <label htmlFor={ids.field}>Field</label>
          <select
            id={ids.field}
            value={field}
            onChange={(e) => setField(e.target.value)}
            className={cn('rounded border border-border bg-bg px-2 py-1', focusRing)}
          >
            <option value="">Choose a field</option>
            {fields.map((f) => (
              <option key={f.field} value={f.field}>
                {f.field}
                {f.title ? ` ${f.title}` : ''}
              </option>
            ))}
          </select>
        </div>
        <div className="flex flex-col">
          <label htmlFor={ids.op}>Operator</label>
          <select
            id={ids.op}
            value={op}
            onChange={(e) => setOp(e.target.value === '!=' ? '!=' : '=')}
            className={cn('rounded border border-border bg-bg px-2 py-1', focusRing)}
          >
            <option value="=">equals (=)</option>
            <option value="!=">differs from (!=)</option>
          </select>
        </div>
        <div className="flex flex-col">
          <label htmlFor={ids.value}>Value</label>
          <Input id={ids.value} value={value} onChange={(e) => setValue(e.target.value)} />
        </div>
      </div>
      {doc && doc.codes.length > 0 && (
        <div className="flex flex-col gap-1">
          <p>Code meanings ({doc.codeList}):</p>
          <ul aria-label="Code meanings" className="flex flex-wrap gap-1">
            {doc.codes.slice(0, MAX_CODES).map((c) => (
              <li key={c.code}>
                <button
                  type="button"
                  aria-pressed={value === c.code}
                  onClick={() => setValue(c.code)}
                  className={cn(
                    'rounded border border-border px-1.5 hover:bg-muted',
                    value === c.code && 'bg-muted',
                    focusRing,
                  )}
                >
                  <span className="font-mono">{c.code}</span> {c.meaning}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <p>
        Path:{' '}
        <output data-testid="filter-preview" className="font-mono">
          {preview ?? ''}
        </output>
        {problem && <span> {problem}</span>}
      </p>
      <div>
        <Button type="submit" disabled={!preview}>
          Apply filter
        </Button>
      </div>
    </form>
  );
}
