'use client';
import { Button, RoleGate, Time } from '@spur/ui';
import type { ColumnDef } from '@tanstack/react-table';
import Link from 'next/link';
import { useState } from 'react';
import type { ArtifactFilter } from '../gql/graphql';
import { ArtifactDownloadQuery, ReprocessArtifactsMutation } from '../lib/monitoring-queries';
import { clientQuery } from './client-graphql';
import {
  ActionResult,
  type ArtifactRow,
  CHANNEL_COLUMN,
  describeRun,
  failedMessage,
  LoadError,
  TimeRangeSelect,
  useArtifactList,
} from './monitoring';
import { PARTNER_FILTER } from './partner-picker';
import { PayloadDialog } from './payload/payload-viewer';
import { useScoped, useTenant } from './providers';
import { UrlDataTable } from './url-data-table';

const BASE: Partial<ArtifactFilter> = { direction: 'IN', kind: 'FILE' };

export const INBOUND_FILTERS = [
  { id: 'filename', label: 'Filename' },
  { id: 'status', label: 'Status (e.g. ERROR)' },
  PARTNER_FILTER,
  { id: 'channelId', label: 'Channel id' },
];

/** Opens the artifact's presigned URL; fetched on click, since every call is audited. */
export async function downloadArtifact(tenant: string, id: string): Promise<void> {
  const data = await clientQuery(ArtifactDownloadQuery, tenant, { id });
  if (data.artifact) window.location.assign(data.artifact.downloadUrl);
}

/** Files received (section 14 Inbound): download and reprocess for operators, trace for all. */
export function InboundScreen() {
  const tenant = useTenant();
  const scoped = useScoped();
  const list = useArtifactList(BASE);
  const [result, setResult] = useState<string | null>(null);
  const [viewing, setViewing] = useState<ArtifactRow | null>(null);
  const reprocess = async (row: ArtifactRow) => {
    try {
      const data = await clientQuery(ReprocessArtifactsMutation, tenant, {
        ids: [row.id],
        scoped,
      });
      const errors = data.reprocessArtifacts.errors.map((e) => e.message).join('; ');
      setResult(errors || describeRun('Reprocess', data.reprocessArtifacts.run));
    } catch (error) {
      setResult(failedMessage('Reprocess', error));
      return;
    }
    await list.refetch();
  };
  const columns: ColumnDef<ArtifactRow>[] = [
    {
      id: 'createdAt',
      header: 'Received',
      cell: ({ row }) => <Time value={row.original.createdAt} />,
    },
    { id: 'filename', header: 'Filename', cell: ({ row }) => row.original.filename ?? '—' },
    { id: 'byteSize', header: 'Bytes', cell: ({ row }) => row.original.byteSize ?? '—' },
    // REQ-SEC-015, Q-1041: a scoped member cannot read channels.
    ...(scoped ? [] : [CHANNEL_COLUMN]),
    { id: 'stage', header: 'Stage', cell: ({ row }) => row.original.stage },
    { id: 'status', header: 'Status', cell: ({ row }) => row.original.status },
    {
      id: 'actions',
      header: 'Actions',
      cell: ({ row }) => {
        const name = row.original.filename ?? row.original.id;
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
            <RoleGate capability="downloadPayload">
              <Button
                variant="secondary"
                aria-label={`Download ${name}`}
                onClick={() => downloadArtifact(tenant, row.original.id)}
              >
                Download
              </Button>
            </RoleGate>
            <RoleGate capability="reprocess">
              <Button
                variant="secondary"
                aria-label={`Reprocess ${name}`}
                onClick={() => reprocess(row.original)}
              >
                Reprocess
              </Button>
            </RoleGate>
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
        caption="Inbound files"
        columns={columns}
        rows={list.rows}
        pageInfo={list.pageInfo}
        filters={INBOUND_FILTERS}
      />
      {viewing && (
        <PayloadDialog
          artifactId={viewing.id}
          name={viewing.filename ?? viewing.id}
          editype={viewing.editype}
          onClose={() => setViewing(null)}
        />
      )}
    </div>
  );
}
