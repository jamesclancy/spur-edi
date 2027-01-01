'use client';
import { Button, cn, focusRing, RoleGate, SchemaForm, secretFieldsSchema, useCan } from '@spur/ui';
import Link from 'next/link';
import { useId, useState } from 'react';
import type { ConfigChannelsQuery } from '../../gql/graphql';
import { type ChannelCopy, copyChannel } from '../../lib/config/copy';
import {
  SetChannelSecretMutation,
  TestChannelMutation,
  UpsertChannelMutation,
} from '../../lib/config-documents';
import { channelFormSchema, channelFormValues, formErrors } from '../../lib/config-forms';
import { configItemHref } from '../../lib/config-paths';
import type { ChannelFormSchema } from '../../lib/form-schemas';
import { channelHelp } from '../../lib/help-links';
import { HelpLink } from '../help-link';
import { useTenant } from '../providers';
import { UrlDataTable } from '../url-data-table';
import { ArchiveActions, ArchivedBadge, ShowArchivedToggle } from './archive-controls';
import { CloneAction } from './clone-action';
import { ConfigDialog } from './config-dialog';
import { useConfigClient } from './use-config-client';

export type ChannelRow = ConfigChannelsQuery['channels'][number];
type Direction = 'IN' | 'OUT';

export interface ChannelsScreenProps {
  channels: ChannelRow[];
  egressAddresses: string[];
  /** Generated settings and secret schemas, one per registered type and direction. */
  schemas: ChannelFormSchema[];
}

const schemaFor = (schemas: ChannelFormSchema[], type: string, direction: Direction) =>
  schemas.find((s) => s.type === type && s.direction === direction);

type Dialog =
  | { kind: 'edit'; channel: ChannelRow }
  | { kind: 'create' }
  | { kind: 'secret'; channel: ChannelRow }
  | null;

/** Channels by direction and type, with settings, secrets, tests and egress IPs (section 14). */
export function ChannelsScreen({ channels, egressAddresses, schemas }: ChannelsScreenProps) {
  const tenant = useTenant();
  const canEdit = useCan('editConfig');
  const [dialog, setDialog] = useState<Dialog>(null);
  // Test results live here, keyed by channel id, not in the row: the table re-creates its cells on
  // every render (a router.refresh() after a save, a dialog opening), which would drop row state
  // and lose a result the user is still waiting for.
  const [tests, setTests] = useState<Record<string, TestState>>({});
  const setTest = (id: string, state: TestState) => setTests((prev) => ({ ...prev, [id]: state }));
  const close = () => setDialog(null);
  const types = [...new Set(schemas.map((s) => s.type))];
  return (
    <>
      <h1 className="text-2xl font-semibold">Channels</h1>
      <UrlDataTable<ChannelRow>
        caption="Channels"
        rows={channels}
        pageInfo={{ hasNextPage: false }}
        filters={[
          {
            id: 'direction',
            label: 'Direction',
            options: [
              { value: 'IN', label: 'Inbound' },
              { value: 'OUT', label: 'Outbound' },
            ],
          },
          { id: 'type', label: 'Type', options: types.map((t) => ({ value: t, label: t })) },
        ]}
        toolbar={
          <>
            <RoleGate capability="editConfig">
              <Button onClick={() => setDialog({ kind: 'create' })}>New channel</Button>
            </RoleGate>
            <ShowArchivedToggle />
          </>
        }
        columns={[
          {
            id: 'code',
            header: 'Code',
            cell: ({ row }) => (
              <>
                <Link
                  className={cn('underline', focusRing)}
                  href={configItemHref(tenant, 'channel', row.original.id)}
                >
                  {row.original.code}
                </Link>
                <ArchivedBadge archivedAt={row.original.archivedAt} />
              </>
            ),
          },
          { accessorKey: 'name', header: 'Name', enableSorting: false },
          { accessorKey: 'direction', header: 'Direction', enableSorting: false },
          { accessorKey: 'type', header: 'Type', enableSorting: false },
          {
            id: 'active',
            header: 'Active',
            cell: ({ row }) => (row.original.active ? 'Active' : 'Inactive'),
          },
          {
            id: 'secret',
            header: 'Secret',
            cell: ({ row }) => (row.original.hasSecret ? 'Set' : 'Not set'),
          },
          {
            id: 'actions',
            header: 'Actions',
            cell: ({ row }) => {
              const channel = row.original;
              const hasSecrets =
                (schemaFor(schemas, channel.type, channel.direction)?.secretFields.length ?? 0) > 0;
              return (
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="secondary"
                    aria-label={`${canEdit ? 'Edit' : 'View'} ${channel.code}`}
                    onClick={() => setDialog({ kind: 'edit', channel })}
                  >
                    {canEdit ? 'Edit' : 'View'}
                  </Button>
                  {hasSecrets && (
                    <RoleGate capability="setChannelSecret">
                      <Button
                        variant="secondary"
                        aria-label={`Set secret for ${channel.code}`}
                        onClick={() => setDialog({ kind: 'secret', channel })}
                      >
                        Set secret
                      </Button>
                    </RoleGate>
                  )}
                  <RoleGate capability="editConfig">
                    <TestConnection
                      channel={channel}
                      state={tests[channel.id] ?? null}
                      onChange={(state) => setTest(channel.id, state)}
                    />
                  </RoleGate>
                  <ArchiveActions
                    kind="CHANNEL"
                    id={channel.id}
                    label={channel.code}
                    archivedAt={channel.archivedAt}
                  />
                </div>
              );
            },
          },
        ]}
      />
      <section aria-labelledby="egress-heading" className="mt-8">
        <h2 id="egress-heading" className="text-lg font-semibold">
          Egress IP addresses
        </h2>
        <p className="text-sm text-fg-muted">
          Partners can allow-list these fixed outbound addresses.
        </p>
        <ul className="mt-2 font-mono text-sm">
          {egressAddresses.map((ip) => (
            <li key={ip}>{ip}</li>
          ))}
        </ul>
      </section>
      {dialog?.kind === 'create' && <CreateChannel schemas={schemas} onClose={close} />}
      {dialog?.kind === 'edit' && (
        <ConfigDialog
          title={`${canEdit ? 'Edit' : 'View'} channel ${dialog.channel.code}`}
          open
          onOpenChange={close}
        >
          <ChannelForm
            schemas={schemas}
            type={dialog.channel.type}
            direction={dialog.channel.direction}
            channel={dialog.channel}
            onSaved={close}
          />
        </ConfigDialog>
      )}
      {dialog?.kind === 'secret' && (
        <SecretDialog channel={dialog.channel} schemas={schemas} onClose={close} />
      )}
    </>
  );
}

