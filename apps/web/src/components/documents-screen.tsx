'use client';
import {
  Button,
  RoleGate,
  TabsContent,
  TabsList,
  TabsRoot,
  TabsTrigger,
  Time,
  useCan,
} from '@spur/ui';
import { useQuery } from '@tanstack/react-query';
import type { ColumnDef } from '@tanstack/react-table';
import Link from 'next/link';
import { useState } from 'react';
import type { ArtifactFilter } from '../gql/graphql';
import { errorsById } from '../lib/error-links';
import { DiscardArtifactsMutation, RetryArtifactsMutation } from '../lib/monitoring-queries';
import { DocumentDetailQuery } from '../lib/run-queries';
import { clientQuery } from './client-graphql';
import { DiscardDialog } from './errors-screen';
import { downloadArtifact } from './inbound-screen';
import {
  ActionResult,
  ARTIFACT_STATUS_OPTIONS,
  type ArtifactRow,
  describeRun,
  failedMessage,
  LoadError,
  optionsOf,
  TimeRangeSelect,
  useArtifactList,
} from './monitoring';
import { PARTNER_FILTER } from './partner-picker';
import { PayloadViewer } from './payload/payload-viewer';
import { useScoped, useTenant } from './providers';
import { UrlDataTable } from './url-data-table';

const BASE: Partial<ArtifactFilter> = { kind: 'DOCUMENT' };

export const DOCUMENT_FILTERS = [
  { id: 'status', label: 'Status', options: ARTIFACT_STATUS_OPTIONS },
  { id: 'stage', label: 'Stage', options: optionsOf(['PARSED', 'TRANSLATED']) },
  { id: 'messageType', label: 'Message type' },
  { id: 'businessRef', label: 'Business reference' },
  PARTNER_FILTER,
];

const nameOf = (r: Pick<ArtifactRow, 'id' | 'businessRef' | 'messageType'>) =>
  [r.messageType, r.businessRef].filter(Boolean).join(' ') || r.id;

