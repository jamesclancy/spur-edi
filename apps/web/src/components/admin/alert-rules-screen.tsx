'use client';
import { Button, type FormUserError, focusRing, Input } from '@spur/ui';
import { type FormEvent, type ReactNode, useId, useState } from 'react';
import type { AlertRuleInput } from '../../gql/graphql';
import { SetAlertRulesMutation, SetAlertRuleWebhookMutation } from '../../lib/alert-rule-documents';
import {
  type AlertRuleRow,
  formInput,
  ruleErrors,
  serverErrors,
  toInput,
} from '../../lib/alert-rules';
import { ConfigDialog } from '../config/config-dialog';
import { useConfigClient } from '../config/use-config-client';
import { UrlDataTable } from '../url-data-table';

const failure = (error: unknown): FormUserError => ({
  field: null,
  code: 'INTERNAL',
  message: error instanceof Error ? error.message : 'Saving failed',
});

function Errors({ errors }: { errors: FormUserError[] }) {
  if (errors.length === 0) return null;
  return (
    <ul role="alert" className="mb-3 text-sm text-danger">
      {errors.map((e) => (
        <li key={`${e.field?.join('.')}:${e.message}`}>{e.message}</li>
      ))}
    </ul>
  );
}

const conditions = (r: AlertRuleRow) =>
  [
    r.errorCodes && `Error codes: ${r.errorCodes.join(', ')}`,
    r.partnerIds && `Partners: ${r.partnerIds.join(', ')}`,
    r.ackOverdue && 'Overdue acknowledgements',
  ]
    .filter(Boolean)
    .join('; ');

type Editing = { index: number; row: AlertRuleRow | null };

/** Alert rules (section 16, CR-042): list, edit, remove, and set or replace a webhook URL. */
export function AlertRulesScreen({ rules }: { rules: AlertRuleRow[] }) {
  const [editing, setEditing] = useState<Editing | null>(null);
  const [webhook, setWebhook] = useState<AlertRuleRow | null>(null);
  const { send, done } = useConfigClient();
  const [errors, setErrors] = useState<FormUserError[]>([]);
  const remove = async (index: number) => {
    try {
      const next = rules.filter((_, i) => i !== index).map(toInput);
      const { setAlertRules } = await send(SetAlertRulesMutation, { rules: next });
      setErrors(setAlertRules.errors);
      if (setAlertRules.errors.length === 0) done();
    } catch (error) {
      setErrors([failure(error)]);
    }
  };
  return (
    <div className="mt-4 flex flex-col gap-3">
      <Errors errors={errors} />
      <UrlDataTable<AlertRuleRow>
        caption="Alert rules"
        rows={rules}
        pageInfo={{ hasNextPage: false }}
        toolbar={
          <Button onClick={() => setEditing({ index: rules.length, row: null })}>Add rule</Button>
        }
        columns={[
          { id: 'name', header: 'Name', cell: ({ row }) => row.original.name },
          { id: 'on', header: 'Conditions', cell: ({ row }) => conditions(row.original) },
          {
            id: 'notify',
            header: 'Notify',
            cell: ({ row }) =>
              row.original.notifyKind === 'EMAIL'
                ? `Email: ${row.original.emailTo.join(', ')}`
                : `Webhook: ${row.original.webhookSet ? 'URL set' : 'no URL set'}`,
          },
          {
            id: 'actions',
            header: 'Actions',
            cell: ({ row }) => (
              <div className="flex gap-2">
                <Button
                  variant="secondary"
                  aria-label={`Edit ${row.original.name}`}
                  onClick={() => setEditing({ index: row.index, row: row.original })}
                >
                  Edit
                </Button>
                {row.original.notifyKind === 'WEBHOOK' && (
                  <Button
                    variant="secondary"
                    aria-label={`${row.original.webhookSet ? 'Replace' : 'Set'} webhook URL of ${row.original.name}`}
                    onClick={() => setWebhook(row.original)}
                  >
                    {row.original.webhookSet ? 'Replace URL' : 'Set URL'}
                  </Button>
                )}
                <Button
                  variant="danger"
                  aria-label={`Remove ${row.original.name}`}
                  onClick={() => remove(row.index)}
                >
                  Remove
                </Button>
              </div>
            ),
          },
        ]}
      />
      {editing && <RuleDialog rules={rules} editing={editing} onClose={() => setEditing(null)} />}
      {webhook && <WebhookDialog rule={webhook} onClose={() => setWebhook(null)} />}
    </div>
  );
}

