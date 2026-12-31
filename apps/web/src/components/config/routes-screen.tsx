'use client';
import { Button, cn, focusRing, RoleGate, SchemaForm, useCan } from '@spur/ui';
import { useMutation } from '@tanstack/react-query';
import Link from 'next/link';
import { type FormEvent, useId, useState } from 'react';
import type { DryRunRouteMutation as DryRunResult } from '../../gql/graphql';
import { archivedLegCount, copyRoute, type RouteCopy } from '../../lib/config/copy';
import { formErrors } from '../../lib/config-forms';
import { configItemHref } from '../../lib/config-paths';
import {
  CreateConfigUploadMutation,
  DryRunRouteMutation,
  UpsertRouteMutation,
} from '../../lib/routing-documents';
import {
  mergePolicyText,
  type RouteRow,
  type RoutingChoices,
  routeFormSchema,
  routeFormValues,
  routeInput,
  routeSchedule,
  withRouteReferences,
} from '../../lib/routing-forms';
import { stageUpload } from '../../lib/uploads';
import { useTenant } from '../providers';
import { UrlDataTable } from '../url-data-table';
import { ArchiveActions, ArchivedBadge, ShowArchivedToggle } from './archive-controls';
import { CloneAction } from './clone-action';
import { ConfigDialog } from './config-dialog';
import { useConfigClient } from './use-config-client';

export interface RoutesScreenProps {
  routes: RouteRow[];
  choices: RoutingChoices;
}

type Dialog = { kind: 'route'; route?: RouteRow } | { kind: 'dryRun'; route: RouteRow } | null;

/** Routes with inbound and outbound legs, merge policy, schedule and dry run (section 14). */
export function RoutesScreen({ routes, choices }: RoutesScreenProps) {
  const tenant = useTenant();
  const canEdit = useCan('editConfig');
  const [dialog, setDialog] = useState<Dialog>(null);
  const close = () => setDialog(null);
  return (
    <>
      <h1 className="text-2xl font-semibold">Routes</h1>
      <UrlDataTable<RouteRow>
        caption="Routes"
        rows={routes}
        pageInfo={{ hasNextPage: false }}
        filters={[
          { id: 'search', label: 'Search' },
          {
            id: 'active',
            label: 'Active',
            options: [
              { value: 'true', label: 'Active' },
              { value: 'false', label: 'Inactive' },
            ],
          },
        ]}
        toolbar={
          <>
            <RoleGate capability="editConfig">
              <Button onClick={() => setDialog({ kind: 'route' })}>New route</Button>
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
                  href={configItemHref(tenant, 'route', row.original.id)}
                >
                  {row.original.code}
                </Link>
                <ArchivedBadge archivedAt={row.original.archivedAt} />
              </>
            ),
          },
          { accessorKey: 'name', header: 'Name', enableSorting: false },
          { accessorKey: 'mode', header: 'Mode', enableSorting: false },
          {
            id: 'inbound',
            header: 'Inbound',
            cell: ({ row }) => row.original.inbound.map((l) => l.channel.code).join(', '),
          },
          {
            id: 'outbound',
            header: 'Outbound',
            cell: ({ row }) =>
              row.original.outbound
                .map((l) => `${l.channel.code} (${mergePolicyText(l.mergePolicy)})`)
                .join(', '),
          },
          { id: 'schedule', header: 'Schedule', cell: ({ row }) => routeSchedule(row.original) },
          {
            id: 'active',
            header: 'Active',
            cell: ({ row }) => (row.original.active ? 'Active' : 'Inactive'),
          },
          {
            id: 'actions',
            header: 'Actions',
            cell: ({ row }) => (
              <div className="flex gap-2">
                <Button
                  variant="secondary"
                  aria-label={`${canEdit ? 'Edit' : 'View'} ${row.original.code}`}
                  onClick={() => setDialog({ kind: 'route', route: row.original })}
                >
                  {canEdit ? 'Edit' : 'View'}
                </Button>
                <RoleGate capability="editConfig">
                  <Button
                    variant="secondary"
                    aria-label={`Dry run ${row.original.code}`}
                    onClick={() => setDialog({ kind: 'dryRun', route: row.original })}
                  >
                    Dry run
                  </Button>
                </RoleGate>
                <ArchiveActions
                  kind="ROUTE"
                  id={row.original.id}
                  label={row.original.code}
                  archivedAt={row.original.archivedAt}
                />
              </div>
            ),
          },
        ]}
      />
      {dialog?.kind === 'route' && (
        <ConfigDialog title={routeTitle(dialog.route, canEdit)} open onOpenChange={close}>
          <RouteForm route={dialog.route} choices={choices} onSaved={close} />
        </ConfigDialog>
      )}
      {dialog?.kind === 'dryRun' && (
        <ConfigDialog title={`Dry run ${dialog.route.code}`} open onOpenChange={close}>
          <DryRunPanel route={dialog.route} />
        </ConfigDialog>
      )}
    </>
  );
}

