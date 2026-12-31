'use client';
import { Button, RoleGate, useCan } from '@spur/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import type { GrammarEditorQuery as GrammarEditorResult, GrammarInput } from '../../gql/graphql';
import { GrammarEditorQuery, SaveGrammarDraftMutation } from '../../lib/grammars/documents';
import {
  type ApiGrammarLayer,
  buildGrammarTree,
  chainOf,
  nodeKeyForIssue,
  resolveLayers,
} from '../../lib/grammars/tree';
import {
  type EditorMarker,
  grammarMarkers,
  parseGrammarYaml,
  toYaml,
  type UserErrorLike,
  userErrorMarkers,
} from '../../lib/grammars/yaml';
import { clientQuery } from '../client-graphql';
import { ArchivedBadge, QueryArchiveActions } from '../config/archive-controls';
import { useTenant } from '../providers';
import { GrammarTree } from './grammar-tree';
import { type ParseIssue, ParseSample } from './parse-sample';
import { type PublishedGrammar, PublishGrammar } from './publish-grammar';

// Monaco touches `window`, so it loads in the browser only.
const YamlEditor = dynamic(() => import('./yaml-editor'), {
  ssr: false,
  loading: () => <p className="text-sm text-fg-muted">Loading editor…</p>,
});

type Grammar = NonNullable<GrammarEditorResult['grammar']>;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Grammar editor screen (WP-510): YAML in Monaco, tree preview and parse sample. */
export function GrammarEditor({ id }: { id: string }) {
  const tenant = useTenant();
  const query = useQuery({
    queryKey: ['grammar', tenant, id],
    queryFn: () => clientQuery(GrammarEditorQuery, tenant, { id }),
  });
  if (query.isPending) return <p>Loading grammar…</p>;
  if (query.isError)
    return <p role="alert">The grammar could not be loaded: {query.error.message}</p>;
  const grammar = query.data.grammar;
  if (!grammar) {
    return (
      <>
        <h1 className="text-2xl font-semibold">Grammar not found</h1>
        <p className="mt-2">No grammar has the id {id}.</p>
      </>
    );
  }
  return <Loaded key={`${grammar.id}:${grammar.version}:${grammar.status}`} grammar={grammar} />;
}

