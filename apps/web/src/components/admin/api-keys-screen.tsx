'use client';
import { Button, cn, type FormUserError, focusRing, Input, RoleGate, Time } from '@spur/ui';
import { type FormEvent, useId, useState } from 'react';
import type { AdminApiKeysQuery } from '../../gql/graphql';
import { CreateApiKeyMutation, RevokeApiKeyMutation } from '../../lib/admin-documents';
import { ConfigDialog } from '../config/config-dialog';
import { useConfigClient } from '../config/use-config-client';
import { UrlDataTable } from '../url-data-table';

export type ApiKeyRow = AdminApiKeysQuery['apiKeys'][number];

/** Q-071: an API key's scopes are role names, none above the creator's own role. */
export const API_KEY_SCOPES = [
  { value: 'admin', label: 'Admin' },
  { value: 'developer', label: 'Developer' },
  { value: 'operator', label: 'Operator' },
  { value: 'viewer', label: 'Viewer' },
] as const;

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
        <li key={e.message}>{e.message}</li>
      ))}
    </ul>
  );
}

/** API keys (section 14 Users and keys): list, create with a once-shown secret, revoke. */
export function ApiKeysScreen({ keys }: { keys: ApiKeyRow[] }) {
  const [creating, setCreating] = useState(false);
  // REQ-SEC-005: the secret lives only in this state while its dialog is open, never in the
  // query cache, the URL or storage; closing the dialog drops it.
  const [secret, setSecret] = useState<{ name: string; value: string } | null>(null);
  const [revoking, setRevoking] = useState<ApiKeyRow | null>(null);
  return (
    <RoleGate capability="manageApiKeys">
      <div className="mt-4 flex flex-col gap-3">
        <UrlDataTable<ApiKeyRow>
          caption="API keys"
          rows={keys}
          pageInfo={{ hasNextPage: false }}
          toolbar={<Button onClick={() => setCreating(true)}>Create API key</Button>}
          columns={[
            { id: 'name', header: 'Name', cell: ({ row }) => row.original.name },
            {
              id: 'scopes',
              header: 'Scopes',
              cell: ({ row }) => row.original.scopes.join(', '),
            },
            {
              id: 'createdBy',
              header: 'Created by',
              cell: ({ row }) =>
                row.original.createdBy?.name ?? row.original.createdBy?.email ?? '—',
            },
            {
              id: 'lastUsedAt',
              header: 'Last used',
              cell: ({ row }) =>
                row.original.lastUsedAt ? <Time value={row.original.lastUsedAt} /> : 'Never',
            },
            {
              id: 'state',
              header: 'State',
              cell: ({ row }) =>
                row.original.revokedAt ? (
                  <span>
                    Revoked <Time value={row.original.revokedAt} />
                  </span>
                ) : (
                  'Active'
                ),
            },
            {
              id: 'actions',
              header: 'Actions',
              cell: ({ row }) =>
                row.original.revokedAt ? null : (
                  <Button
                    variant="danger"
                    aria-label={`Revoke ${row.original.name}`}
                    onClick={() => setRevoking(row.original)}
                  >
                    Revoke
                  </Button>
                ),
            },
          ]}
        />
        {creating && (
          <CreateKeyDialog
            onClose={() => setCreating(false)}
            onCreated={(name, value) => {
              setCreating(false);
              setSecret({ name, value });
            }}
          />
        )}
        {secret && (
          <SecretDialog name={secret.name} secret={secret.value} onClose={() => setSecret(null)} />
        )}
        {revoking && <RevokeDialog apiKey={revoking} onClose={() => setRevoking(null)} />}
      </div>
    </RoleGate>
  );
}