const routeTitle = (route: RouteRow | undefined, canEdit: boolean) =>
  route ? `${canEdit ? 'Edit' : 'View'} route ${route.code}` : 'New route';

/** The route form of the list dialog and the item page; read-only below Developer. */
export function RouteForm({
  route,
  copy,
  choices: listed,
  onSaved,
}: {
  route?: RouteRow;
  /** A clone's starting values (WP-827): same legs, no ids; saving creates a new route. */
  copy?: RouteCopy;
  choices: RoutingChoices;
  onSaved?: (id?: string) => void;
}) {
  const canEdit = useCan('editConfig');
  const { send, done } = useConfigClient();
  // Stored references the choices cannot list stay selectable, so a save never drops them.
  const source = route ?? copy;
  const choices = source ? withRouteReferences(listed, source) : listed;
  return (
    <SchemaForm
      schema={routeFormSchema(choices)}
      label={routeTitle(route, canEdit)}
      value={source ? routeFormValues(source, choices) : undefined}
      readOnly={!canEdit}
      onSubmit={async (values) => {
        const input = routeInput(values, choices, route?.id);
        const result = await send(UpsertRouteMutation, { input });
        const errors = formErrors(result.upsertRoute.errors);
        if (errors.length === 0) {
          done();
          onSaved?.(result.upsertRoute.route?.id);
        }
        return errors;
      }}
    />
  );
}

type DryRun = DryRunResult['dryRunRoute'];

/**
 * Dry run with a sample file (section 14, REQ-API-005): the file goes through
 * `createUpload(SAMPLE)` and its presigned PUT, then `dryRunRoute` runs with the upload key.
 */