function CreateChannel({ schemas, onClose }: { schemas: ChannelFormSchema[]; onClose(): void }) {
  const id = useId();
  const [direction, setDirection] = useState<Direction>('IN');
  const types = schemas.filter((s) => s.direction === direction).map((s) => s.type);
  const [type, setType] = useState(types[0] ?? '');
  const current = types.includes(type) ? type : (types[0] ?? '');
  const select = 'rounded-md border border-border bg-surface px-2 py-1 text-sm text-fg';
  return (
    <ConfigDialog title="New channel" open onOpenChange={onClose}>
      <div className="mb-4 flex gap-4 text-sm">
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-direction`}>Direction</label>
          <select
            id={`${id}-direction`}
            className={select}
            value={direction}
            onChange={(e) => setDirection(e.currentTarget.value as Direction)}
          >
            <option value="IN">Inbound</option>
            <option value="OUT">Outbound</option>
          </select>
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-type`}>Type</label>
          <select
            id={`${id}-type`}
            className={select}
            value={current}
            onChange={(e) => setType(e.currentTarget.value)}
          >
            {types.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </div>
      </div>
      <ChannelForm
        key={`${current}:${direction}`}
        schemas={schemas}
        type={current}
        direction={direction}
        onSaved={onClose}
      />
    </ConfigDialog>
  );
}

/**
 * Warnings keyed on the channel type, shown above its form (CR-038 open point 3). Keyed on the
 * type, so no form code is written per field.
 */
const CHANNEL_TYPE_WARNINGS: Readonly<Record<string, string>> = {
  ftp: 'Plain FTP is not encrypted: the connection, credentials included, can be read on the network. Use ftps or sftp where the partner supports it.',
};

function ChannelForm({
  schemas,
  type,
  direction,
  channel,
  copy,
  onSaved,
}: {
  schemas: ChannelFormSchema[];
  type: string;
  direction: Direction;
  channel?: ChannelRow;
  /** A clone's starting values (WP-827); saving creates a new channel. */
  copy?: ChannelCopy;
  onSaved?: (id?: string) => void;
}) {
  const canEdit = useCan('editConfig');
  const { send, done } = useConfigClient();
  const generated = schemaFor(schemas, type, direction);
  // A stored type that no registered adapter knows still gets a form: settings as JSON.
  const schema = channelFormSchema(generated?.settings ?? { type: 'object' }, direction);
  const warning = Object.hasOwn(CHANNEL_TYPE_WARNINGS, type)
    ? CHANNEL_TYPE_WARNINGS[type]
    : undefined;
  return (
    <>
      {/* WP-910 AC3: follows the selected type and direction to its reference (REQ-WEB-009). */}
      <p className="mb-2">
        <HelpLink
          target={channelHelp(type, direction, generated !== undefined)}
          text="Settings reference"
        />
      </p>
      {warning === undefined ? null : (
        <p role="note" className="mb-4 rounded-md border border-border px-3 py-2 text-sm">
          {warning}
        </p>
      )}
      <SchemaForm
        schema={schema}
        label={channel ? `Channel ${channel.code}` : `New ${type} channel`}
        value={channel ? channelFormValues(channel) : copy ? channelFormValues(copy) : undefined}
        readOnly={!canEdit}
        onSubmit={async (values) => {
          const result = await send(UpsertChannelMutation, {
            input: {
              ...(values as { code: string; name: string }),
              settings: values.settings ?? {},
              id: channel?.id,
              type,
              direction,
            },
          });
          const errors = formErrors(result.upsertChannel.errors);
          if (errors.length === 0) {
            done();
            onSaved?.(result.upsertChannel.channel?.id);
          }
          return errors;
        }}
      />
    </>
  );
}

