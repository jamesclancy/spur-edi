'use client';
import {
  Button,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogRoot,
  DialogTitle,
  focusRing,
  RoleGate,
  Time,
} from '@spur/ui';
import { useQuery } from '@tanstack/react-query';
import type { ColumnDef } from '@tanstack/react-table';
import Link from 'next/link';
import { type FormEvent, useId, useState } from 'react';
import type { ArtifactFilter } from '../gql/graphql';
import { OutboundChannelsQuery, ResendArtifactsMutation } from '../lib/run-queries';
import { clientQuery } from './client-graphql';
import {
  ActionResult,
  ARTIFACT_STATUS_OPTIONS,
  type ArtifactRow,
  CHANNEL_COLUMN,
  describeRun,
  failedMessage,
  LoadError,
  optionsOf,
  TimeRangeSelect,
  useArtifactList,
} from './monitoring';
import { PARTNER_FILTER } from './partner-picker';
import { PayloadDialog } from './payload/payload-viewer';
import { useScoped, useTenant } from './providers';
import { UrlDataTable } from './url-data-table';

const BASE: Partial<ArtifactFilter> = { direction: 'OUT', kind: 'FILE' };

export const OUTBOUND_FILTERS = [
  { id: 'filename', label: 'Filename' },
  { id: 'status', label: 'Status', options: ARTIFACT_STATUS_OPTIONS },
  { id: 'stage', label: 'Stage', options: optionsOf(['ENVELOPED', 'SENT']) },
  {
    id: 'ackState',
    label: 'Ack state',
    options: optionsOf(['NONE', 'EXPECTED', 'ACCEPTED', 'PARTIAL', 'REJECTED', 'OVERDUE']),
  },
  PARTNER_FILTER,
  { id: 'channelId', label: 'Channel id' },
];

const nameOf = (r: ArtifactRow) => r.filename ?? r.controlRef ?? r.id;

/** Files sent and their acknowledgement state (section 14 Outbound): resend for operators. */
export function OutboundScreen() {
  const tenant = useTenant();
  const scoped = useScoped();
  const list = useArtifactList(BASE);
  const [result, setResult] = useState<string | null>(null);
  const [moving, setMoving] = useState<ArtifactRow | null>(null);
  const [viewing, setViewing] = useState<ArtifactRow | null>(null);
  const resend = async (row: ArtifactRow, channelId?: string) => {
    try {
      const { resendArtifacts: p } = await clientQuery(ResendArtifactsMutation, tenant, {
        ids: [row.id],
        channelId: channelId ?? null,
        scoped,
      });
      const errors = p.errors.map((e) => e.message).join('; ');
      setResult(errors || describeRun('Resend', p.run));
    } catch (error) {
      setResult(failedMessage('Resend', error));
    }
    setMoving(null);
    void list.refetch();
  };
  const columns: ColumnDef<ArtifactRow>[] = [
    {
      id: 'createdAt',
      header: 'Created',
      cell: ({ row }) => <Time value={row.original.createdAt} />,
    },
    { id: 'filename', header: 'Filename', cell: ({ row }) => row.original.filename ?? '—' },
    { id: 'partner', header: 'Partner', cell: ({ row }) => row.original.toPartner?.code ?? '—' },
    // REQ-SEC-015, Q-1041: a scoped member cannot read channels.
    ...(scoped ? [] : [CHANNEL_COLUMN]),
    { id: 'stage', header: 'Stage', cell: ({ row }) => row.original.stage },
    { id: 'status', header: 'Status', cell: ({ row }) => row.original.status },
    { id: 'ackState', header: 'Ack state', cell: ({ row }) => row.original.ackState },
    {
      id: 'ackDueAt',
      header: 'Ack due',
      cell: ({ row }) => (row.original.ackDueAt ? <Time value={row.original.ackDueAt} /> : '—'),
    },
    {
      id: 'actions',
      header: 'Actions',
      cell: ({ row }) => {
        const name = nameOf(row.original);
        return (
          <div className="flex flex-wrap gap-2">
            <RoleGate capability="downloadPayload">
              <Button
                variant="secondary"
                aria-label={`View ${name}`}
                onClick={() => setViewing(row.original)}
              >
                View
              </Button>
            </RoleGate>
            <RoleGate capability="resend">
              <Button
                variant="secondary"
                aria-label={`Resend ${name}`}
                onClick={() => resend(row.original)}
              >
                Resend
              </Button>
            </RoleGate>
            {/* Q-1036: a scoped member resends through the file's own channel only. */}
            {!scoped && (
              <RoleGate capability="resend">
                <Button
                  variant="secondary"
                  // SC 2.5.3 Label in Name: the name starts with the visible text.
                  aria-label={`Resend to… another channel: ${name}`}
                  onClick={() => setMoving(row.original)}
                >
                  Resend to…
                </Button>
              </RoleGate>
            )}
            <Link
              className="self-center underline"
              href={`/t/${tenant}/trace/${row.original.id}`}
              aria-label={`Open trace for ${name}`}
            >
              Trace
            </Link>
          </div>
        );
      },
    },
  ];
  return (
    <div className="mt-4 flex flex-col gap-3">
      <TimeRangeSelect />
      <ActionResult text={result} />
      <LoadError error={list.error} />
      <UrlDataTable
        caption="Outbound files"
        columns={columns}
        rows={list.rows}
        pageInfo={list.pageInfo}
        filters={OUTBOUND_FILTERS}
      />
      {viewing && (
        <PayloadDialog
          artifactId={viewing.id}
          name={nameOf(viewing)}
          editype={viewing.editype}
          onClose={() => setViewing(null)}
        />
      )}
      {moving && (
        <ResendDialog
          name={nameOf(moving)}
          currentChannelId={moving.channel?.id ?? null}
          onClose={() => setMoving(null)}
          onConfirm={(channelId) => resend(moving, channelId)}
        />
      )}
    </div>
  );
}