export function DryRunPanel({ route }: { route: RouteRow }) {
  const { send } = useConfigClient();
  const id = useId();
  const [fileError, setFileError] = useState<string | null>(null);
  const run = useMutation({
    mutationFn: async (file: File): Promise<DryRun> => {
      const uploadKey = await stageUpload({
        file,
        filename: file.name,
        createUpload: async (filename) =>
          (await send(CreateConfigUploadMutation, { purpose: 'SAMPLE', filename })).createUpload,
        put: (url, init) => fetch(url, init),
      });
      return (await send(DryRunRouteMutation, { routeId: route.id, uploadKey })).dryRunRoute;
    },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const input = event.currentTarget.elements.namedItem('sample') as HTMLInputElement | null;
    const file = input?.files?.[0];
    if (!file) return setFileError('Choose a sample file first.');
    if (file.size === 0) return setFileError(`${file.name} is empty; choose a file with content.`);
    setFileError(null);
    run.mutate(file);
  };
  const result = run.data;
  return (
    <section aria-label={`Dry run ${route.code}`} className="flex flex-col gap-3">
      <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
        <div className="flex flex-col text-sm">
          <label htmlFor={id}>Sample file</label>
          <input id={id} name="sample" type="file" className={cn('text-sm', focusRing)} />
        </div>
        <Button type="submit" variant="secondary" disabled={run.isPending}>
          {run.isPending ? 'Running…' : 'Upload and dry run'}
        </Button>
      </form>
      {fileError && <p role="alert">{fileError}</p>}
      {run.isError && <p role="alert">The dry run failed: {run.error.message}</p>}
      <div aria-live="polite">{result && <DryRunReport result={result} />}</div>
    </section>
  );
}

function DryRunReport({ result }: { result: DryRun }) {
  const cell = 'px-2 py-1';
  return (
    <div className="flex flex-col gap-3 text-sm">
      <p>
        {result.ok ? 'Dry run passed' : 'Dry run failed'}: {result.documents} document
        {result.documents === 1 ? '' : 's'}, {result.outputs.length} output
        {result.outputs.length === 1 ? '' : 's'}, {result.issues.length} issue
        {result.issues.length === 1 ? '' : 's'}.
      </p>
      {result.error && (
        <p className="text-danger">
          {result.error.code}: {result.error.message}
        </p>
      )}
      {result.outputs.length > 0 && (
        <table className="w-full border-collapse">
          <caption className="text-left font-medium">Outputs</caption>
          <thead>
            <tr className="border-b border-border text-left">
              {['Editype', 'Message type', 'Partner', 'Channel', 'Filename', 'Preview'].map((h) => (
                <th key={h} scope="col" className={cell}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {result.outputs.map((o, i) => (
              <tr key={i} className="border-b border-border">
                <td className={cell}>{o.editype}</td>
                <td className={cell}>{o.messageType ?? ''}</td>
                <td className={cell}>{o.toPartner?.code ?? ''}</td>
                <td className={cell}>{o.channel?.code ?? ''}</td>
                <td className={cn(cell, 'font-mono')}>{o.filename ?? ''}</td>
                <td className={cell}>
                  {o.preview ? (
                    <details>
                      <summary className={cn('cursor-pointer rounded', focusRing)}>Show</summary>
                      <pre className="max-h-64 overflow-auto rounded bg-muted p-2 text-xs">
                        {o.preview}
                      </pre>
                    </details>
                  ) : (
                    'No preview'
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {result.issues.length > 0 && (
        <table className="w-full border-collapse">
          <caption className="text-left font-medium">Issues</caption>
          <thead>
            <tr className="border-b border-border text-left">
              {['Code', 'Severity', 'Message', 'Path', 'Line'].map((h) => (
                <th key={h} scope="col" className={cell}>
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {result.issues.map((issue, i) => (
              <tr key={i} className="border-b border-border">
                <td className={cn(cell, 'font-mono')}>{issue.code}</td>
                <td className={cell}>{issue.severity.toLowerCase()}</td>
                <td className={cell}>{issue.message}</td>
                <td className={cn(cell, 'font-mono')}>{issue.path ?? ''}</td>
                <td className={cell}>{issue.line ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

const cloneRouteText = (archived: number) =>
  [
    'Code and name are left for you to enter. The legs keep the same channels and partners until you change them.',
    archived === 0
      ? ''
      : `${archived} ${archived === 1 ? 'leg on an archived channel or partner is' : 'legs on archived channels or partners are'} left out.`,
  ]
    .filter(Boolean)
    .join(' ');

/** The route item page (Q-140): the route form, and the dry run for Developer and above. */
export function RouteItem({ route, choices }: { route: RouteRow; choices: RoutingChoices }) {
  const canEdit = useCan('editConfig');
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">
        Route {route.code}
        <ArchivedBadge archivedAt={route.archivedAt} />
      </h1>
      <div className="flex flex-wrap items-center gap-2">
        <ArchiveActions
          kind="ROUTE"
          id={route.id}
          label={route.code}
          archivedAt={route.archivedAt}
        />
        <CloneAction
          kind="route"
          code={route.code}
          archived={route.archivedAt != null}
          description={cloneRouteText(archivedLegCount(route))}
        >
          {(onCreated) => (
            <RouteForm copy={copyRoute(route)} choices={choices} onSaved={onCreated} />
          )}
        </CloneAction>
      </div>
      <RouteForm route={route} choices={choices} />
      {canEdit && (
        <section className="flex flex-col gap-2">
          <h2 className="text-lg font-semibold">Dry run</h2>
          <DryRunPanel route={route} />
        </section>
      )}
    </div>
  );
}
