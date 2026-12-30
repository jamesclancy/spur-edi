'use client';
import { Button, type FormUserError, focusRing, Input, Time } from '@spur/ui';
import { type FormEvent, type ReactNode, useId, useState } from 'react';
import {
  DeleteWebhookSubscriptionMutation,
  RotateWebhookSecretMutation,
  SendTestWebhookMutation,
  SetWebhookUrlMutation,
  UpsertWebhookSubscriptionMutation,
} from '../../lib/webhook-documents';
import {
  eventLabels,
  formInput,
  inputErrors,
  partnerSummary,
  serverErrors,
  toInput,
  WEBHOOK_EVENTS,
  type WebhookPartner,
  type WebhookRow,
} from '../../lib/webhooks';
import { ConfigDialog } from '../config/config-dialog';
import { useConfigClient } from '../config/use-config-client';
import { UrlDataTable } from '../url-data-table';
import { SecretDialog } from './api-keys-screen';
import { VerifySignatureHelp, WebhookDeliveryLog } from './webhook-deliveries';

const failure = (error: unknown, action: string): FormUserError => ({
  field: null,
  code: 'INTERNAL',
  message: error instanceof Error ? error.message : `${action} failed`,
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

type Choices = { partners: WebhookPartner[]; messageTypes: string[] };
type Editing = { row: WebhookRow | null };

/**
 * Event webhooks (CR-092, REQ-API-016): add, edit, deactivate and delete subscriptions, set the
 * write-only URL, rotate the signing secret (shown once), send a test event, read the log.
 */
export function WebhooksScreen({
  subscriptions,
  partners,
  messageTypes,
}: { subscriptions: WebhookRow[] } & Choices) {
  const { send, done } = useConfigClient();
  const [editing, setEditing] = useState<Editing | null>(null);
  const [urlFor, setUrlFor] = useState<WebhookRow | null>(null);
  const [deleting, setDeleting] = useState<WebhookRow | null>(null);
  // REQ-SEC-005: the secret lives only in this state while its dialog is open, never in the
  // query cache, the URL or storage; closing the dialog drops it.
  const [secret, setSecret] = useState<{ name: string; value: string } | null>(null);
  const [errors, setErrors] = useState<FormUserError[]>([]);
  const [status, setStatus] = useState<string | null>(null);
  const run = async (action: string, task: () => Promise<FormUserError[]>) => {
    setStatus(null);
    try {
      const problems = await task();
      setErrors(problems);
      return problems.length === 0;
    } catch (error) {
      setErrors([failure(error, action)]);
      return false;
    }
  };
  const setActive = (row: WebhookRow) =>
    run('Saving', async () => {
      const input = toInput(row, { active: !row.active });
      const { upsertWebhookSubscription } = await send(UpsertWebhookSubscriptionMutation, {
        input,
      });
      if (upsertWebhookSubscription.errors.length === 0) done();
      return upsertWebhookSubscription.errors;
    });
  const rotate = (row: WebhookRow) =>
    run('Rotating the secret', async () => {
      const { rotateWebhookSecret: r } = await send(RotateWebhookSecretMutation, { id: row.id });
      if (r.errors.length === 0 && r.secret) {
        setSecret({ name: row.name, value: r.secret });
        done();
      }
      return r.errors;
    });
  const sendTest = async (row: WebhookRow) => {
    const ok = await run('Sending a test event', async () => {
      const { sendTestWebhook } = await send(SendTestWebhookMutation, { id: row.id });
      return sendTestWebhook.errors;
    });
    if (ok) {
      setStatus(
        `Test event queued for ${row.name}. Its delivery appears in the log after the next refresh.`,
      );
    }
  };
  return (
    <div className="mt-4 flex flex-col gap-6">
      <div className="flex flex-col gap-3">
        <Errors errors={errors} />
        <p role="status" className="text-sm">
          {status}
        </p>
        <UrlDataTable<WebhookRow>
          caption="Webhook subscriptions"
          rows={subscriptions}
          pageInfo={{ hasNextPage: false }}
          toolbar={<Button onClick={() => setEditing({ row: null })}>Add subscription</Button>}
          columns={[
            { id: 'name', header: 'Name', cell: ({ row }) => row.original.name },
            { id: 'events', header: 'Events', cell: ({ row }) => eventLabels(row.original.events) },
            {
              id: 'partners',
              header: 'Partners',
              cell: ({ row }) => partnerSummary(row.original.partnerIds, partners),
            },
            {
              id: 'messageTypes',
              header: 'Message types',
              cell: ({ row }) => row.original.messageTypes?.join(', ') ?? 'Any message type',
            },
            {
              id: 'state',
              header: 'State',
              cell: ({ row }) => (
                <div className="flex flex-col">
                  <span>{row.original.active ? 'Active' : 'Inactive'}</span>
                  <span>{row.original.urlSet ? 'URL set' : 'No URL set'}</span>
                  {row.original.rotationEndsAt && (
                    <span>
                      Old secret signs until <Time value={row.original.rotationEndsAt} />
                    </span>
                  )}
                </div>
              ),
            },
            {
              id: 'actions',
              header: 'Actions',
              cell: ({ row }) => {
                const r = row.original;
                return (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="secondary"
                      aria-label={`Edit ${r.name}`}
                      onClick={() => setEditing({ row: r })}
                    >
                      Edit
                    </Button>
                    <Button
                      variant="secondary"
                      aria-label={`${r.urlSet ? 'Replace' : 'Set'} URL of ${r.name}`}
                      onClick={() => setUrlFor(r)}
                    >
                      {r.urlSet ? 'Replace URL' : 'Set URL'}
                    </Button>
                    <Button
                      variant="secondary"
                      aria-label={`Rotate secret of ${r.name}`}
                      onClick={() => rotate(r)}
                    >
                      Rotate secret
                    </Button>
                    <Button
                      variant="secondary"
                      aria-label={`Send test event to ${r.name}`}
                      onClick={() => sendTest(r)}
                    >
                      Send test event
                    </Button>
                    <Button
                      variant="secondary"
                      aria-label={`${r.active ? 'Deactivate' : 'Activate'} ${r.name}`}
                      onClick={() => setActive(r)}
                    >
                      {r.active ? 'Deactivate' : 'Activate'}
                    </Button>
                    <Button
                      variant="danger"
                      aria-label={`Delete ${r.name}`}
                      onClick={() => setDeleting(r)}
                    >
                      Delete
                    </Button>
                  </div>
                );
              },
            },
          ]}
        />
      </div>
      <WebhookDeliveryLog subscriptions={subscriptions} />
      <VerifySignatureHelp />
      {editing && (
        <SubscriptionDialog
          row={editing.row}
          partners={partners}
          messageTypes={messageTypes}
          onClose={() => setEditing(null)}
        />
      )}
      {urlFor && <UrlDialog row={urlFor} onClose={() => setUrlFor(null)} />}
      {deleting && <DeleteDialog row={deleting} onClose={() => setDeleting(null)} />}
      {secret && (
        <SecretDialog
          name={secret.name}
          secret={secret.value}
          title={`Signing secret of ${secret.name}`}
          onClose={() => setSecret(null)}
        />
      )}
    </div>
  );
}

function FieldError({ id, error }: { id: string; error: string | undefined }) {
  if (!error) return null;
  return (
    <p id={id} role="alert" className="text-xs text-danger">
      {error}
    </p>
  );
}

function CheckboxGroup({
  id,
  legend,
  error,
  children,
}: {
  id: string;
  legend: string;
  error: string | undefined;
  children: ReactNode;
}) {
  return (
    <fieldset
      className="flex flex-col gap-1 text-sm"
      aria-describedby={error ? `${id}-error` : undefined}
    >
      <legend className="mb-1">{legend}</legend>
      <div className="flex max-h-40 flex-col gap-1 overflow-y-auto">{children}</div>
      <FieldError id={`${id}-error`} error={error} />
    </fieldset>
  );
}

function Check({
  name,
  value,
  checked,
  children,
}: {
  name: string;
  value: string;
  checked: boolean;
  children: ReactNode;
}) {
  return (
    <label className="flex items-center gap-2">
      <input
        type="checkbox"
        name={name}
        value={value}
        defaultChecked={checked}
        className={focusRing}
      />
      {children}
    </label>
  );
}

/** Add or edit a subscription; a partner or message type the lists lack stays picked. */
function SubscriptionDialog({
  row,
  partners,
  messageTypes,
  onClose,
}: { row: WebhookRow | null; onClose(): void } & Choices) {
  const id = useId();
  const { send, done } = useConfigClient();
  const [errors, setErrors] = useState<FormUserError[]>([]);
  const known = new Set(partners.map((p) => p.id));
  const partnerChoices = [
    ...partners,
    ...(row?.partnerIds ?? [])
      .filter((p) => !known.has(p))
      .map((p) => ({ id: p, code: p, name: 'not in the partner list' })),
  ];
  const picked = row?.messageTypes ?? [];
  const typeChoices = [...new Set([...messageTypes, ...picked])];
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const input = formInput(new FormData(event.currentTarget), row?.id ?? null);
    const problems = inputErrors(input);
    setErrors(problems);
    if (problems.length > 0) return;
    try {
      const { upsertWebhookSubscription } = await send(UpsertWebhookSubscriptionMutation, {
        input,
      });
      setErrors(serverErrors(upsertWebhookSubscription.errors));
      if (upsertWebhookSubscription.errors.length === 0) {
        done();
        onClose();
      }
    } catch (error) {
      setErrors([failure(error, 'Saving')]);
    }
  };
  const fields = ['name', 'events', 'partnerIds', 'messageTypes'];
  const errorFor = (field: string) => errors.find((e) => e.field?.[0] === field)?.message;
  const other = errors.filter((e) => !fields.includes(String(e.field?.[0])));
  const nameError = errorFor('name');
  return (
    <ConfigDialog
      title={row ? `Edit ${row.name}` : 'Add webhook subscription'}
      description="Choose the document events to send. No partner or message type picked means all of them."
      open
      onOpenChange={onClose}
    >
      <form
        aria-label="Webhook subscription"
        onSubmit={submit}
        noValidate
        className="flex flex-col gap-3"
      >
        <Errors errors={other} />
        <div className="flex flex-col gap-1 text-sm">
          <label htmlFor={`${id}-name`}>Name</label>
          <Input
            id={`${id}-name`}
            name="name"
            defaultValue={row?.name ?? ''}
            autoComplete="off"
            aria-invalid={nameError ? true : undefined}
            aria-describedby={nameError ? `${id}-name-error` : undefined}
          />
          <FieldError id={`${id}-name-error`} error={nameError} />
        </div>
        <CheckboxGroup id={`${id}-events`} legend="Events" error={errorFor('events')}>
          {WEBHOOK_EVENTS.map((e) => (
            <Check
              key={e.value}
              name="events"
              value={e.value}
              checked={row?.events.includes(e.value) ?? false}
            >
              {e.label}
            </Check>
          ))}
        </CheckboxGroup>
        <CheckboxGroup id={`${id}-partners`} legend="Partners" error={errorFor('partnerIds')}>
          {partnerChoices.map((p) => (
            <Check
              key={p.id}
              name="partnerIds"
              value={p.id}
              checked={row?.partnerIds?.includes(p.id) ?? false}
            >
              {`${p.code} (${p.name})`}
            </Check>
          ))}
        </CheckboxGroup>
        <CheckboxGroup id={`${id}-types`} legend="Message types" error={errorFor('messageTypes')}>
          {typeChoices.map((t) => (
            <Check key={t} name="messageTypes" value={t} checked={picked.includes(t)}>
              {t}
            </Check>
          ))}
        </CheckboxGroup>
        <div className="flex flex-col gap-1 text-sm">
          <label htmlFor={`${id}-other`}>Other message types</label>
          <Input
            id={`${id}-other`}
            name="otherMessageTypes"
            autoComplete="off"
            aria-describedby={`${id}-other-hint`}
          />
          <p id={`${id}-other-hint`} className="text-xs text-fg-muted">
            Comma separated, for types without a grammar here.
          </p>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            name="includeTest"
            defaultChecked={row?.includeTest ?? false}
            className={focusRing}
          />
          Include test documents
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            name="active"
            defaultChecked={row?.active ?? true}
            className={focusRing}
          />
          Active
        </label>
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

/** REQ-SEC-003: the URL field is write-only: never filled, and cleared once sent. */
function UrlDialog({ row, onClose }: { row: WebhookRow; onClose(): void }) {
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
      const { setWebhookUrl } = await send(SetWebhookUrlMutation, { id: row.id, url });
      setErrors(setWebhookUrl.errors);
      if (setWebhookUrl.errors.length === 0) {
        done();
        onClose();
      }
    } catch (error) {
      setErrors([failure(error, 'Saving the URL')]);
    }
  };
  return (
    <ConfigDialog
      title={`Webhook URL of ${row.name}`}
      description={
        row.urlSet
          ? 'A URL is set. It is never shown; a new one replaces it.'
          : 'No URL is set yet. Once saved, it is never shown again.'
      }
      open
      onOpenChange={onClose}
    >
      <form aria-label="Webhook URL" onSubmit={submit} noValidate className="flex flex-col gap-3">
        <Errors errors={errors} />
        <div className="flex flex-col gap-1 text-sm">
          <label htmlFor={`${id}-url`}>New webhook URL</label>
          <Input id={`${id}-url`} name="url" type="password" autoComplete="off" />
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit">{row.urlSet ? 'Replace URL' : 'Set URL'}</Button>
        </div>
      </form>
    </ConfigDialog>
  );
}

function DeleteDialog({ row, onClose }: { row: WebhookRow; onClose(): void }) {
  const { send, done } = useConfigClient();
  const [errors, setErrors] = useState<FormUserError[]>([]);
  const [busy, setBusy] = useState(false);
  const remove = async () => {
    setBusy(true);
    try {
      const { deleteWebhookSubscription } = await send(DeleteWebhookSubscriptionMutation, {
        id: row.id,
      });
      setErrors(deleteWebhookSubscription.errors);
      if (deleteWebhookSubscription.errors.length === 0) {
        done();
        onClose();
      }
    } catch (error) {
      setErrors([failure(error, 'Deleting the subscription')]);
    } finally {
      setBusy(false);
    }
  };
  return (
    <ConfigDialog
      title={`Delete ${row.name}`}
      description="Deletes the subscription, its URL and its signing secrets. Events stop at once."
      open
      onOpenChange={onClose}
    >
      <Errors errors={errors} />
      <div className="flex gap-2">
        <Button variant="danger" onClick={remove} disabled={busy}>
          Delete subscription
        </Button>
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </ConfigDialog>
  );
}