/** Picks another outbound channel from `channels(direction: OUT)` for `resendArtifacts`. */
export function ResendDialog(props: {
  name: string;
  /** The channel the file went out on; resending "to another channel" leaves it out. */
  currentChannelId: string | null;
  onClose: () => void;
  onConfirm: (channelId: string) => Promise<void>;
}) {
  const tenant = useTenant();
  const id = useId();
  const [channelId, setChannelId] = useState('');
  const channels = useQuery({
    queryKey: ['OutboundChannels', tenant],
    queryFn: () => clientQuery(OutboundChannelsQuery, tenant),
  });
  const outbound = (channels.data?.channels ?? []).filter(
    (c) => c.direction === 'OUT' && c.id !== props.currentChannelId,
  );
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (channelId) void props.onConfirm(channelId);
  };
  return (
    <DialogRoot open onOpenChange={(open) => !open && props.onClose()}>
      <DialogContent>
        <DialogTitle className="text-lg font-semibold">Resend {props.name}</DialogTitle>
        <DialogDescription className="mb-3 text-sm text-fg-muted">
          Send the file again through another outbound channel.
        </DialogDescription>
        <form onSubmit={submit} className="flex flex-col gap-3">
          <label htmlFor={id} className="text-sm">
            Channel
          </label>
          <select
            id={id}
            required
            value={channelId}
            onChange={(e) => setChannelId(e.target.value)}
            className={`rounded-md border border-border bg-surface px-2 py-1 text-sm ${focusRing}`}
          >
            <option value="">Choose a channel</option>
            {outbound.map((c) => (
              <option key={c.id} value={c.id}>
                {c.code} · {c.name}
              </option>
            ))}
          </select>
          <LoadError error={channels.error} />
          <div className="flex justify-end gap-2">
            <DialogClose asChild>
              <Button variant="secondary">Cancel</Button>
            </DialogClose>
            <Button type="submit" disabled={channelId === ''}>
              Resend
            </Button>
          </div>
        </form>
      </DialogContent>
    </DialogRoot>
  );
}