/** The channel item page (Q-140): the dialog's form; read-only below Developer. */
export function ChannelItem({
  channel,
  schemas,
}: {
  channel: ChannelRow;
  schemas: ChannelFormSchema[];
}) {
  const kind = `${channel.direction === 'IN' ? 'Inbound' : 'Outbound'} ${channel.type} channel`;
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">
        Channel {channel.code}
        <ArchivedBadge archivedAt={channel.archivedAt} />
      </h1>
      <p className="text-sm text-fg-muted">{kind}</p>
      <div className="flex flex-wrap items-center gap-2">
        <ArchiveActions
          kind="CHANNEL"
          id={channel.id}
          label={channel.code}
          archivedAt={channel.archivedAt}
        />
        <CloneAction
          kind="channel"
          code={channel.code}
          archived={channel.archivedAt != null}
          description={`${kind}. Code, name, host, user and paths are left for you to enter. No secret is copied: an Admin sets it after saving (REQ-CH-004).`}
        >
          {(onCreated) => (
            <ChannelForm
              schemas={schemas}
              type={channel.type}
              direction={channel.direction}
              copy={copyChannel(channel, schemaFor(schemas, channel.type, channel.direction))}
              onSaved={onCreated}
            />
          )}
        </CloneAction>
      </div>
      <ChannelForm
        schemas={schemas}
        type={channel.type}
        direction={channel.direction}
        channel={channel}
      />
    </div>
  );
}

/** Admin only (REQ-CH-004): the secret goes to `setChannelSecret`, never to `upsertChannel`. */
function SecretDialog({
  channel,
  schemas,
  onClose,
}: {
  channel: ChannelRow;
  schemas: ChannelFormSchema[];
  onClose(): void;
}) {
  const { send, done } = useConfigClient();
  const fields = schemaFor(schemas, channel.type, channel.direction)?.secretFields ?? [];
  return (
    <ConfigDialog
      title={`Set secret for ${channel.code}`}
      description={`${channel.hasSecret ? 'A secret is stored. ' : ''}Saving replaces the whole secret. Stored values are never shown.`}
      open
      onOpenChange={onClose}
    >
      <SchemaForm
        schema={secretFieldsSchema(fields)}
        label={`Secret for ${channel.code}`}
        submitLabel="Set secret"
        onSubmit={async (secret) => {
          const result = await send(SetChannelSecretMutation, { channelId: channel.id, secret });
          const errors = formErrors(result.setChannelSecret.errors, 'secret');
          if (errors.length === 0) {
            done();
            onClose();
          }
          return errors;
        }}
      />
    </ConfigDialog>
  );
}

type TestResult = {
  ok: boolean;
  latencyMs: number | null;
  errorCode: string | null;
  message: string | null;
};

type TestState = TestResult | 'running';

/**
 * `testChannel` (REQ-CH-005): latency on success, the typed error code and message otherwise. The
 * state is owned by the screen so a re-render of the row cannot erase it.
 */
function TestConnection({
  channel,
  state,
  onChange: setState,
}: {
  channel: ChannelRow;
  state: TestState | null;
  onChange(state: TestState): void;
}) {
  const { send } = useConfigClient();
  return (
    <span className="inline-flex items-center gap-2">
      <Button
        variant="secondary"
        disabled={state === 'running'}
        aria-label={`Test connection for ${channel.code}`}
        onClick={async () => {
          setState('running');
          try {
            setState((await send(TestChannelMutation, { id: channel.id })).testChannel);
          } catch (error) {
            setState({
              ok: false,
              latencyMs: null,
              errorCode: 'INTERNAL',
              message: error instanceof Error ? error.message : 'Request failed',
            });
          }
        }}
      >
        Test connection
      </Button>
      <span role="status" className="text-sm">
        {state === 'running' && 'Testing…'}
        {state !== null && state !== 'running' && state.ok && (
          <>Connected{state.latencyMs !== null ? ` in ${state.latencyMs} ms` : ''}</>
        )}
        {state !== null && state !== 'running' && !state.ok && (
          <span className="text-danger">
            {state.errorCode}: {state.message}
          </span>
        )}
      </span>
    </span>
  );
}
