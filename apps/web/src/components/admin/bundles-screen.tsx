'use client';
import { Button, cn, focusRing, RoleGate, Time } from '@spur/ui';
import { useQuery } from '@tanstack/react-query';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import type { AdminBundlesQuery } from '../../gql/graphql';
import {
  type BundleChange,
  type ChangeGroup,
  entityTypeLabel,
  exportScope,
  groupChanges,
  isStaleDiff,
  SCOPE_KINDS,
  type ScopeField,
} from '../../lib/admin';
import {
  ApplyConfigImportMutation,
  BundleScopeOptionsQuery,
  CreateBundleUploadMutation,
  ExportConfigMutation,
  PreviewConfigImportMutation,
} from '../../lib/admin-documents';
import { RunQuery } from '../../lib/run-queries';
import { stageUpload } from '../../lib/uploads';
import { clientQuery } from '../client-graphql';
import { useConfigClient } from '../config/use-config-client';
import { useTenant } from '../providers';
import { UrlDataTable } from '../url-data-table';
import { JsonDiff } from './json-diff';

export type BundleRow = AdminBundlesQuery['configBundles'][number];

/** How often Apply polls `run(id)` until the import run ends (REQ-API-009). */
export const IMPORT_POLL_MS = 1_000;
/** Apply stops polling after this many checks (about two minutes). */
export const IMPORT_POLL_MAX_CHECKS = 120;

const message = (error: unknown, action: string) =>
  `${action} failed: ${error instanceof Error ? error.message : String(error)}`;

/** Config bundles (section 14): list, export with a scope, upload, preview the diff, apply. */
export function BundlesScreen({ bundles }: { bundles: BundleRow[] }) {
  const tenant = useTenant();
  return (
    <RoleGate capability="applyBundle">
      <div className="mt-4 flex flex-col gap-8">
        <UrlDataTable<BundleRow>
          caption="Config bundles"
          rows={bundles}
          pageInfo={{ hasNextPage: false }}
          columns={[
            { id: 'version', header: 'Version', cell: ({ row }) => row.original.version },
            {
              id: 'sourceEnv',
              header: 'Source environment',
              cell: ({ row }) => row.original.sourceEnv ?? '—',
            },
            {
              id: 'createdBy',
              header: 'Created by',
              cell: ({ row }) =>
                row.original.createdBy?.name ?? row.original.createdBy?.email ?? '—',
            },
            {
              id: 'createdAt',
              header: 'Created',
              cell: ({ row }) => <Time value={row.original.createdAt} />,
            },
            {
              id: 'download',
              header: 'Download',
              cell: ({ row }) => (
                // A route handler presigns the URL when followed (REQ-API-005: valid 5 minutes).
                <a
                  href={`/t/${tenant}/admin/bundles/${row.original.id}/download`}
                  className={cn('rounded underline', focusRing)}
                >
                  Download version {row.original.version}
                </a>
              ),
            },
          ]}
        />
        <ExportForm />
        <ImportPanel />
      </div>
    </RoleGate>
  );
}

interface ScopeOption {
  id: string;
  label: string;
}

/** The entities an export can name, per scope field. */
function useScopeOptions(enabled: boolean) {
  const tenant = useTenant();
  return useQuery({
    queryKey: ['BundleScopeOptions', tenant],
    enabled,
    queryFn: async (): Promise<Record<ScopeField, ScopeOption[]>> => {
      const d = await clientQuery(BundleScopeOptionsQuery, tenant);
      return {
        partnerIds: d.partners.edges.map(({ node }) => ({ id: node.id, label: node.code })),
        channelIds: d.channels.map((c) => ({ id: c.id, label: c.code })),
        routeIds: d.routes.map((r) => ({ id: r.id, label: r.code })),
        ruleIds: d.translationRules.map((r) => ({
          id: r.id,
          label: `${r.fromEditype} ${r.fromMessageType}${r.alt ? ` ${r.alt}` : ''} → ${r.mapping.code} (priority ${r.priority})`,
        })),
        grammarIds: d.grammars.map((g) => ({
          id: g.id,
          label: `${g.editype} ${g.messageType} v${g.version}`,
        })),
        mappingIds: d.mappings.map((m) => ({ id: m.id, label: m.code })),
        codeListIds: d.codeLists.map((c) => ({ id: c.id, label: c.code })),
      };
    },
  });
}