function Loaded({ grammar }: { grammar: Grammar }) {
  const tenant = useTenant();
  const router = useRouter();
  const queryClient = useQueryClient();
  const canEdit = useCan('editGrammar');
  const canPublish = useCan('publish');
  // Shared packs and published versions open read-only for everyone (WP-510 AC7).
  const draft = !grammar.shared && grammar.status === 'DRAFT';
  const editable = draft && canEdit;
  const [text, setText] = useState(() => toYaml(grammar.body));
  const [savedText, setSavedText] = useState(text);
  const [serverMarkers, setServerMarkers] = useState<EditorMarker[]>([]);
  const [serverErrors, setServerErrors] = useState<UserErrorLike[]>([]);
  const [saved, setSaved] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [issueNote, setIssueNote] = useState<string | null>(null);

  const schemaMarkers = useMemo(() => grammarMarkers(text), [text]);
  const markers = useMemo(
    () => [...schemaMarkers, ...serverMarkers],
    [schemaMarkers, serverMarkers],
  );
  const parsed = useMemo(() => parseGrammarYaml(text), [text]);
  const layers = useMemo(() => chainOf(grammar as ApiGrammarLayer), [grammar]);
  const resolved = useMemo(
    () => resolveLayers(layers, parsed.ok ? parsed.value : undefined),
    [layers, parsed],
  );
  const tree = useMemo(() => (resolved.ok ? buildGrammarTree(resolved) : null), [resolved]);

  const save = useMutation({
    mutationFn: (input: GrammarInput) => clientQuery(SaveGrammarDraftMutation, tenant, { input }),
  });

  const onSave = async () => {
    if (!parsed.ok) return;
    const body = parsed.value;
    const messageType =
      isObject(body) && typeof body.messageType === 'string'
        ? body.messageType
        : grammar.messageType;
    const result = await save.mutateAsync({
      id: grammar.id,
      editype: grammar.editype,
      messageType,
      ...(grammar.extends ? { extendsId: grammar.extends.id } : {}),
      body,
    });
    const { errors } = result.saveGrammarDraft;
    setServerErrors(errors);
    setServerMarkers(userErrorMarkers(text, errors));
    if (errors.length === 0) {
      setSaved(true);
      setSavedText(text);
      await queryClient.invalidateQueries({ queryKey: ['grammars', tenant] });
    }
  };

  /** "New draft" from a published grammar, or "extend" a shared pack (sets `extendsId`). */
  const onDerive = async (mode: 'draft' | 'extend') => {
    const base = isObject(grammar.body) ? grammar.body : {};
    const body =
      mode === 'draft'
        ? { ...base, version: grammar.version + 1 }
        : {
            grammar: 1,
            editype: base.editype ?? grammar.editype.toLowerCase(),
            messageType: `${grammar.messageType}_OVERLAY`,
            version: 1,
            extends: `${String(base.editype ?? grammar.editype.toLowerCase())}/${grammar.messageType}@${grammar.version}`,
          };
    const extendsId = mode === 'extend' ? grammar.id : grammar.extends?.id;
    const result = await save.mutateAsync({
      editype: grammar.editype,
      messageType: String(body.messageType ?? grammar.messageType),
      ...(extendsId ? { extendsId } : {}),
      body,
    });
    const created = result.saveGrammarDraft.grammar;
    setServerErrors(result.saveGrammarDraft.errors);
    if (created) router.push(`/t/${tenant}/config/grammars/${created.id}`);
  };

  /** After publishing, the cached grammar becomes the published version, so the editor locks. */
  const onPublished = async (published: PublishedGrammar) => {
    if (published.id !== grammar.id) {
      router.push(`/t/${tenant}/config/grammars/${published.id}`);
      return;
    }
    const body = parseGrammarYaml(savedText);
    queryClient.setQueryData<GrammarEditorResult>(['grammar', tenant, grammar.id], (old) =>
      old?.grammar
        ? {
            grammar: {
              ...old.grammar,
              ...published,
              ...(body.ok ? { body: body.value } : {}),
            },
          }
        : old,
    );
    await queryClient.invalidateQueries({ queryKey: ['grammars', tenant] });
  };

  const onSelectIssue = (issue: ParseIssue) => {
    const key = tree ? nodeKeyForIssue(tree, issue) : null;
    setSelectedKey(key);
    setIssueNote(
      key ? null : `No tree node matches ${issue.path ?? issue.recordId ?? 'this issue'}.`,
    );
  };

  const readOnlyReason = grammar.shared
    ? 'Shared pack: read-only.'
    : grammar.status !== 'DRAFT'
      ? `${grammar.status === 'PUBLISHED' ? 'Published' : 'Retired'} version: read-only.`
      : canEdit
        ? null
        : 'Your role can view this grammar but not edit it.';

  return (
    <>
      <div className="flex flex-wrap items-baseline gap-3">
        <h1 className="text-2xl font-semibold">
          {grammar.title ?? grammar.messageType}
          <ArchivedBadge archivedAt={grammar.archivedAt} />
        </h1>
        <span className="text-sm text-fg-muted">
          {grammar.editype.toLowerCase()} · {grammar.messageType} v{grammar.version} ·{' '}
          {grammar.status.toLowerCase()}
          {grammar.extends
            ? ` · extends ${grammar.extends.messageType} v${grammar.extends.version}`
            : ''}
        </span>
        {!grammar.shared && (
          <QueryArchiveActions
            kind="GRAMMAR"
            id={grammar.id}
            label={`${grammar.messageType} v${grammar.version}`}
            archivedAt={grammar.archivedAt}
            onChanged={() => {
              // CR-087: every version of the message type changes with it.
              void queryClient.invalidateQueries({ queryKey: ['grammar', tenant] });
              void queryClient.invalidateQueries({ queryKey: ['grammars', tenant] });
            }}
          />
        )}
      </div>
      {readOnlyReason && <p className="mt-1 text-sm">{readOnlyReason}</p>}
      <div className="mt-3 flex flex-wrap gap-2">
        {editable && (
          <Button onClick={onSave} disabled={!parsed.ok || save.isPending}>
            Save draft
          </Button>
        )}
        {editable && canPublish && (
          <PublishGrammar grammar={grammar} dirty={text !== savedText} onPublished={onPublished} />
        )}
        {!grammar.shared && grammar.status === 'PUBLISHED' && (
          <RoleGate capability="editGrammar">
            <Button variant="secondary" onClick={() => onDerive('draft')} disabled={save.isPending}>
              New draft
            </Button>
          </RoleGate>
        )}
        {grammar.shared && (
          <RoleGate capability="editGrammar">
            <Button
              variant="secondary"
              onClick={() => onDerive('extend')}
              disabled={save.isPending}
            >
              Extend
            </Button>
          </RoleGate>
        )}
        <Link
          href={`/t/${tenant}/config/grammars/${grammar.id}/reference`}
          className="self-center text-sm underline"
        >
          Reference page
        </Link>
      </div>
      <div aria-live="polite" className="mt-2 text-sm">
        {saved && <p>Draft saved.</p>}
        {!parsed.ok && <p>Fix the YAML syntax error to save and update the preview.</p>}
        {save.isError && <p role="alert">Saving failed: {save.error.message}</p>}
        {serverErrors.length > 0 && (
          <div role="alert">
            <p>The draft was not saved:</p>
            <ul className="list-disc pl-5">
              {serverErrors.map((e, i) => (
                <li key={i}>
                  {e.code}: {e.message}
                  {e.field?.length ? ` (${e.field.join('.')})` : ''}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
      <div className="mt-4 grid gap-4 xl:grid-cols-2">
        <section aria-labelledby="grammar-yaml-h" className="flex min-w-0 flex-col gap-2">
          <h2 id="grammar-yaml-h" className="text-lg font-semibold">
            YAML
          </h2>
          <YamlEditor
            value={text}
            onChange={(v) => {
              setText(v);
              setSaved(false);
              setServerMarkers([]);
            }}
            readOnly={!editable}
            markers={markers}
            label={`Grammar YAML for ${grammar.messageType}${editable ? '' : ' (read-only)'}`}
          />
          <p className="text-sm text-fg-muted" aria-live="polite">
            {markers.length === 0
              ? 'No schema problems.'
              : `${markers.length} problem${markers.length === 1 ? '' : 's'}: ${markers
                  .slice(0, 3)
                  .map((m) => `line ${m.startLine} ${m.message}`)
                  .join('; ')}`}
          </p>
        </section>
        <section aria-labelledby="grammar-tree-h" className="flex min-w-0 flex-col gap-2">
          <h2 id="grammar-tree-h" className="text-lg font-semibold">
            Tree preview
          </h2>
          {resolved.ok && tree ? (
            <GrammarTree tree={tree} selectedKey={selectedKey} onSelect={setSelectedKey} />
          ) : (
            <p role="status">The preview cannot be built: {resolved.ok ? '' : resolved.message}</p>
          )}
          {issueNote && <p className="text-sm">{issueNote}</p>}
        </section>
      </div>
      <RoleGate capability="editGrammar">
        <div className="mt-6">
          <ParseSample grammarId={grammar.id} onSelectIssue={onSelectIssue} />
        </div>
      </RoleGate>
    </>
  );
}
