'use client';
import { Button, cn, focusRing, useCan } from '@spur/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import dynamic from 'next/dynamic';
import { useMemo, useState } from 'react';
import sdk from '../../generated/mapping-sdk.json' with { type: 'json' };
import type {
  MappingDraftInput,
  MappingStudioQuery as MappingStudioResult,
  TestMappingMutation as TestMappingResult,
} from '../../gql/graphql';
import type { StudioGrammars } from '../../lib/mappings/docs';
import {
  MappingGrammarsQuery,
  MappingStudioQuery,
  SaveMappingDraftMutation,
  TestMappingMutation,
} from '../../lib/mappings/documents';
import {
  type CandidateGrammar,
  codeListIds,
  codeSource,
  pickGrammar,
  resolveSide,
} from '../../lib/mappings/grammars';
import {
  compileErrorMarkers,
  type EditorMarker,
  scriptErrorMarker,
  type UserErrorLike,
} from '../../lib/mappings/markers';
import { mappingSkeleton, studioLibs } from '../../lib/mappings/types';
import { clientQuery } from '../client-graphql';
import { fetchCodeMeanings } from '../grammars/grammar-reference';
import { useTenant } from '../providers';
import type { GoTo } from './mapping-editor';
import { type PublishedMapping, PublishMapping } from './publish-mapping';

// Monaco touches `window`, so it loads in the browser only.
const MappingEditor = dynamic(() => import('./mapping-editor'), {
  ssr: false,
  loading: () => <p className="text-sm text-fg-muted">Loading editor…</p>,
});

type Mapping = NonNullable<MappingStudioResult['mapping']>;
type Report = TestMappingResult['testMapping'];
type CaseResult = Report['cases'][number];

let nonces = 0;
/** A new value per go-to request, so asking for the same line twice moves the cursor again. */
const nextNonce = () => {
  nonces += 1;
  return nonces;
};

/** Mapping studio (WP-511): code with SDK and grammar types, test cases on save, publish. */
export function MappingStudio({ id }: { id: string }) {
  const tenant = useTenant();
  const query = useQuery({
    queryKey: ['mapping', tenant, id],
    queryFn: () => clientQuery(MappingStudioQuery, tenant, { id }),
  });
  if (query.isPending) return <p>Loading mapping…</p>;
  if (query.isError)
    return <p role="alert">The mapping could not be loaded: {query.error.message}</p>;
  const mapping = query.data.mapping;
  if (!mapping) {
    return (
      <>
        <h1 className="text-2xl font-semibold">Mapping not found</h1>
        <p className="mt-2">No mapping has the id {id}.</p>
      </>
    );
  }
  return <Loaded key={mapping.id} mapping={mapping} />;
}

/** The from and to grammars resolved, with code meanings, and the editor's extra libs. */
function useStudioTypes(mapping: Mapping) {
  const tenant = useTenant();
  const grammarsQuery = useQuery({
    queryKey: ['mapping-grammars', tenant, mapping.id],
    queryFn: () =>
      clientQuery(MappingGrammarsQuery, tenant, {
        fromEditype: mapping.fromEditype,
        fromType: mapping.fromMessageType,
        toEditype: mapping.toEditype,
        toType: mapping.toMessageType,
      }),
  });
  const layers = useMemo(() => {
    const data = grammarsQuery.data;
    if (!data) return null;
    return {
      from: pickGrammar(data.from as CandidateGrammar[], mapping.fromMessageType),
      to: pickGrammar(data.to as CandidateGrammar[], mapping.toMessageType),
    };
  }, [grammarsQuery.data, mapping.fromMessageType, mapping.toMessageType]);
  const wanted = useMemo(
    () => [...new Set([layers?.from, layers?.to].flatMap((l) => (l ? codeListIds(l) : [])))],
    [layers],
  );
  const codes = useQuery({
    queryKey: ['mapping-codes', tenant, wanted],
    queryFn: () => fetchCodeMeanings(tenant, wanted),
    enabled: layers !== null,
  });
  return useMemo(() => {
    const grammars: StudioGrammars = {};
    const notes: string[] = [];
    const source = codes.data ? codeSource(codes.data) : undefined;
    for (const side of ['from', 'to'] as const) {
      const layer = layers?.[side];
      const type = side === 'from' ? mapping.fromMessageType : mapping.toMessageType;
      if (!layers) continue;
      if (!layer) {
        notes.push(`No grammar for ${type}: its paths and fields are not checked.`);
        continue;
      }
      const resolved = resolveSide(layer, source);
      if (resolved.ok) grammars[side] = resolved.side;
      else notes.push(`The ${type} grammar cannot be resolved: ${resolved.message}`);
    }
    const resolved = [grammars.from?.resolved, grammars.to?.resolved].filter(
      (g) => g !== undefined,
    );
    return { grammars, libs: studioLibs(sdk.indexDts, resolved), notes };
  }, [layers, codes.data, mapping.fromMessageType, mapping.toMessageType]);
}