/** Parsed and translated documents (section 14 Documents): details, retry and discard. */
export function DocumentsScreen() {
  const tenant = useTenant();
  const scoped = useScoped();
  const list = useArtifactList(BASE);
  const [result, setResult] = useState<string | null>(null);
  const [open, setOpen] = useState<ArtifactRow | null>(null);
  const [discarding, setDiscarding] = useState<ArtifactRow | null>(null);
  const report = (text: string, errors: Map<string, string>) => {
    setResult([text, ...errors.values()].filter(Boolean).join('. '));
    void list.refetch();
  };
  const retry = async (row: ArtifactRow) => {
    try {
      const { retryArtifacts: p } = await clientQuery(RetryArtifactsMutation, tenant, {
        ids: [row.id],
        scoped,
      });
      report(describeRun('Retry', p.run), errorsById([row.id], p.errors));
    } catch (error) {
      setResult(failedMessage('Retry', error));
    }
  };
  const discard = async (reason: string) => {
    const row = discarding;
    if (!row) return;
    try {
      const { discardArtifacts: p } = await clientQuery(DiscardArtifactsMutation, tenant, {
        ids: [row.id],
        reason,
      });
      setDiscarding(null);
      report(`Discarded ${p.affected} of 1`, errorsById([row.id], p.errors));
    } catch (error) {
      setDiscarding(null);
      setResult(failedMessage('Discard', error));
    }
  };
  const columns: ColumnDef<ArtifactRow>[] = [
    {
      id: 'createdAt',
      header: 'Created',
      cell: ({ row }) => <Time value={row.original.createdAt} />,
    },
    { id: 'direction', header: 'Direction', cell: ({ row }) => row.original.direction },
    {
      id: 'messageType',
      header: 'Message type',
      cell: ({ row }) => row.original.messageType ?? '—',
    },
    { id: 'businessRef', header: 'Reference', cell: ({ row }) => row.original.businessRef ?? '—' },
    {
      id: 'partner',
      header: 'Partner',
      cell: ({ row }) => (row.original.fromPartner ?? row.original.toPartner)?.code ?? '—',
    },
    { id: 'stage', header: 'Stage', cell: ({ row }) => row.original.stage },
    { id: 'status', header: 'Status', cell: ({ row }) => row.original.status },
    {
      id: 'actions',
      header: 'Actions',
      cell: ({ row }) => {
        const name = nameOf(row.original);
        return (
          <div className="flex flex-wrap gap-2">
            <Button
              variant="secondary"
              aria-label={`Details for ${name}`}
              aria-pressed={open?.id === row.original.id}
              onClick={() => setOpen(row.original)}
            >
              Details
            </Button>
            <RoleGate capability="retry">
              <Button
                variant="secondary"
                aria-label={`Retry ${name}`}
                onClick={() => retry(row.original)}
              >
                Retry
              </Button>
            </RoleGate>
            <RoleGate capability="discard">
              <Button
                variant="danger"
                aria-label={`Discard ${name}`}
                onClick={() => setDiscarding(row.original)}
              >
                Discard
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
        caption="Documents"
        columns={columns}
        rows={list.rows}
        pageInfo={list.pageInfo}
        filters={DOCUMENT_FILTERS}
      />
      {open && <DocumentDetail row={open} onClose={() => setOpen(null)} />}
      <DiscardDialog
        open={discarding !== null}
        count={1}
        onOpenChange={(o) => {
          if (!o) setDiscarding(null);
        }}
        onConfirm={discard}
      />
    </div>
  );
}

/** Tree (operator), Raw (operator) and Output views of one document. */
function DocumentDetail({ row, onClose }: { row: ArtifactRow; onClose: () => void }) {
  const tenant = useTenant();
  const withTree = useCan('viewTree');
  const detail = useQuery({
    queryKey: ['DocumentDetail', tenant, row.id, withTree],
    queryFn: () => clientQuery(DocumentDetailQuery, tenant, { id: row.id, withTree }),
  });
  const artifact = detail.data?.artifact;
  const children = artifact?.children ?? [];
  return (
    <section aria-label="Document details" className="rounded-md border border-border p-3">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold">{nameOf(row)}</h2>
        <Button variant="secondary" onClick={onClose}>
          Close details
        </Button>
      </div>
      <LoadError error={detail.error} />
      <TabsRoot defaultValue="output">
        <TabsList aria-label="Document views">
          <TabsTrigger value="output">Output</TabsTrigger>
          {withTree && <TabsTrigger value="tree">Tree</TabsTrigger>}
          <RoleGate capability="downloadPayload">
            <TabsTrigger value="raw">Raw</TabsTrigger>
          </RoleGate>
        </TabsList>
        <TabsContent value="output" className="pt-2 text-sm">
          {children.length === 0 ? (
            <p>{detail.isPending ? 'Loading…' : 'No translated output.'}</p>
          ) : (
            <ul className="flex flex-col gap-1">
              {children.map((c) => (
                <li key={c.id} className="flex flex-wrap gap-2">
                  <Time value={c.createdAt} />
                  <span>
                    {c.kind} {c.direction} {c.messageType ?? ''} {c.filename ?? c.businessRef ?? ''}
                  </span>
                  <span>
                    {c.stage} {c.status}
                  </span>
                  <Link className="underline" href={`/t/${tenant}/trace/${c.id}`}>
                    Trace
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </TabsContent>
        {withTree && (
          <TabsContent value="tree" className="mt-2 max-h-96 overflow-auto rounded bg-surface">
            <pre className="p-2 text-xs">
              {!detail.data
                ? 'Loading…'
                : artifact?.tree == null
                  ? 'No tree.'
                  : JSON.stringify(artifact.tree, null, 2)}
            </pre>
          </TabsContent>
        )}
        <RoleGate capability="downloadPayload">
          <TabsContent value="raw" className="flex flex-col gap-2 pt-2">
            <div>
              <Button variant="secondary" onClick={() => downloadArtifact(tenant, row.id)}>
                Download raw bytes
              </Button>
            </div>
            <PayloadViewer
              artifactId={row.id}
              name={nameOf(row)}
              editype={artifact?.editype ?? row.editype}
              isDocument
            />
          </TabsContent>
        </RoleGate>
      </TabsRoot>
    </section>
  );
}
