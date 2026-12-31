'use client';
import {
  Button,
  cn,
  type FormUserError,
  focusRing,
  RoleGate,
  SchemaForm,
  Time,
  useCan,
} from '@spur/ui';
import Link from 'next/link';
import { type FormEvent, useId, useState } from 'react';
import type { ImportMode } from '../../gql/graphql';
import {
  ConfigCodeListQuery,
  ImportCodeListCsvMutation,
  UpsertCodeListMutation,
} from '../../lib/code-list-documents';
import {
  applyEntryChange,
  type CodeListEntry,
  type CodeListRow,
  codeListCsv,
  codeListFormSchema,
  codeListFormValues,
  ENTRY_GONE_MESSAGE,
  ENTRY_PAGE_SIZE,
  type EntryChange,
  entryFormSchema,
  entryFormValues,
  entryFromForm,
  entryValues,
  loadAllEntries,
  MAX_ROW_SAVE_ENTRIES,
} from '../../lib/code-lists';
import { formErrors } from '../../lib/config-forms';
import { configItemHref } from '../../lib/config-paths';
import { CreateConfigUploadMutation } from '../../lib/routing-documents';
import { stageUpload } from '../../lib/uploads';
import { useTenant } from '../providers';
import { UrlDataTable } from '../url-data-table';
import { ArchiveActions, ArchivedBadge, ShowArchivedToggle } from './archive-controls';
import { ConfigDialog } from './config-dialog';
import { useConfigClient } from './use-config-client';

const listTitle = (list: CodeListRow | undefined, canEdit: boolean) =>
  list ? `${canEdit ? 'Edit' : 'View'} code list ${list.code}` : 'New code list';

/** Code lists (section 14): lookup tables with a key and named value columns (REQ-CL-001). */
export function CodeListsScreen({ lists }: { lists: CodeListRow[] }) {
  const tenant = useTenant();
  const canEdit = useCan('editCodeList');
  const [dialog, setDialog] = useState<{ list?: CodeListRow } | null>(null);
  const close = () => setDialog(null);
  return (
    <>
      <h1 className="text-2xl font-semibold">Code lists</h1>
      <UrlDataTable<CodeListRow>
        caption="Code lists"
        rows={lists}
        pageInfo={{ hasNextPage: false }}
        filters={[{ id: 'search', label: 'Search' }]}
        toolbar={
          <>
            <RoleGate capability="editCodeList">
              <Button onClick={() => setDialog({})}>New code list</Button>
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
                  href={configItemHref(tenant, 'codeList', row.original.id)}
                >
                  {row.original.code}
                </Link>
                <ArchivedBadge archivedAt={row.original.archivedAt} />
              </>
            ),
          },
          { accessorKey: 'name', header: 'Name', enableSorting: false },
          { id: 'columns', header: 'Columns', cell: ({ row }) => row.original.columns.join(', ') },
          {
            id: 'updatedAt',
            header: 'Updated',
            cell: ({ row }) => <Time value={row.original.updatedAt} />,
          },
          {
            id: 'actions',
            header: 'Actions',
            cell: ({ row }) => (
              <div className="flex gap-2">
                <Button
                  variant="secondary"
                  aria-label={`${canEdit ? 'Edit' : 'View'} ${row.original.code}`}
                  onClick={() => setDialog({ list: row.original })}
                >
                  {canEdit ? 'Edit' : 'View'}
                </Button>
                <ArchiveActions
                  kind="CODE_LIST"
                  id={row.original.id}
                  label={row.original.code}
                  archivedAt={row.original.archivedAt}
                />
              </div>
            ),
          },
        ]}
      />
      {dialog && (
        <ConfigDialog title={listTitle(dialog.list, canEdit)} open onOpenChange={close}>
          <CodeListForm list={dialog.list} onSaved={close} />
        </ConfigDialog>
      )}
    </>
  );
}

