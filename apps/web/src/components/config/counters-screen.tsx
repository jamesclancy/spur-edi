'use client';
import { Button, cn, type FormUserError, focusRing, RoleGate, useCan } from '@spur/ui';
import { type FormEvent, useId, useState } from 'react';
import type { ConfigCountersQuery } from '../../gql/graphql';
import { formErrors } from '../../lib/config-forms';
import { ResetCounterMutation } from '../../lib/counter-documents';
import { UrlDataTable } from '../url-data-table';
import { ConfigDialog } from './config-dialog';
import { useConfigClient } from './use-config-client';

export type CounterRow = ConfigCountersQuery['counters'][number];

/** `resetCounter.value` is a GraphQL `Int`. */
const MAX_RESET_VALUE = 2_147_483_647;

/** Counters and state (section 14): counters by key prefix; admins reset one (REQ-CNT-002). */
export function CountersScreen({ counters }: { counters: CounterRow[] }) {
  const canReset = useCan('resetCounter');
  const [resetting, setResetting] = useState<CounterRow | null>(null);
  return (
    <>
      <h1 className="text-2xl font-semibold">Counters and state</h1>
      <UrlDataTable<CounterRow>
        caption="Counters"
        rows={counters}
        pageInfo={{ hasNextPage: false }}
        filters={[{ id: 'prefix', label: 'Key prefix' }]}
        columns={[
          {
            id: 'key',
            header: 'Key',
            cell: ({ row }) => <span className="font-mono">{row.original.key}</span>,
          },
          {
            id: 'value',
            header: 'Value',
            cell: ({ row }) => <span className="font-mono">{row.original.value}</span>,
          },
          ...(canReset
            ? [
                {
                  id: 'actions',
                  header: 'Actions',
                  cell: ({ row }: { row: { original: CounterRow } }) => (
                    <RoleGate capability="resetCounter">
                      <Button
                        variant="danger"
                        aria-label={`Reset ${row.original.key}`}
                        onClick={() => setResetting(row.original)}
                      >
                        Reset
                      </Button>
                    </RoleGate>
                  ),
                },
              ]
            : []),
        ]}
      />
      {resetting && <ResetDialog counter={resetting} onClose={() => setResetting(null)} />}
    </>
  );
}

/**
 * The typed confirmation of Q-075: the reset is sent only once the user has typed the counter key
 * exactly; the API checks it again.
 */
function ResetDialog({ counter, onClose }: { counter: CounterRow; onClose(): void }) {
  const id = useId();
  const { send, done } = useConfigClient();
  const [errors, setErrors] = useState<FormUserError[]>([]);
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const confirm = String(data.get('confirm') ?? '');
    const raw = String(data.get('value') ?? '').trim();
    const value = Number(raw);
    const problems: FormUserError[] = [];
    if (!/^\d+$/.test(raw) || value > MAX_RESET_VALUE) {
      problems.push({
        field: ['value'],
        code: 'CONFIG_INVALID',
        message: `Enter a whole number from 0 to ${MAX_RESET_VALUE}`,
      });
    }
    if (confirm !== counter.key) {
      problems.push({
        field: ['confirm'],
        code: 'CONFIG_INVALID',
        message: 'Type the counter key exactly to confirm',
      });
    }
    setErrors(problems);
    if (problems.length > 0) {
      const first = problems[0]?.field?.[0];
      event.currentTarget.querySelector<HTMLInputElement>(`[name="${first}"]`)?.focus();
      return;
    }
    setBusy(true);
    try {
      const result = await send(ResetCounterMutation, { key: counter.key, value, confirm });
      // The arguments are top-level, so `UserError.field` is `["value"]` or `["confirm"]`.
      const failed = formErrors(result.resetCounter.errors, '');
      setErrors(failed);
      if (failed.length === 0) {
        done();
        onClose();
      }
    } catch (error) {
      // A counter removed meanwhile is a NOT_FOUND GraphQL error, not a UserError.
      const message = error instanceof Error ? error.message : 'The reset failed';
      setErrors([{ field: null, code: 'INTERNAL', message }]);
    } finally {
      setBusy(false);
    }
  };
  const errorFor = (field: string) => errors.find((e) => e.field?.[0] === field)?.message;
  const other = errors.filter((e) => !['value', 'confirm'].includes(String(e.field?.[0])));
  const input = cn(
    'rounded-md border border-border bg-surface px-2 py-1 font-mono text-sm text-fg aria-[invalid=true]:border-danger',
    focusRing,
  );
  const field = (name: 'value' | 'confirm', label: string, props: Record<string, unknown>) => {
    const error = errorFor(name);
    return (
      <div className="flex flex-col gap-1 text-sm">
        <label htmlFor={`${id}-${name}`}>{label}</label>
        <input
          id={`${id}-${name}`}
          name={name}
          className={input}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-${name}-error` : undefined}
          {...props}
        />
        {error && (
          <p id={`${id}-${name}-error`} role="alert" className="text-xs text-danger">
            {error}
          </p>
        )}
      </div>
    );
  };
  return (
    <ConfigDialog
      title={`Reset counter ${counter.key}`}
      description={`The counter is now ${counter.value}. A reset is audited and can make the next control numbers repeat earlier ones.`}
      open
      onOpenChange={onClose}
    >
      <form aria-label="Reset counter" onSubmit={submit} noValidate className="flex flex-col gap-3">
        {other.length > 0 && (
          <ul role="alert" className="text-sm text-danger">
            {other.map((e) => (
              <li key={e.message}>{e.message}</li>
            ))}
          </ul>
        )}
        {field('value', 'New value', { inputMode: 'numeric', defaultValue: '0' })}
        {field('confirm', `Type ${counter.key} to confirm`, {
          autoComplete: 'off',
          spellCheck: false,
        })}
        <div className="flex gap-2">
          <Button type="submit" variant="danger" disabled={busy}>
            Reset counter
          </Button>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
        </div>
      </form>
    </ConfigDialog>
  );
}
