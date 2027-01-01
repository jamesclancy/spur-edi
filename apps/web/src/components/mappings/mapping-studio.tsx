'use client';
import {
  Button,
  cn,
  focusRing,
  TabsContent,
  TabsList,
  TabsRoot,
  TabsTrigger,
  useCan,
} from '@spur/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import dynamic from 'next/dynamic';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import sdk from '../../generated/mapping-sdk.json' with { type: 'json' };
import type {
  MappingDraftInput,
  MappingStudioQuery as MappingStudioResult,
  TestMappingMutation as TestMappingResult,
} from '../../gql/graphql';
import type { SideGrammar, StudioGrammars } from '../../lib/mappings/docs';
import {
  MappingGrammarsQuery,
  MappingStudioQuery,
  MappingTestFilesQuery,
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
import { openVersion, type StudioLink } from '../../lib/mappings/links';
import {
  compileErrorMarkers,
  type EditorMarker,
  scriptErrorMarker,
  type UserErrorLike,
} from '../../lib/mappings/markers';
import { mappingSkeleton, studioLibs } from '../../lib/mappings/types';
import { clientQuery } from '../client-graphql';
import { ArchivedBadge, QueryArchiveActions } from '../config/archive-controls';
import { fetchCodeMeanings } from '../grammars/grammar-reference';
import { useTenant } from '../providers';
import { DataTreeView } from './data-tree';
import { type CaseInput, InputPane } from './input-pane';
import type { GoTo } from './mapping-editor';
import { MappingHistory } from './mapping-history';
import { type PublishedMapping, PublishMapping } from './publish-mapping';
import { TestCaseDialog } from './test-case-dialog';
import { useUnsavedGuard } from './use-unsaved-guard';

// Monaco touches `window`, so it loads in the browser only.
const MappingEditor = dynamic(() => import('./mapping-editor'), {
  ssr: false,
  loading: () => <p className="text-sm text-fg-muted">Loading editor…</p>,
});
// The Visual tab with React Flow and the parser client: a chunk of its own, loaded when the tab
// first opens; the parser itself runs in that chunk's worker (WP-835, Q-970).
const MappingVisual = lazy(() => import('./mapping-visual'));

type Mapping = NonNullable<MappingStudioResult['mapping']>;
type Report = TestMappingResult['testMapping'];
type CaseResult = Report['cases'][number];

let nonces = 0;
/** A new value per go-to request, so asking for the same line twice moves the cursor again. */
const nextNonce = () => {
  nonces += 1;
  return nonces;
};

/**
 * Mapping studio (WP-511, WP-528): input tree, code with SDK and grammar types, output tree,
 * test cases on save, usage warnings, history and publish. `link` carries `?line` and `?version`.
 * Code and Visual tabs edit one draft (WP-835, REQ-WEB-015).
 */
export function MappingStudio({ id, link = {} }: { id: string; link?: StudioLink }) {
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
  return <Loaded key={mapping.id} mapping={mapping} link={link} />;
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
    return {
      grammars,
      libs: studioLibs(sdk.indexDts, resolved),
      notes,
      fromGrammarId: layers?.from?.id ?? null,
    };
  }, [layers, codes.data, mapping.fromMessageType, mapping.toMessageType]);
}

function caseStatus(result: CaseResult | undefined): string {
  if (!result) return 'not run';
  if (result.error) return 'error';
  return result.passed ? 'passed' : 'failed';
}