/** Code, name and columns; saved without `entries`, so the entries stay as they are. */
function CodeListForm({ list, onSaved }: { list?: CodeListRow; onSaved?: () => void }) {
  const canEdit = useCan('editCodeList');
  const { send, done } = useConfigClient();
  return (
    <SchemaForm
      schema={codeListFormSchema()}
      label={listTitle(list, canEdit)}
      value={list ? codeListFormValues(list) : undefined}
      readOnly={!canEdit}
      onSubmit={async (values) => {
        const input = {
          ...(values as { code: string; name: string; columns: string[] }),
          id: list?.id,
        };
        const result = await send(UpsertCodeListMutation, { input });
        const errors = formErrors(result.upsertCodeList.errors);
        if (errors.length === 0) {
          done();
          onSaved?.();
        }
        return errors;
      }}
    />
  );
}

export interface CodeListItemProps {
  list: CodeListRow;
  /** The page of entries the URL asks for (REQ-WEB-005). */
  entries: CodeListEntry[];
  pageInfo: { hasNextPage: boolean; endCursor?: string | null };
}

type EntryDialog =
  { kind: 'edit'; entry?: CodeListEntry } | { kind: 'remove'; entry: CodeListEntry };

/** Every entry of the list, read page by page with the largest page size. */
function useAllEntries(listId: string) {
  const { send } = useConfigClient();
  return async (options: { maxEntries?: number } = {}) => {
    const found: { list?: CodeListRow } = {};
    const entries = await loadAllEntries(async (after) => {
      const data = await send(ConfigCodeListQuery, {
        id: listId,
        first: ENTRY_PAGE_SIZE,
        after,
      });
      if (!data.codeList) throw new Error('The code list no longer exists.');
      found.list = data.codeList;
      const { edges, pageInfo } = data.codeList.entries;
      return {
        entries: edges.map(({ node }) => ({ key: node.key, values: entryValues(node.values) })),
        pageInfo,
        updatedAt: data.codeList.updatedAt,
      };
    }, options);
    if (!found.list) throw new Error('The code list no longer exists.');
    return { list: found.list, entries };
  };
}

/** The code list item page (Q-140): details, the entry grid, CSV import and export. */
export function CodeListItem({ list, entries, pageInfo }: CodeListItemProps) {
  const canEdit = useCan('editCodeList');
  const [dialog, setDialog] = useState<EntryDialog | null>(null);
  const close = () => setDialog(null);
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">
        Code list {list.code}
        <ArchivedBadge archivedAt={list.archivedAt} />
      </h1>
      <div>
        <ArchiveActions
          kind="CODE_LIST"
          id={list.id}
          label={list.code}
          archivedAt={list.archivedAt}
        />
      </div>
      <section aria-labelledby="details-heading" className="flex flex-col gap-2">
        <h2 id="details-heading" className="text-lg font-semibold">
          Details
        </h2>
        <CodeListForm list={list} />
      </section>
      <section aria-labelledby="entries-heading" className="flex flex-col gap-2">
        <h2 id="entries-heading" className="text-lg font-semibold">
          Entries
        </h2>
        <UrlDataTable<CodeListEntry>
          caption={`Entries of ${list.code}`}
          rows={entries}
          pageInfo={pageInfo}
          filters={[{ id: 'search', label: 'Search entries' }]}
          toolbar={
            <>
              <RoleGate capability="editCodeList">
                <Button onClick={() => setDialog({ kind: 'edit' })}>Add entry</Button>
              </RoleGate>
              <RoleGate capability="editCodeList">
                <ExportCsv list={list} />
              </RoleGate>
            </>
          }
          columns={[
            { accessorKey: 'key', header: 'Key', enableSorting: false },
            ...list.columns.map((column, i) => ({
              id: `column-${i}`,
              header: column,
              cell: ({ row }: { row: { original: CodeListEntry } }) =>
                row.original.values[column] ?? '',
            })),
            ...(canEdit
              ? [
                  {
                    id: 'actions',
                    header: 'Actions',
                    cell: ({ row }: { row: { original: CodeListEntry } }) => (
                      <div className="flex gap-2">
                        <Button
                          variant="secondary"
                          aria-label={`Edit entry ${row.original.key}`}
                          onClick={() => setDialog({ kind: 'edit', entry: row.original })}
                        >
                          Edit
                        </Button>
                        <Button
                          variant="danger"
                          aria-label={`Remove entry ${row.original.key}`}
                          onClick={() => setDialog({ kind: 'remove', entry: row.original })}
                        >
                          Remove
                        </Button>
                      </div>
                    ),
                  },
                ]
              : []),
          ]}
        />
      </section>
      <RoleGate capability="editCodeList">
        <ImportCsv list={list} />
      </RoleGate>
      {dialog?.kind === 'edit' && (
        <ConfigDialog
          title={dialog.entry ? `Edit entry ${dialog.entry.key}` : 'Add entry'}
          open
          onOpenChange={close}
        >
          <EntryForm list={list} entry={dialog.entry} onSaved={close} />
        </ConfigDialog>
      )}
      {dialog?.kind === 'remove' && (
        <RemoveEntry list={list} entry={dialog.entry} onClose={close} />
      )}
    </div>
  );
}