/** Export with a scope picker: everything, or chosen entities (section 13 `exportConfig`). */
function ExportForm() {
  const id = useId();
  const { send, done } = useConfigClient();
  const [all, setAll] = useState(true);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const options = useScopeOptions(!all);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const chosen = Object.fromEntries(
      SCOPE_KINDS.map(({ field }) => [field, data.getAll(field).map(String)]),
    );
    const scope = exportScope(all, chosen);
    if (scope === null) {
      setStatus({ ok: false, text: 'Choose everything or at least one entity to export' });
      return;
    }
    setBusy(true);
    setStatus(null);
    try {
      const { exportConfig } = await send(ExportConfigMutation, { scope });
      if (exportConfig.errors.length > 0 || !exportConfig.bundle) {
        setStatus({ ok: false, text: exportConfig.errors.map((e) => e.message).join(' ') });
      } else {
        setStatus({ ok: true, text: `Exported bundle version ${exportConfig.bundle.version}` });
        done();
      }
    } catch (error) {
      setStatus({ ok: false, text: message(error, 'Export') });
    } finally {
      setBusy(false);
    }
  };
  return (
    <form aria-labelledby={`${id}-title`} onSubmit={submit} className="flex flex-col gap-3">
      <h2 id={`${id}-title`} className="text-lg font-semibold">
        Export a bundle
      </h2>
      <fieldset className="flex flex-col gap-1 text-sm">
        <legend className="mb-1">Scope</legend>
        <label className="flex items-center gap-2">
          <input
            type="radio"
            name="scope"
            value="all"
            checked={all}
            onChange={() => setAll(true)}
            className={focusRing}
          />
          All configuration
        </label>
        <label className="flex items-center gap-2">
          <input
            type="radio"
            name="scope"
            value="chosen"
            checked={!all}
            onChange={() => setAll(false)}
            className={focusRing}
          />
          Chosen entities
        </label>
      </fieldset>
      {!all && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {options.isPending && <p className="text-sm text-fg-muted">Loading entities…</p>}
          {options.error && (
            <p role="alert" className="text-sm text-danger">
              {message(options.error, 'Loading the entities')}
            </p>
          )}
          {options.data &&
            SCOPE_KINDS.map(({ field, label }) => (
              <fieldset key={field} className="flex flex-col gap-1 text-sm">
                <legend className="mb-1 font-medium">{label}</legend>
                {options.data[field].length === 0 && <span className="text-fg-muted">None</span>}
                {options.data[field].map((o) => (
                  <label key={o.id} className="flex items-center gap-2">
                    <input type="checkbox" name={field} value={o.id} className={focusRing} />
                    {o.label}
                  </label>
                ))}
              </fieldset>
            ))}
        </div>
      )}
      <div className="flex items-center gap-3">
        <Button type="submit" disabled={busy}>
          Export bundle
        </Button>
        <p role="status" className={cn('text-sm', status && !status.ok && 'text-danger')}>
          {status?.text}
        </p>
      </div>
    </form>
  );
}

type Preview = { uploadKey: string; filename: string; diffHash: string; changes: BundleChange[] };