function caseStatus(result: CaseResult | undefined): string {
  if (!result) return 'not run';
  if (result.error) return 'error';
  return result.passed ? 'passed' : 'failed';
}

function Loaded({ mapping: initial }: { mapping: Mapping }) {
  const tenant = useTenant();
  const queryClient = useQueryClient();
  const canEdit = useCan('editMapping');
  const canPublish = useCan('publish');
  const [mapping, setMapping] = useState(initial);
  const lower = (s: string) => s.toLowerCase();
  const [text, setText] = useState(
    () =>
      initial.draft?.source ??
      initial.currentVersion?.source ??
      mappingSkeleton(
        { editype: lower(initial.fromEditype), messageType: initial.fromMessageType },
        { editype: lower(initial.toEditype), messageType: initial.toMessageType },
      ),
  );
  const [savedText, setSavedText] = useState(initial.draft?.source ?? null);
  const [compileMarkers, setCompileMarkers] = useState<EditorMarker[]>([]);
  const [saveErrors, setSaveErrors] = useState<UserErrorLike[]>([]);
  const [report, setReport] = useState<{ report: Report; source: string } | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [view, setView] = useState<'output' | 'diff'>('diff');
  const [goTo, setGoTo] = useState<GoTo | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const { grammars, libs, notes } = useStudioTypes(mapping);

  const save = useMutation({
    mutationFn: (input: MappingDraftInput) =>
      clientQuery(SaveMappingDraftMutation, tenant, { input }),
  });
  const test = useMutation({
    mutationFn: () =>
      clientQuery(TestMappingMutation, tenant, { mappingId: mapping.id, draft: true }),
  });

  const runTests = async (source: string) => {
    const result = await test.mutateAsync().catch(() => null);
    if (!result) return;
    const r = result.testMapping;
    setReport({ report: r, source });
    setStatus(`Tests ran: ${r.passed} passed, ${r.failed} failed.`);
  };

  const onSave = async () => {
    setStatus(null);
    const source = text;
    const result = await save
      .mutateAsync({
        mappingId: mapping.id,
        code: mapping.code,
        name: mapping.name,
        fromEditype: mapping.fromEditype,
        fromMessageType: mapping.fromMessageType,
        toEditype: mapping.toEditype,
        toMessageType: mapping.toMessageType,
        source,
      })
      .catch(() => null);
    if (!result) return;
    const { errors, mapping: saved } = result.saveMappingDraft;
    setSaveErrors(errors);
    setCompileMarkers(compileErrorMarkers(source, errors));
    if (errors.length > 0 || !saved) return;
    setMapping((m) => ({ ...m, draft: saved.draft }));
    setSavedText(source);
    setStatus('Draft saved. Running test cases…');
    await queryClient.invalidateQueries({ queryKey: ['mappings', tenant] });
    // Section 14: test cases run on save against the draft.
    await runTests(source);
  };

  const onPublished = (published: PublishedMapping) => {
    setMapping((m) => ({ ...m, currentVersion: published.currentVersion, draft: published.draft }));
    setSavedText(null);
    setStatus(`Published version ${published.currentVersion?.version ?? ''}.`);
    void queryClient.invalidateQueries({ queryKey: ['mappings', tenant] });
  };

  const runtimeMarkers = useMemo(
    () =>
      report
        ? report.report.cases.flatMap((c) => {
            const m = c.error ? scriptErrorMarker(report.source, c.error) : null;
            return m ? [{ ...m, message: `${c.testCase.name}: ${m.message}` }] : [];
          })
        : [],
    [report],
  );
  const markers = useMemo(
    () => [...compileMarkers, ...runtimeMarkers],
    [compileMarkers, runtimeMarkers],
  );

  const results = new Map(report?.report.cases.map((c) => [c.testCase.id, c]) ?? []);
  const cases = mapping.testCases;
  const current = selected ? results.get(selected) : undefined;
  const selectCase = (caseId: string) => {
    setSelected(caseId);
    const r = results.get(caseId);
    setView(r && !r.passed && r.diff ? 'diff' : 'output');
    if (r?.error?.line)
      setGoTo({ line: r.error.line, column: r.error.column ?? 1, nonce: nextNonce() });
  };

  const dirty = savedText === null || text !== savedText;
  const draft = mapping.draft;

  return (
    <>
      <div className="flex flex-wrap items-baseline gap-3">
        <h1 className="text-2xl font-semibold">{mapping.name}</h1>
        <span className="text-sm text-fg-muted">
          {mapping.code} · {lower(mapping.fromEditype)} {mapping.fromMessageType} to{' '}
          {lower(mapping.toEditype)} {mapping.toMessageType} ·{' '}
          {mapping.currentVersion
            ? `published v${mapping.currentVersion.version}`
            : 'not published'}
          {draft ? ` · draft v${draft.version}` : ''}
        </span>
      </div>
      {!canEdit && <p className="mt-1 text-sm">Your role can view this mapping but not edit it.</p>}
      {canEdit && (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button onClick={onSave} disabled={save.isPending || test.isPending}>
            Save draft
          </Button>
          <Button
            variant="secondary"
            onClick={() => runTests(savedText ?? text)}
            disabled={!draft || test.isPending}
          >
            Run tests
          </Button>
          {canPublish && draft && (
            <PublishMapping
              mappingId={mapping.id}
              name={mapping.name}
              published={mapping.currentVersion ?? null}
              draft={{ version: draft.version, source: savedText ?? draft.source }}
              dirty={dirty}
              onPublished={onPublished}
            />
          )}
        </div>
      )}
      <div aria-live="polite" className="mt-2 text-sm">
        {status && <p>{status}</p>}
        {notes.map((n) => (
          <p key={n}>{n}</p>
        ))}
        {save.isError && <p role="alert">Saving failed: {save.error.message}</p>}
        {test.isError && <p role="alert">The test run failed: {test.error.message}</p>}
        {saveErrors.length > 0 && (
          <div role="alert" data-testid="mapping-save-errors">
            <p>The draft was not saved:</p>
            <ul className="list-disc pl-5">
              {saveErrors.map((e, i) => (
                <li key={i}>
                  {e.code}: {e.message}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
      <div className="mt-4 grid gap-4 xl:grid-cols-[minmax(14rem,1fr)_minmax(0,2.5fr)_minmax(14rem,1.5fr)]">
        <section aria-labelledby="mapping-cases-h" className="min-w-0 resize-x overflow-auto">
          <h2 id="mapping-cases-h" className="text-lg font-semibold">
            Test cases
          </h2>
          {report && (
            <p className="text-sm">
              {report.report.passed} passed, {report.report.failed} failed
            </p>
          )}
          {cases.length === 0 ? (
            <p className="text-sm">No test cases yet.</p>
          ) : (
            <ul className="mt-2 flex flex-col gap-1">
              {cases.map((c) => {
                const s = caseStatus(results.get(c.id));
                return (
                  <li key={c.id}>
                    <button
                      type="button"
                      aria-pressed={selected === c.id}
                      onClick={() => selectCase(c.id)}
                      className={cn(
                        'w-full rounded border border-border px-2 py-1 text-left text-sm',
                        selected === c.id && 'bg-muted',
                        focusRing,
                      )}
                    >
                      {c.name} <span className="text-fg-muted">({s})</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
        <section aria-labelledby="mapping-code-h" className="flex min-w-0 flex-col gap-2">
          <h2 id="mapping-code-h" className="text-lg font-semibold">
            Code
          </h2>
          <MappingEditor
            value={text}
            onChange={(v) => {
              setText(v);
              setCompileMarkers([]);
            }}
            readOnly={!canEdit}
            markers={markers}
            libs={libs}
            grammars={grammars}
            label={`Mapping ${mapping.code} source${canEdit ? '' : ' (read-only)'}`}
            goTo={goTo}
          />
        </section>
        <section aria-labelledby="mapping-output-h" className="min-w-0 resize-x overflow-auto">
          <h2 id="mapping-output-h" className="text-lg font-semibold">
            Output
          </h2>
          <CaseOutput result={current} view={view} onView={setView} onGoTo={setGoTo} />
        </section>
      </div>
    </>
  );
}

function CaseOutput({
  result,
  view,
  onView,
  onGoTo,
}: {
  result: CaseResult | undefined;
  view: 'output' | 'diff';
  onView: (v: 'output' | 'diff') => void;
  onGoTo: (g: GoTo) => void;
}) {
  if (!result) return <p className="text-sm">Run the tests and select a case to see its output.</p>;
  const { error } = result;
  if (error) {
    return (
      <div role="status" className="text-sm">
        <p>
          {result.testCase.name} raised {error.code}: {error.message}
        </p>
        {error.line ? (
          <Button
            variant="secondary"
            className="mt-2"
            onClick={() =>
              onGoTo({ line: error.line ?? 1, column: error.column ?? 1, nonce: nextNonce() })
            }
          >
            Go to line {error.line}
            {error.column ? `, column ${error.column}` : ''}
          </Button>
        ) : null}
      </div>
    );
  }
  const showDiff = view === 'diff' && result.diff;
  return (
    <div className="text-sm">
      <p>
        {result.testCase.name}: {result.passed ? 'passed' : 'failed'}
      </p>
      {result.diff && (
        <div className="mt-2 flex gap-2">
          <Button variant="secondary" aria-pressed={!showDiff} onClick={() => onView('output')}>
            Output
          </Button>
          <Button
            variant="secondary"
            aria-pressed={Boolean(showDiff)}
            onClick={() => onView('diff')}
          >
            Diff
          </Button>
        </div>
      )}
      {/* A focusable region, so the scrolled output is reachable by keyboard (REQ-WEB-007). */}
      <section
        aria-label={showDiff ? 'Structural diff against the expected output' : 'Produced output'}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable regions must be focusable
        tabIndex={0}
        className="mt-2 max-h-[60vh] overflow-auto rounded border border-border p-2 text-xs"
      >
        <pre>{showDiff ? result.diff : JSON.stringify(result.output ?? null, null, 2)}</pre>
      </section>
    </div>
  );
}