/**
 * Saves one row change: all entries are read again, the change is applied, and every entry is
 * sent, because `upsertCodeList` replaces the entries it is given.
 */
function useSaveEntries(listId: string) {
  const { send, done } = useConfigClient();
  const loadAll = useAllEntries(listId);
  return async (change: EntryChange): Promise<FormUserError[]> => {
    try {
      const { list, entries } = await loadAll({ maxEntries: MAX_ROW_SAVE_ENTRIES });
      const next = applyEntryChange(entries, change);
      if ('error' in next) {
        // Only a duplicate key belongs to the key field; a vanished entry concerns the whole form.
        const field = next.error === ENTRY_GONE_MESSAGE ? null : ['key'];
        return [{ field, code: 'CONFIG_INVALID', message: next.error }];
      }
      const result = await send(UpsertCodeListMutation, {
        input: {
          id: list.id,
          code: list.code,
          name: list.name,
          columns: list.columns,
          entries: next.entries,
        },
      });
      const errors = formErrors(result.upsertCodeList.errors);
      if (errors.length === 0) done();
      return errors;
    } catch (error) {
      // A failed or inconsistent read sends nothing; the reason is shown on the form.
      const message = error instanceof Error ? error.message : 'The code list could not be read.';
      return [{ field: null, code: 'INTERNAL', message: `Nothing was saved. ${message}` }];
    }
  };
}

function EntryForm({
  list,
  entry,
  onSaved,
}: {
  list: CodeListRow;
  entry?: CodeListEntry;
  onSaved(): void;
}) {
  const save = useSaveEntries(list.id);
  return (
    <SchemaForm
      schema={entryFormSchema(list.columns)}
      label={entry ? `Entry ${entry.key}` : 'New entry'}
      value={entry ? entryFormValues(list.columns, entry) : undefined}
      onSubmit={async (values) => {
        const errors = await save({
          kind: 'put',
          entry: entryFromForm(list.columns, values),
          originalKey: entry?.key,
        });
        if (errors.length === 0) onSaved();
        return errors;
      }}
    />
  );
}

function RemoveEntry({
  list,
  entry,
  onClose,
}: {
  list: CodeListRow;
  entry: CodeListEntry;
  onClose(): void;
}) {
  const save = useSaveEntries(list.id);
  const [errors, setErrors] = useState<string[]>([]);
  return (
    <ConfigDialog
      title={`Remove entry ${entry.key}`}
      description={`The entry ${entry.key} is removed from ${list.code} when you confirm.`}
      open
      onOpenChange={onClose}
    >
      {errors.length > 0 && (
        <ul role="alert" className="mb-3 text-sm text-danger">
          {errors.map((m) => (
            <li key={m}>{m}</li>
          ))}
        </ul>
      )}
      <div className="flex gap-2">
        <Button
          variant="danger"
          onClick={async () => {
            const problems = await save({ kind: 'remove', key: entry.key });
            setErrors(problems.map((e) => e.message));
            if (problems.length === 0) onClose();
          }}
        >
          Remove {entry.key}
        </Button>
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </ConfigDialog>
  );
}

