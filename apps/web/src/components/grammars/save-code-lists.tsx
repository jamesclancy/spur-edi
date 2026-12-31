'use client';
import type { GeneratedCodeList } from '@spur/grammar';
import { Button } from '@spur/ui';
import { useId, useMemo, useState } from 'react';
import {
  ConfigCodeListQuery,
  ConfigCodeListsQuery,
  ImportCodeListCsvMutation,
  UpsertCodeListMutation,
} from '../../lib/code-list-documents';
import { ENTRY_PAGE_SIZE, entryValues, loadAllEntries } from '../../lib/code-lists';
import {
  type CodeListSaverDeps,
  describeResult,
  type ExistingChoice,
  fromGenerated,
  type ListResult,
  needsChoice,
  type PlannedList,
  planCodeLists,
  saveCodeLists,
} from '../../lib/grammars/code-list-saver';
import { CreateConfigUploadMutation } from '../../lib/routing-documents';
import { stageUpload } from '../../lib/uploads';
import { clientQuery } from '../client-graphql';
import { useTenant } from '../providers';

/** The saver's API calls over the console's GraphQL client for one tenant (WP-916). */
function saverDeps(tenant: string): CodeListSaverDeps {
  return {
    listCodeLists: async () =>
      (await clientQuery(ConfigCodeListsQuery, tenant, { includeArchived: true })).codeLists,
    loadEntries: (id) =>
      loadAllEntries(async (after) => {
        const data = await clientQuery(ConfigCodeListQuery, tenant, {
          id,
          first: ENTRY_PAGE_SIZE,
          after,
        });
        if (!data.codeList) throw new Error('The code list no longer exists.');
        const { edges, pageInfo } = data.codeList.entries;
        return {
          entries: edges.map(({ node }) => ({ key: node.key, values: entryValues(node.values) })),
          pageInfo,
          updatedAt: data.codeList.updatedAt,
        };
      }),
    upsert: async (input) => {
      const { codeList, errors } = (await clientQuery(UpsertCodeListMutation, tenant, { input }))
        .upsertCodeList;
      return { id: codeList?.id ?? null, errors };
    },
    replaceEntriesFromCsv: async (codeListId, csv, filename) => {
      const uploadKey = await stageUpload({
        file: new Blob([csv], { type: 'text/csv;charset=utf-8' }),
        filename,
        createUpload: async (name) =>
          (
            await clientQuery(CreateConfigUploadMutation, tenant, {
              purpose: 'CODE_LIST_CSV',
              filename: name,
            })
          ).createUpload,
        put: (url, init) => fetch(url, init),
      });
      const result = await clientQuery(ImportCodeListCsvMutation, tenant, {
        codeListId,
        uploadKey,
        mode: 'REPLACE',
      });
      return { errors: result.importCodeListCsv.errors };
    },
  };
}

type Phase =
  | { kind: 'idle' }
  | { kind: 'busy' }
  | { kind: 'choose'; plan: PlannedList[] }
  | { kind: 'done'; results: ListResult[] }
  | { kind: 'error'; message: string };

const CHOICES: { id: ExistingChoice; label: string }[] = [
  { id: 'keep', label: 'Keep the existing list' },
  { id: 'replace', label: 'Replace it with the imported list' },
  { id: 'skip', label: 'Skip' },
];

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * "Also save N code lists" on the import's result step (WP-916, REQ-CL-001): looks each list up
 * by code, asks keep, replace or skip for one the tenant already has, saves, and reports each
 * list. A failed list can be saved again with "Run again"; lists already saved are found then and
 * not created twice. Rendered for Developer and Admin only (REQ-WEB-004).
 */
export function SaveCodeLists({ lists }: { lists: readonly GeneratedCodeList[] }) {
  const tenant = useTenant();
  const ids = useId();
  const imported = useMemo(() => lists.map(fromGenerated), [lists]);
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const [choices, setChoices] = useState<Record<string, ExistingChoice>>({});

  const save = async (plan: PlannedList[], picked: Record<string, ExistingChoice>) => {
    setPhase({ kind: 'busy' });
    setPhase({ kind: 'done', results: await saveCodeLists(plan, picked, saverDeps(tenant)) });
  };

  /** Looks the lists up again and saves at once when nothing needs a choice. */
  const start = async () => {
    setPhase({ kind: 'busy' });
    try {
      const plan = await planCodeLists(imported, saverDeps(tenant));
      if (plan.some(needsChoice)) {
        setChoices({});
        setPhase({ kind: 'choose', plan });
      } else await save(plan, {});
    } catch (error) {
      setPhase({
        kind: 'error',
        message: error instanceof Error ? error.message : 'unknown error',
      });
    }
  };

  const failed = phase.kind === 'done' ? phase.results.filter((r) => r.outcome === 'failed') : [];
  return (
    <div className="flex flex-col gap-2 text-sm">
      {phase.kind === 'idle' && (
        <div>
          <Button variant="secondary" onClick={start}>
            Also save {plural(lists.length, 'code list', 'code lists')}
          </Button>
        </div>
      )}
      {phase.kind === 'busy' && <p role="status">Saving code lists…</p>}
      {phase.kind === 'error' && (
        <>
          <p role="alert">The code lists could not be looked up: {phase.message}</p>
          <div>
            <Button variant="secondary" onClick={start}>
              Run again
            </Button>
          </div>
        </>
      )}
      {phase.kind === 'choose' && (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void save(phase.plan, choices);
          }}
        >
          {phase.plan.filter(needsChoice).map((item) => {
            if (item.existing === null) return null;
            const code = item.list.code;
            const legendId = `${ids}-${code}`;
            return (
              <fieldset key={code} aria-labelledby={legendId} className="flex flex-col gap-1">
                <legend id={legendId} className="font-medium">
                  {code}: the tenant already has this list
                  {item.existing.archivedAt ? ' (archived)' : ''}
                </legend>
                <p>
                  {plural(item.differences, 'entry differs', 'entries differ')}
                  {item.detailsDiffer ? '; the name or columns differ too' : ''}.
                </p>
                {CHOICES.map((choice) => (
                  <label key={choice.id} className="flex items-center gap-2">
                    <input
                      type="radio"
                      name={legendId}
                      value={choice.id}
                      checked={(choices[code] ?? 'keep') === choice.id}
                      onChange={() => setChoices((c) => ({ ...c, [code]: choice.id }))}
                    />
                    {choice.label}
                  </label>
                ))}
              </fieldset>
            );
          })}
          <div>
            <Button type="submit" variant="secondary">
              Save code lists
            </Button>
          </div>
        </form>
      )}
      {phase.kind === 'done' && (
        <>
          <ul aria-label="Code list results" className="list-disc pl-5">
            {phase.results.map((r) => (
              <li key={r.code}>{describeResult(r)}</li>
            ))}
          </ul>
          {failed.length > 0 && (
            <>
              <p role="alert">
                {plural(failed.length, 'code list was', 'code lists were')} not saved. Run the step
                again to save {failed.length === 1 ? 'it' : 'them'}; lists already saved are not
                created twice.
              </p>
              <div>
                <Button variant="secondary" onClick={start}>
                  Run again
                </Button>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}
