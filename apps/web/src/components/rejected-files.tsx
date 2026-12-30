'use client';
import { Button, focusRing, RoleGate, Time, useCan } from '@spur/ui';
import type { ColumnDef } from '@tanstack/react-table';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useId, useState } from 'react';
import type { ArtifactFilter } from '../gql/graphql';
import { errorsById } from '../lib/error-links';
import { ResendArtifactsMutation } from '../lib/run-queries';
import { clientQuery } from './client-graphql';
import { codeOf, ERRORS_FILTERS, type GroupBy, GroupLinks, groupRows } from './error-groups';
import {
  ActionResult,
  type ArtifactRow,
  CHANNEL_COLUMN,
  describeRun,
  failedMessage,
  LoadError,
  useArtifactList,
} from './monitoring';
import { ResendDialog } from './outbound-screen';
import { useScoped, useTenant } from './providers';
import { UrlDataTable } from './url-data-table';

/** Sent files whose latest acknowledgement rejected them (Q-258 point 2, CR-034, Q-290). */
export const REJECTED_BASE: Partial<ArtifactFilter> = {
  kind: 'FILE',
  direction: 'OUT',
  ackState: ['REJECTED'],
};
/** The section's own filters and cursor live under this URL prefix (REQ-WEB-005). */
export const REJECTED_PREFIX = 'rejected.';

const partnerOf = (r: ArtifactRow) => r.toPartner ?? null;
const nameOf = (r: ArtifactRow) => r.filename ?? r.controlRef ?? r.id;

/**
 * "Rejected by partner" on the Errors screen (REQ-ACK-003, WP-507b). A rejected file stays `ok`
 * at stage `sent`, so retry and discard do not apply; resend is its only action (Q-290). It
 * leaves the list when a later acknowledgement replaces the result (CR-034 decision 1).
 */
export function RejectedSection({ groupBy }: { groupBy: GroupBy }) {
  const tenant = useTenant();
  const scoped = useScoped();
  const headingId = useId();
  const params = useSearchParams();
  const canResend = useCan('resend');
  const list = useArtifactList(REJECTED_BASE, REJECTED_PREFIX);
  const code = params.get(`${REJECTED_PREFIX}code`);
  const { rows, groups } = groupRows(list.rows, groupBy, code, partnerOf);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [rowErrors, setRowErrors] = useState<Map<string, string>>(new Map());
  const [result, setResult] = useState<string | null>(null);
  const [moving, setMoving] = useState(false);
  const chosen = rows.filter((r) => selected.has(r.id));
  const ids = chosen.map((r) => r.id);
  const channels = new Set(chosen.map((r) => r.channel?.id ?? null));
  const toggle = (id: string, on: boolean) =>
    setSelected((s) => {
      const next = new Set(s);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  const resend = async (channelId: string | null) => {
    try {
      const { resendArtifacts: p } = await clientQuery(ResendArtifactsMutation, tenant, {
        ids,
        channelId,
        scoped,
      });
      const errors = errorsById(ids, p.errors);
      setResult([describeRun('Resend', p.run), errors.get('')].filter(Boolean).join('. '));
      setRowErrors(errors);
      setSelected(new Set());
    } catch (error) {
      setResult(failedMessage('Resend', error));
    }
    setMoving(false);
    void list.refetch();
  };
  const columns: ColumnDef<ArtifactRow>[] = [
    ...(canResend
      ? [
          {
            id: 'select',
            header: () => (
              <input
                type="checkbox"
                aria-label="Select all rejected files on this page"
                className={focusRing}
                checked={rows.length > 0 && ids.length === rows.length}
                onChange={(e) =>
                  setSelected(new Set(e.target.checked ? rows.map((r) => r.id) : []))
                }
              />
            ),
            cell: ({ row }) => (
              <input
                type="checkbox"
                aria-label={`Select ${nameOf(row.original)}`}
                className={focusRing}
                checked={selected.has(row.original.id)}
                onChange={(e) => toggle(row.original.id, e.target.checked)}
              />
            ),
          } satisfies ColumnDef<ArtifactRow>,
        ]
      : []),
    { id: 'createdAt', header: 'When', cell: ({ row }) => <Time value={row.original.createdAt} /> },
    { id: 'code', header: 'Error code', cell: ({ row }) => codeOf(row.original) },
    { id: 'message', header: 'Message', cell: ({ row }) => row.original.error?.message ?? '—' },
    { id: 'partner', header: 'Partner', cell: ({ row }) => partnerOf(row.original)?.code ?? '—' },
    { id: 'what', header: 'File', cell: ({ row }) => nameOf(row.original) },
    // REQ-SEC-015, Q-1041: a scoped member cannot read channels.
    ...(scoped ? [] : [CHANNEL_COLUMN]),
    {
      id: 'links',
      header: 'Open',
      cell: ({ row }) => (
        <Link
          className="underline"
          href={`/t/${tenant}/trace/${row.original.id}`}
          aria-label={`Open trace for ${nameOf(row.original)}`}
        >
          Trace
        </Link>
      ),
    },
    {
      id: 'result',
      header: 'Action result',
      cell: ({ row }) => {
        const message = rowErrors.get(row.original.id);
        return message ? <span className="text-danger">{message}</span> : null;
      },
    },
  ];
  return (
    <section aria-labelledby={headingId} className="mt-6 flex flex-col gap-3">
      <h2 id={headingId} className="text-lg font-semibold">
        Rejected by partner
      </h2>
      <p className="text-sm text-fg-muted">
        Files a partner&apos;s acknowledgement rejected. They leave this list when a later
        acknowledgement accepts them.
      </p>
      <GroupLinks
        label="Rejected groups on this page"
        params={params}
        groupBy={groupBy}
        groups={groups}
        code={code}
        prefix={REJECTED_PREFIX}
      />
      <div className="flex gap-2">
        <RoleGate capability="resend">
          <Button disabled={ids.length === 0} onClick={() => resend(null)}>
            Resend selected ({ids.length})
          </Button>
        </RoleGate>
        {/* Q-1036: a scoped member resends through the file's own channel only. */}
        {!scoped && (
          <RoleGate capability="resend">
            <Button variant="secondary" disabled={ids.length === 0} onClick={() => setMoving(true)}>
              Resend selected to another channel
            </Button>
          </RoleGate>
        )}
      </div>
      <ActionResult text={result} />
      <LoadError error={list.error} />
      <UrlDataTable
        caption="Rejected by partner"
        columns={columns}
        rows={rows}
        pageInfo={list.pageInfo}
        filters={ERRORS_FILTERS}
        prefix={REJECTED_PREFIX}
      />
      {moving && (
        <ResendDialog
          name={ids.length === 1 ? nameOf(chosen[0] as ArtifactRow) : `${ids.length} files`}
          currentChannelId={channels.size === 1 ? ([...channels][0] ?? null) : null}
          onClose={() => setMoving(false)}
          onConfirm={resend}
        />
      )}
    </section>
  );
}