function Loaded({ mapping: initial, link }: { mapping: Mapping; link: StudioLink }) {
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
  // The text with nothing to lose: as opened, then as last saved (WP-835 deliverable 2).
  const [cleanText, setCleanText] = useState(text);
  const [tab, setTab] = useState<'code' | 'visual'>('code');
  const [visualOpened, setVisualOpened] = useState(false);
  // WP-854: while the Visual tab shows, the mapping takes the full width, so the grammar panes fit
  // beside the canvas; the test cases and output move below it unless the user keeps them beside.
  const [sideColumns, setSideColumns] = useState(false);
  const roomy = tab === 'visual' && !sideColumns;
  const [compileMarkers, setCompileMarkers] = useState<EditorMarker[]>([]);
  const [saveErrors, setSaveErrors] = useState<UserErrorLike[]>([]);
  const [report, setReport] = useState<{ report: Report; source: string } | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [view, setView] = useState<'output' | 'diff'>('diff');
  const [goTo, setGoTo] = useState<GoTo | null>(() =>
    link.line ? { line: link.line, column: 1, nonce: nextNonce() } : null,
  );
  const [status, setStatus] = useState<string | null>(null);
  // `?version=<n>` (CR-020): a version other than the draft opens read-only (REQ-SCR-010).
  const [opened] = useState(() =>
    openVersion(link, initial.versions, initial.draft?.version ?? null),
  );
  const [viewing, setViewing] = useState<number | null>(opened.version);
  // Opening a version from history moves focus to "Back to the draft" (REQ-WEB-007).
  const backRef = useRef<HTMLButtonElement>(null);
  const [focusBack, setFocusBack] = useState(false);
  const { grammars, libs, notes, fromGrammarId } = useStudioTypes(mapping);
  const files = useQuery({
    queryKey: ['mapping-files', tenant, mapping.id, selected],
    queryFn: () => clientQuery(MappingTestFilesQuery, tenant, { id: mapping.id }),
    // Presigned for 5 minutes and audited on each resolution: asked for per selection only.
    enabled: canEdit && selected !== null,
    staleTime: 0,
    gcTime: 0,
    // No silent second audited request: a failure is shown with "Try again" instead.
    retry: false,
  });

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
    setMapping((m) => ({ ...m, draft: saved.draft, versions: saved.versions }));
    setSavedText(source);
    setCleanText(source);
    setStatus('Draft saved. Running test cases…');
    await queryClient.invalidateQueries({ queryKey: ['mappings', tenant] });
    // Section 14: test cases run on save against the draft.
    await runTests(source);
  };

  const onPublished = (published: PublishedMapping) => {
    setMapping((m) => ({
      ...m,
      currentVersion: published.currentVersion,
      draft: published.draft,
      versions: published.versions,
    }));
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
  const viewed = mapping.versions.find((v) => v.version === viewing) ?? null;
  useEffect(() => {
    if (!focusBack || !viewed) return;
    backRef.current?.focus();
    setFocusBack(false);
  }, [focusBack, viewed]);
  const markers = useMemo(
    () => (viewed ? [] : [...compileMarkers, ...runtimeMarkers]),
    [viewed, compileMarkers, runtimeMarkers],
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
  const readOnly = !canEdit || viewed !== null;
  // Either tab's edits change the one draft text, so one comparison covers both.
  const unsaved = canEdit && text !== cleanText;
  useUnsavedGuard(unsaved);
  const onDraftText = (v: string) => {
    if (readOnly) return;
    setText(v);
    setCompileMarkers([]);
  };
  const openCode = (line: number) => {
    setTab('code');
    setGoTo({ line, column: 1, nonce: nextNonce() });
  };
  const selectedCase = cases.find((c) => c.id === selected);
  const caseFiles = files.data?.mapping?.testCases.find((c) => c.id === selected);
  const caseInput: CaseInput | null =
    selectedCase && caseFiles
      ? {
          caseId: selectedCase.id,
          name: selectedCase.name,
          url: caseFiles.inputDownloadUrl ?? null,
        }
      : null;
  const warnings = report?.report.warnings ?? [];
  // The audited download URLs failed or did not cover the case: say so in both panes.
  const filesProblem =
    !canEdit || selected === null
      ? null
      : files.isError
        ? `The case's files could not be loaded: ${files.error.message}`
        : files.data && !caseFiles
          ? "The case's files could not be found."
          : null;
  const onCaseSaved = (saved: Mapping['testCases'][number]) => {
    setMapping((m) => ({
      ...m,
      testCases: m.testCases.some((c) => c.id === saved.id)
        ? m.testCases.map((c) => (c.id === saved.id ? saved : c))
        : [...m.testCases, saved],
    }));
    setStatus(`Test case ${saved.name} saved.`);
    void queryClient.invalidateQueries({ queryKey: ['mapping-files', tenant, mapping.id] });
  };

  return (
    <>
      <div className="flex flex-wrap items-baseline gap-3">
        <h1 className="text-2xl font-semibold">
          {mapping.name}
          <ArchivedBadge archivedAt={initial.archivedAt} />
        </h1>
        <span className="text-sm text-fg-muted">
          {mapping.code} · {lower(mapping.fromEditype)} {mapping.fromMessageType} to{' '}
          {lower(mapping.toEditype)} {mapping.toMessageType} ·{' '}
          {mapping.currentVersion
            ? `published v${mapping.currentVersion.version}`
            : 'not published'}
          {draft ? ` · draft v${draft.version}` : ''}
        </span>
        <QueryArchiveActions
          kind="MAPPING"
          id={mapping.id}
          label={mapping.code}
          // The query result, not the local copy, so a restore shows at once.
          archivedAt={initial.archivedAt}
          onChanged={() => {
            void queryClient.invalidateQueries({ queryKey: ['mapping', tenant, mapping.id] });
            void queryClient.invalidateQueries({ queryKey: ['mappings', tenant] });
          }}
        />
      </div>
      {!canEdit && <p className="mt-1 text-sm">Your role can view this mapping but not edit it.</p>}
      {canEdit && (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button onClick={onSave} disabled={save.isPending || test.isPending || viewed !== null}>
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
      {(viewed || opened.notice) && (
        <div
          className="mt-2 flex flex-wrap items-center gap-2 text-sm"
          data-testid="version-notice"
        >
          {opened.notice && viewing === null && <p>{opened.notice}</p>}
          {viewed && (
            <>
              <p>
                Viewing version {viewed.version} ({viewed.status.toLowerCase()}), read-only.
              </p>
              <Button ref={backRef} variant="secondary" onClick={() => setViewing(null)}>
                Back to the {draft ? 'draft' : 'current source'}
              </Button>
            </>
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
      <div
        className={cn(
          'mt-4 grid gap-4',
          roomy
            ? 'xl:grid-cols-2'
            : 'xl:grid-cols-[minmax(14rem,1fr)_minmax(0,2.5fr)_minmax(14rem,1.5fr)]',
        )}
      >
        <section aria-labelledby="mapping-cases-h" className="min-w-0 resize-x overflow-auto">
          <h2 id="mapping-cases-h" className="text-lg font-semibold">
            Test cases
          </h2>
          {report && (
            <p className="text-sm">
              {report.report.passed} passed, {report.report.failed} failed
            </p>
          )}
          {canEdit && (
            <div className="mt-2">
              <TestCaseDialog mappingId={mapping.id} onSaved={onCaseSaved} />
            </div>
          )}
          {cases.length === 0 ? (
            <p className="text-sm">No test cases yet.</p>
          ) : (
            <ul className="mt-2 flex flex-col gap-1">
              {cases.map((c) => {
                const s = caseStatus(results.get(c.id));
                return (
                  <li key={c.id} className="flex items-center gap-1">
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
                    {canEdit && (
                      <TestCaseDialog mappingId={mapping.id} existing={c} onSaved={onCaseSaved} />
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {warnings.length > 0 && (
            <section
              aria-labelledby="mapping-warnings-h"
              className="mt-3"
              data-testid="usage-warnings"
            >
              <h3 id="mapping-warnings-h" className="font-semibold">
                Usage warnings
              </h3>
              <ul className="mt-1 flex flex-col gap-1 text-sm">
                {warnings.map((w, i) => (
                  // Two warnings may share a code and lack a path; the report order is stable.
                  <li key={`${i} ${w.code} ${w.path ?? w.fieldAddr ?? ''}`}>
                    <span className="font-mono">{w.path ?? w.fieldAddr ?? ''}</span>: {w.message}{' '}
                    <span className="text-fg-muted">({w.code})</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          <h2 id="mapping-input-h" className="mt-4 text-lg font-semibold">
            Input
          </h2>
          <InputPane
            grammarId={fromGrammarId}
            grammar={grammars.from}
            caseInput={caseInput}
            canParse={canEdit}
            filesProblem={filesProblem}
            onRetryFiles={() => void files.refetch()}
          />
        </section>
        <section
          aria-labelledby="mapping-code-h"
          className={cn('flex min-w-0 flex-col gap-2', roomy && 'order-first xl:col-span-2')}
        >
          <div className="flex flex-wrap items-baseline gap-3">
            <h2 id="mapping-code-h" className="text-lg font-semibold">
              Mapping
            </h2>
            {unsaved && <span className="text-sm text-fg-muted">Unsaved changes</span>}
            {tab === 'visual' && (
              <Button
                variant="secondary"
                className="ml-auto px-2 py-0.5 text-sm"
                aria-pressed={sideColumns}
                onClick={() => setSideColumns((v) => !v)}
              >
                Test cases and output beside the canvas
              </Button>
            )}
          </div>
          {/* WP-835: Code and Visual over one draft; both stay mounted, so neither loses state. */}
          <TabsRoot
            value={tab}
            onValueChange={(v) => {
              const next = v === 'visual' ? 'visual' : 'code';
              setTab(next);
              if (next === 'visual') setVisualOpened(true);
            }}
          >
            <TabsList aria-label="Mapping views">
              <TabsTrigger value="code">Code</TabsTrigger>
              <TabsTrigger value="visual">Visual</TabsTrigger>
            </TabsList>
            <TabsContent value="code" forceMount hidden={tab !== 'code'} className="mt-2">
              <MappingEditor
                value={viewed ? viewed.source : text}
                onChange={onDraftText}
                readOnly={readOnly}
                markers={markers}
                libs={libs}
                grammars={grammars}
                label={`Mapping ${mapping.code} ${viewed ? `version ${viewed.version}` : 'source'}${readOnly ? ' (read-only)' : ''}`}
                goTo={goTo}
              />
            </TabsContent>
            <TabsContent value="visual" forceMount hidden={tab !== 'visual'} className="mt-2">
              {visualOpened && (
                <Suspense fallback={<p className="text-sm">Loading the visual view…</p>}>
                  <MappingVisual
                    source={viewed ? viewed.source : text}
                    {...(readOnly ? {} : { onSource: onDraftText })}
                    active={tab === 'visual'}
                    grammars={grammars}
                    onEditInCode={openCode}
                  />
                </Suspense>
              )}
            </TabsContent>
          </TabsRoot>
        </section>
        <section aria-labelledby="mapping-output-h" className="min-w-0 resize-x overflow-auto">
          <h2 id="mapping-output-h" className="text-lg font-semibold">
            Output
          </h2>
          <CaseOutput
            result={current}
            view={view}
            onView={setView}
            onGoTo={setGoTo}
            grammar={grammars.to}
            expectedUrl={caseFiles?.expectedDownloadUrl ?? null}
            filesProblem={filesProblem}
          />
        </section>
      </div>
      <section aria-labelledby="mapping-history-h" className="mt-6">
        <h2 id="mapping-history-h" className="text-lg font-semibold">
          History
        </h2>
        <MappingHistory
          versions={mapping.versions}
          draft={{ version: draft?.version ?? null, source: text }}
          viewing={viewing}
          onOpen={(version) => {
            setViewing(version);
            setFocusBack(version !== null);
          }}
        />
      </section>
    </>
  );
}

function CaseOutput({
  result,
  view,
  onView,
  onGoTo,
  grammar,
  expectedUrl,
  filesProblem,
}: {
  result: CaseResult | undefined;
  view: 'output' | 'diff';
  onView: (v: 'output' | 'diff') => void;
  onGoTo: (g: GoTo) => void;
  grammar: SideGrammar | undefined;
  expectedUrl: string | null;
  filesProblem: string | null;
}) {
  const expected = filesProblem ? (
    <p className="mt-2" data-testid="expected-file-problem">
      The expected file is not available. {filesProblem}
    </p>
  ) : expectedUrl ? (
    <a
      href={expectedUrl}
      target="_blank"
      rel="noreferrer"
      className={cn('mt-2 inline-block underline', focusRing)}
    >
      Open the expected file
    </a>
  ) : null;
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
      {expected}
      {showDiff ? (
        // A focusable region, so the scrolled diff is reachable by keyboard (REQ-WEB-007).
        <section
          aria-label="Structural diff against the expected output"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable regions must be focusable
          tabIndex={0}
          className="mt-2 max-h-[60vh] overflow-auto rounded border border-border p-2 text-xs"
        >
          <pre>{result.diff}</pre>
        </section>
      ) : result.output == null ? (
        <p className="mt-2">The case produced no output.</p>
      ) : (
        <div className="mt-2">
          <DataTreeView value={result.output} grammar={grammar} label="Produced output" />
        </div>
      )}
    </div>
  );
}