function CreateKeyDialog({
  onClose,
  onCreated,
}: {
  onClose(): void;
  onCreated(name: string, secret: string): void;
}) {
  const id = useId();
  const { send, done } = useConfigClient();
  const [errors, setErrors] = useState<FormUserError[]>([]);
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const name = String(data.get('name') ?? '').trim();
    const scopes = data.getAll('scopes').map(String);
    const problems: FormUserError[] = [];
    if (name === '')
      problems.push({ field: ['name'], code: 'CONFIG_INVALID', message: 'Enter a name' });
    if (scopes.length === 0) {
      problems.push({
        field: ['scopes'],
        code: 'CONFIG_INVALID',
        message: 'Choose at least one scope',
      });
    }
    setErrors(problems);
    if (problems.length > 0) return;
    setBusy(true);
    try {
      const { createApiKey } = await send(CreateApiKeyMutation, { name, scopes });
      setErrors(createApiKey.errors);
      if (createApiKey.errors.length === 0 && createApiKey.secret) {
        done();
        onCreated(createApiKey.apiKey?.name ?? name, createApiKey.secret);
      }
    } catch (error) {
      setErrors([failure(error, 'Creating the key')]);
    } finally {
      setBusy(false);
    }
  };
  const errorFor = (field: string) => errors.find((e) => e.field?.[0] === field)?.message;
  const other = errors.filter((e) => !['name', 'scopes'].includes(String(e.field?.[0])));
  const nameError = errorFor('name');
  const scopesError = errorFor('scopes');
  return (
    <ConfigDialog title="Create API key" open onOpenChange={onClose}>
      <form
        aria-label="Create API key"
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
            autoComplete="off"
            aria-invalid={nameError ? true : undefined}
            aria-describedby={nameError ? `${id}-name-error` : undefined}
          />
          {nameError && (
            <p id={`${id}-name-error`} role="alert" className="text-xs text-danger">
              {nameError}
            </p>
          )}
        </div>
        <fieldset
          className="flex flex-col gap-1 text-sm"
          aria-describedby={scopesError ? `${id}-scopes-error` : undefined}
        >
          <legend className="mb-1">Scopes</legend>
          {API_KEY_SCOPES.map((s) => (
            <label key={s.value} className="flex items-center gap-2">
              <input type="checkbox" name="scopes" value={s.value} className={focusRing} />
              {s.label}
            </label>
          ))}
          {scopesError && (
            <p id={`${id}-scopes-error`} role="alert" className="text-xs text-danger">
              {scopesError}
            </p>
          )}
        </fieldset>
        <div className="flex gap-2">
          <Button type="submit" disabled={busy}>
            Create key
          </Button>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
        </div>
      </form>
    </ConfigDialog>
  );
}

/** Shows a new secret once, with a copy control (REQ-SEC-005); `title` names what it is for. */
export function SecretDialog({
  name,
  secret,
  title = `API key ${name} created`,
  onClose,
}: {
  name: string;
  secret: string;
  title?: string;
  onClose(): void;
}) {
  const id = useId();
  const [copied, setCopied] = useState<string | null>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(secret);
      setCopied('Copied to the clipboard');
    } catch {
      setCopied('Copy failed; select the secret and copy it yourself');
    }
  };
  return (
    <ConfigDialog
      title={title}
      description="Copy the secret now. It will not be shown again."
      open
      onOpenChange={onClose}
    >
      <div className="flex flex-col gap-3">
        <p role="alert" className="text-sm font-medium text-danger">
          This is the only time the secret is shown. Store it somewhere safe before you close this
          dialog.
        </p>
        <label htmlFor={`${id}-secret`} className="text-sm">
          Secret
        </label>
        <input
          id={`${id}-secret`}
          readOnly
          value={secret}
          autoComplete="off"
          spellCheck={false}
          onFocus={(e) => e.currentTarget.select()}
          className={cn(
            'rounded-md border border-border bg-muted px-2 py-1 font-mono text-sm text-fg',
            focusRing,
          )}
        />
        <div className="flex items-center gap-2">
          <Button onClick={copy}>Copy secret</Button>
          <Button variant="secondary" onClick={onClose}>
            Done
          </Button>
          <span role="status" className="text-sm">
            {copied}
          </span>
        </div>
      </div>
    </ConfigDialog>
  );
}

function RevokeDialog({ apiKey, onClose }: { apiKey: ApiKeyRow; onClose(): void }) {
  const { send, done } = useConfigClient();
  const [errors, setErrors] = useState<FormUserError[]>([]);
  const [busy, setBusy] = useState(false);
  const revoke = async () => {
    setBusy(true);
    try {
      const { revokeApiKey } = await send(RevokeApiKeyMutation, { id: apiKey.id });
      setErrors(revokeApiKey.errors);
      if (revokeApiKey.errors.length === 0) {
        done();
        onClose();
      }
    } catch (error) {
      setErrors([failure(error, 'Revoking the key')]);
    } finally {
      setBusy(false);
    }
  };
  return (
    <ConfigDialog
      title={`Revoke API key ${apiKey.name}`}
      description="Requests with this key fail from now on. A revoked key cannot be restored."
      open
      onOpenChange={onClose}
    >
      <Errors errors={errors} />
      <div className="flex gap-2">
        <Button variant="danger" onClick={revoke} disabled={busy}>
          Revoke key
        </Button>
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </ConfigDialog>
  );
}