/** Upload a bundle, preview its diff, apply the previewed diff and follow the run (Q-076). */
function ImportPanel() {
  const id = useId();
  const tenant = useTenant();
  const { send, done } = useConfigClient();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [problem, setProblem] = useState<{ text: string; stale: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [runId, setRunId] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const checks = useRef(0);

  const loadPreview = async (uploadKey: string, filename: string) => {
    const { previewConfigImport: diff } = await send(PreviewConfigImportMutation, { uploadKey });
    setPreview({ uploadKey, filename, diffHash: diff.diffHash, changes: diff.changes });
  };

  const upload = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const input = event.currentTarget.elements.namedItem('bundle') as HTMLInputElement | null;
    const file = input?.files?.[0];
    setProblem(null);
    setResult(null);
    if (!file) {
      setProblem({ text: 'Choose a bundle file (.zip) first', stale: false });
      return;
    }
    setBusy(true);
    setPreview(null);
    try {
      const uploadKey = await stageUpload({
        file,
        filename: file.name,
        createUpload: async (filename) =>
          (await send(CreateBundleUploadMutation, { filename })).createUpload,
        put: (url, init) => fetch(url, init),
      });
      await loadPreview(uploadKey, file.name);
    } catch (error) {
      setProblem({ text: message(error, 'Preview'), stale: false });
    } finally {
      setBusy(false);
    }
  };

  const previewAgain = async () => {
    if (!preview) return;
    setBusy(true);
    setProblem(null);
    try {
      await loadPreview(preview.uploadKey, preview.filename);
    } catch (error) {
      setProblem({ text: message(error, 'Preview'), stale: false });
    } finally {
      setBusy(false);
    }
  };

  const apply = async () => {
    if (!preview) return;
    setBusy(true);
    setProblem(null);
    setResult(null);
    try {
      const { applyConfigImport: p } = await send(ApplyConfigImportMutation, {
        uploadKey: preview.uploadKey,
        expectedDiffHash: preview.diffHash,
      });
      const stale = p.errors.some(isStaleDiff);
      if (p.errors.length > 0) {
        setProblem({
          text: stale
            ? 'The configuration changed since this preview. Preview again, check the new diff, then apply.'
            : p.errors.map((e) => e.message).join(' '),
          stale,
        });
      }
      if (p.run && !stale) {
        checks.current = 0;
        setResult(`Import run ${p.run.id} is ${p.run.status}`);
        setRunId(p.run.id);
      }
    } catch (error) {
      setProblem({ text: message(error, 'Apply'), stale: false });
    } finally {
      setBusy(false);
    }
  };

  const polled = useQuery({
    queryKey: ['ImportRun', tenant, runId],
    queryFn: async () => {
      checks.current += 1;
      const data = await clientQuery(RunQuery, tenant, { id: runId ?? '' });
      return { run: data.run, checks: checks.current };
    },
    enabled: runId !== null,
    refetchInterval: (q) =>
      q.state.data?.run?.status === 'RUNNING' && q.state.data.checks < IMPORT_POLL_MAX_CHECKS
        ? IMPORT_POLL_MS
        : false,
    refetchIntervalInBackground: false,
  });
  const { data, error: pollError } = polled;
  useEffect(() => {
    if (runId === null) return;
    let text: string | null = null;
    if (pollError) text = message(pollError, `Checking import run ${runId}`);
    else if (data && !data.run) text = `Import run ${runId} was not found; check the Runs list`;
    else if (data?.run && data.run.status !== 'RUNNING') {
      const { ok, error } = data.run.counts;
      text = `Import run ${data.run.id} ended ${data.run.status}: ${ok} applied, ${error} failed`;
    } else if (data?.run && data.checks >= IMPORT_POLL_MAX_CHECKS) {
      text = `Import run ${runId} is still running after ${IMPORT_POLL_MAX_CHECKS} checks; follow it in the Runs list`;
    }
    if (text === null) return;
    setResult(text);
    setRunId(null);
    setPreview(null);
    done();
  }, [runId, data, pollError, done]);

  return (
    <section aria-labelledby={`${id}-title`} className="flex flex-col gap-3">
      <h2 id={`${id}-title`} className="text-lg font-semibold">
        Import a bundle
      </h2>
      <form
        aria-label="Upload a bundle"
        onSubmit={upload}
        className="flex flex-wrap items-end gap-2"
      >
        <div className="flex flex-col gap-1 text-sm">
          <label htmlFor={`${id}-file`}>Bundle file</label>
          <input
            id={`${id}-file`}
            name="bundle"
            type="file"
            accept=".zip,application/zip"
            className={cn('text-sm', focusRing)}
          />
        </div>
        <Button type="submit" disabled={busy || runId !== null}>
          Upload and preview
        </Button>
      </form>
      {problem && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-danger">
          <span>{problem.text}</span>
          {problem.stale && (
            <Button variant="secondary" onClick={previewAgain} disabled={busy}>
              Preview again
            </Button>
          )}
        </div>
      )}
      {preview && (
        <DiffView
          filename={preview.filename}
          diffHash={preview.diffHash}
          groups={groupChanges(preview.changes)}
          onApply={apply}
          disabled={busy || runId !== null}
        />
      )}
      <p role="status" className="text-sm">
        {result}
      </p>
    </section>
  );
}

const ACTION_LABEL = { CREATE: 'Create', UPDATE: 'Update', DELETE: 'Delete' } as const;

/** The preview grouped by entity type, with counts and a before and after view per change. */
export function DiffView({
  filename,
  diffHash,
  groups,
  onApply,
  disabled,
}: {
  filename: string;
  diffHash: string;
  groups: ChangeGroup[];
  onApply(): void;
  disabled: boolean;
}) {
  const id = useId();
  const total = groups.reduce((n, g) => n + g.changes.length, 0);
  return (
    <section aria-labelledby={`${id}-title`} className="flex flex-col gap-3">
      <h3 id={`${id}-title`} className="text-base font-semibold">
        Preview of {filename}
      </h3>
      <p className="text-sm text-fg-muted">
        {total === 0
          ? 'The bundle matches this environment; applying it changes nothing.'
          : `${total} ${total === 1 ? 'change' : 'changes'} in ${groups.length} entity ${groups.length === 1 ? 'type' : 'types'}.`}{' '}
        Diff <span className="font-mono">{diffHash.slice(0, 12)}</span>
      </p>
      {groups.map((group) => (
        <section
          key={group.entityType}
          aria-label={entityTypeLabel(group.entityType)}
          className="rounded-md border border-border p-3"
        >
          <h4 className="font-medium">
            {entityTypeLabel(group.entityType)}: {group.counts.CREATE} create, {group.counts.UPDATE}{' '}
            update, {group.counts.DELETE} delete
          </h4>
          <ul className="mt-2 flex flex-col gap-2">
            {group.changes.map((change) => (
              <li key={`${change.action}:${change.code}`}>
                <details className="text-sm">
                  <summary className={cn('cursor-pointer rounded', focusRing)}>
                    {ACTION_LABEL[change.action]} {change.code}
                  </summary>
                  <div className="mt-2">
                    <JsonDiff
                      label={`${change.code} before and after`}
                      before={change.before}
                      after={change.after}
                    />
                  </div>
                </details>
              </li>
            ))}
          </ul>
        </section>
      ))}
      <div>
        <Button onClick={onApply} disabled={disabled}>
          Apply this diff
        </Button>
      </div>
    </section>
  );
}