/** CSV export built in the browser from every page of `entries` (REQ-CL-001). */
function ExportCsv({ list }: { list: CodeListRow }) {
  const loadAll = useAllEntries(list.id);
  const [state, setState] = useState<'idle' | 'running' | { error: string }>('idle');
  return (
    <span className="inline-flex items-center gap-2">
      <Button
        variant="secondary"
        disabled={state === 'running'}
        onClick={async () => {
          setState('running');
          try {
            const { list: current, entries } = await loadAll();
            const blob = new Blob([codeListCsv(current.columns, entries)], {
              type: 'text/csv;charset=utf-8',
            });
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = `${current.code}.csv`;
            document.body.append(link);
            link.click();
            link.remove();
            URL.revokeObjectURL(url);
            setState('idle');
          } catch (error) {
            setState({ error: error instanceof Error ? error.message : 'Export failed' });
          }
        }}
      >
        Export CSV
      </Button>
      <span role="status" className="text-sm">
        {state === 'running' && 'Exporting…'}
      </span>
      {typeof state === 'object' && (
        <span role="alert" className="text-sm text-danger">
          Nothing was exported. {state.error}
        </span>
      )}
    </span>
  );
}

/** CSV import through `createUpload(CODE_LIST_CSV)` and `importCodeListCsv` (REQ-CL-001). */
function ImportCsv({ list }: { list: CodeListRow }) {
  const { send, done } = useConfigClient();
  const id = useId();
  const [status, setStatus] = useState<{ ok: boolean; message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const file = (form.elements.namedItem('csv') as HTMLInputElement | null)?.files?.[0];
    const mode = new FormData(form).get('mode') as ImportMode;
    if (!file) return setStatus({ ok: false, message: 'Choose a CSV file first.' });
    if (file.size === 0) {
      return setStatus({ ok: false, message: `${file.name} is empty; choose a file with rows.` });
    }
    setBusy(true);
    try {
      const uploadKey = await stageUpload({
        file,
        filename: file.name,
        createUpload: async (filename) =>
          (await send(CreateConfigUploadMutation, { purpose: 'CODE_LIST_CSV', filename }))
            .createUpload,
        put: (url, init) => fetch(url, init),
      });
      const result = await send(ImportCodeListCsvMutation, {
        codeListId: list.id,
        uploadKey,
        mode,
      });
      const errors = result.importCodeListCsv.errors;
      if (errors.length > 0) {
        setStatus({ ok: false, message: errors.map((e) => e.message).join(' ') });
      } else {
        setStatus({ ok: true, message: `Imported ${file.name} (${mode.toLowerCase()})` });
        done();
      }
    } catch (error) {
      setStatus({
        ok: false,
        message: `The import failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      });
    } finally {
      setBusy(false);
    }
  };
  return (
    <section aria-labelledby={`${id}-heading`} className="flex flex-col gap-2">
      <h2 id={`${id}-heading`} className="text-lg font-semibold">
        Import CSV
      </h2>
      <form onSubmit={submit} className="flex flex-wrap items-end gap-4 text-sm">
        <div className="flex flex-col">
          <label htmlFor={`${id}-file`}>CSV file</label>
          <input
            id={`${id}-file`}
            name="csv"
            type="file"
            accept=".csv,text/csv"
            className={cn('text-sm', focusRing)}
          />
        </div>
        <fieldset className="flex gap-3">
          <legend className="mb-1">Mode</legend>
          <label className="flex items-center gap-1">
            <input type="radio" name="mode" value="MERGE" defaultChecked /> Merge
          </label>
          <label className="flex items-center gap-1">
            <input type="radio" name="mode" value="REPLACE" /> Replace all entries
          </label>
        </fieldset>
        <Button type="submit" variant="secondary" disabled={busy}>
          {busy ? 'Importing…' : 'Upload and import'}
        </Button>
      </form>
      <p role="status" className={cn('text-sm', status && !status.ok && 'text-danger')}>
        {status?.message ?? ''}
      </p>
    </section>
  );
}