function Field({
  id,
  label,
  error,
  children,
}: {
  id: string;
  label: string;
  error: string | undefined;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1 text-sm">
      <label htmlFor={id}>{label}</label>
      {children}
      {error && (
        <p id={`${id}-error`} role="alert" className="text-xs text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

function RuleDialog({
  rules,
  editing,
  onClose,
}: {
  rules: AlertRuleRow[];
  editing: Editing;
  onClose(): void;
}) {
  const id = useId();
  const { send, done } = useConfigClient();
  const [errors, setErrors] = useState<FormUserError[]>([]);
  const [kind, setKind] = useState(editing.row?.notifyKind ?? 'EMAIL');
  const row = editing.row;
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const next: AlertRuleInput[] = rules.map(toInput);
    next[editing.index] = formInput(new FormData(event.currentTarget));
    const problems = ruleErrors(next, editing.index);
    setErrors(problems);
    if (problems.length > 0) return;
    try {
      const { setAlertRules } = await send(SetAlertRulesMutation, { rules: next });
      setErrors(serverErrors(setAlertRules.errors, editing.index));
      if (setAlertRules.errors.length === 0) {
        done();
        onClose();
      }
    } catch (error) {
      setErrors([failure(error)]);
    }
  };
  const fields = ['name', 'errorCodes', 'partnerIds', 'emailTo'];
  const errorFor = (field: string) => errors.find((e) => e.field?.[0] === field)?.message;
  const other = errors.filter((e) => !fields.includes(String(e.field?.[0])));
  const input = (name: string, defaultValue: string) => (
    <Input
      id={`${id}-${name}`}
      name={name}
      defaultValue={defaultValue}
      autoComplete="off"
      aria-invalid={errorFor(name) ? true : undefined}
      aria-describedby={errorFor(name) ? `${id}-${name}-error` : undefined}
    />
  );
  return (
    <ConfigDialog title={row ? `Edit ${row.name}` : 'Add alert rule'} open onOpenChange={onClose}>
      <form aria-label="Alert rule" onSubmit={submit} noValidate className="flex flex-col gap-3">
        <Errors errors={other} />
        <Field id={`${id}-name`} label="Name" error={errorFor('name')}>
          {input('name', row?.name ?? '')}
        </Field>
        <Field id={`${id}-errorCodes`} label="Error codes" error={errorFor('errorCodes')}>
          {input('errorCodes', row?.errorCodes?.join(', ') ?? '')}
        </Field>
        <Field id={`${id}-partnerIds`} label="Partner ids" error={errorFor('partnerIds')}>
          {input('partnerIds', row?.partnerIds?.join(', ') ?? '')}
        </Field>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            name="ackOverdue"
            defaultChecked={row?.ackOverdue ?? false}
            className={focusRing}
          />
          Overdue acknowledgements
        </label>
        <Field id={`${id}-kind`} label="Notify by" error={undefined}>
          <select
            id={`${id}-kind`}
            name="notifyKind"
            value={kind}
            onChange={(e) => setKind(e.target.value === 'WEBHOOK' ? 'WEBHOOK' : 'EMAIL')}
            className={focusRing}
          >
            <option value="EMAIL">Email</option>
            <option value="WEBHOOK">Webhook</option>
          </select>
        </Field>
        {kind === 'EMAIL' && (
          <Field id={`${id}-emailTo`} label="Email recipients" error={errorFor('emailTo')}>
            {input('emailTo', row?.emailTo.join(', ') ?? '')}
          </Field>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit">Save</Button>
        </div>
      </form>
    </ConfigDialog>
  );
}

/** REQ-CH-004: the URL field is write-only: never filled, and cleared once sent. */
function WebhookDialog({ rule, onClose }: { rule: AlertRuleRow; onClose(): void }) {
  const id = useId();
  const { send, done } = useConfigClient();
  const [errors, setErrors] = useState<FormUserError[]>([]);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const url = String(new FormData(form).get('url') ?? '').trim();
    form.reset();
    if (url === '') {
      setErrors([{ field: ['url'], code: 'CONFIG_INVALID', message: 'Enter the webhook URL' }]);
      return;
    }
    try {
      const { setAlertRuleWebhook } = await send(SetAlertRuleWebhookMutation, {
        name: rule.name,
        url,
      });
      setErrors(setAlertRuleWebhook.errors);
      if (setAlertRuleWebhook.errors.length === 0) {
        done();
        onClose();
      }
    } catch (error) {
      setErrors([failure(error)]);
    }
  };
  return (
    <ConfigDialog
      title={`Webhook URL of ${rule.name}`}
      description={
        rule.webhookSet
          ? 'A URL is set. It is never shown; a new one replaces it.'
          : 'No URL is set yet.'
      }
      open
      onOpenChange={onClose}
    >
      <form aria-label="Webhook URL" onSubmit={submit} noValidate className="flex flex-col gap-3">
        <Errors errors={errors} />
        <Field id={`${id}-url`} label="New webhook URL" error={undefined}>
          <Input id={`${id}-url`} name="url" type="password" autoComplete="off" />
        </Field>
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit">{rule.webhookSet ? 'Replace URL' : 'Set URL'}</Button>
        </div>
      </form>
    </ConfigDialog>
  );
}
