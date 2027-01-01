'use client';
import type { GeneratedCodeList } from '@spur/grammar';
import {
  Button,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogRoot,
  DialogTitle,
  DialogTrigger,
  Input,
  useCan,
} from '@spur/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import type { Editype, GrammarInput } from '../../gql/graphql';
import {
  GrammarEditorQuery,
  GrammarListQuery,
  SaveGrammarDraftMutation,
} from '../../lib/grammars/documents';
import { createDirectoryReader, type DirectoryReader } from '../../lib/grammars/edifact/client';
import { draftFromBuilt, existingGrammar } from '../../lib/grammars/edifact-import';
import {
  blankGrammar,
  copyGrammar,
  importTemplate,
  type SaveError,
  splitSaveErrors,
  TEMPLATE_MAX_BYTES,
  type TemplateImport,
} from '../../lib/grammars/new-grammar';
import { EXTRA_HELP } from '../../lib/help-links';
import { EDITYPES, editypeLabel } from '../../lib/routing-forms';
import { clientQuery } from '../client-graphql';
import { HelpLink } from '../help-link';
import { useTenant } from '../providers';
import { EdifactImportFields } from './edifact-import';
import { SaveCodeLists } from './save-code-lists';

type Mode = 'blank' | 'copy' | 'import' | 'edifact';

/** A grammar of the list the user can copy. */
export interface CopyChoice {
  id: string;
  editype: Editype;
  messageType: string;
  version: number;
  status: string;
  shared: boolean;
}

const MODES: { id: Mode; label: string }[] = [
  { id: 'blank', label: 'Blank grammar' },
  { id: 'copy', label: 'Copy of an existing grammar' },
  { id: 'import', label: 'Import an X12 template' },
  { id: 'edifact', label: 'Import a UN/EDIFACT directory' },
];

const errorText = (e: SaveError) => `${e.code}: ${e.message}`;

/** A draft saved from an import that brings code lists: the dialog's result step (WP-916). */
interface SavedImport {
  id: string;
  label: string;
  /** What defines the code lists: the X12 template or the directory's message. */
  source: 'template' | 'message';
  codeLists: GeneratedCodeList[];
}

/** The tenant's grammar an EDIFACT import would duplicate (WP-918 deliverable 4). */
interface Duplicate {
  id: string;
  label: string;
}

/** What a save sends, and the code lists the result step then offers. */
interface DraftPlan {
  input: GrammarInput;
  label?: string;
  source?: SavedImport['source'];
  codeLists?: GeneratedCodeList[];
}

/**
 * "New grammar" on the grammar list (WP-825, REQ-WEB-011): a blank grammar, a copy, an X12
 * template, or one message of a UN/EDIFACT directory (WP-918), imported in the browser and saved
 * as the tenant's draft through `saveGrammarDraft`; the editor then opens on it. The list renders
 * this for Developer and Admin only (REQ-WEB-004).
 */
export function NewGrammar({ grammars }: { grammars: readonly CopyChoice[] }) {
  const tenant = useTenant();
  const router = useRouter();
  const queryClient = useQueryClient();
  const ids = useId();
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<Mode>('blank');
  const [editype, setEditype] = useState<Editype>('EDIFACT');
  const [messageType, setMessageType] = useState('');
  const [sourceId, setSourceId] = useState('');
  const [template, setTemplate] = useState<TemplateImport | null>(null);
  const [fileNote, setFileNote] = useState<string | null>(null);
  const [errors, setErrors] = useState<SaveError[]>([]);
  const [saved, setSaved] = useState<SavedImport | null>(null);
  const [edifactType, setEdifactType] = useState<string | null>(null);
  const [duplicate, setDuplicate] = useState<Duplicate | null>(null);
  // WP-917's worker starts on the first directory read and stops with the dialog.
  const reader = useRef<DirectoryReader | null>(null);
  const directoryReader = () => {
    reader.current ??= createDirectoryReader();
    return reader.current;
  };
  const dropReader = () => {
    reader.current?.dispose();
    reader.current = null;
  };
  useEffect(() => dropReader, []);
  const openDraft = (id: string) => {
    setOpen(false);
    dropReader();
    router.push(`/t/${tenant}/config/grammars/${id}`);
  };
  const save = useMutation({
    mutationFn: async (): Promise<SaveError[]> => {
      setDuplicate(null);
      const plan = await draftInput();
      if ('errors' in plan) return plan.errors;
      if ('duplicate' in plan) {
        setDuplicate(plan.duplicate);
        return [];
      }
      const result = await clientQuery(SaveGrammarDraftMutation, tenant, { input: plan.input });
      const { grammar, errors: userErrors } = result.saveGrammarDraft;
      if (userErrors.length === 0 && grammar) {
        await queryClient.invalidateQueries({ queryKey: ['grammars', tenant] });
        if (plan.codeLists && plan.codeLists.length > 0) {
          // The result step: the import's code lists can be saved too before the editor opens.
          setSaved({
            id: grammar.id,
            label: `${plan.label} v${grammar.version}`,
            source: plan.source ?? 'template',
            codeLists: plan.codeLists,
          });
        } else openDraft(grammar.id);
      }
      return userErrors;
    },
    onSuccess: setErrors,
  });

  const reset = () => {
    setMode('blank');
    setEditype('EDIFACT');
    setMessageType('');
    setSourceId('');
    setTemplate(null);
    setFileNote(null);
    setErrors([]);
    setSaved(null);
    setEdifactType(null);
    setDuplicate(null);
    dropReader();
    save.reset();
  };

  /** The `saveGrammarDraft` input of the chosen way, or errors to show without calling it. */
  async function draftInput(): Promise<
    DraftPlan | { errors: SaveError[] } | { duplicate: Duplicate }
  > {
    if (mode === 'import') {
      if (template?.ok !== true) {
        return {
          errors: [{ code: 'CONFIG_INVALID', message: 'Choose a template without problems' }],
        };
      }
      // The body is the importer's grammar as it is, the same as the CLI writes (REQ-GRM-020).
      const { grammar } = template;
      return {
        input: { editype: 'X12', messageType: grammar.messageType, body: grammar },
        label: `x12 ${grammar.messageType}`,
        source: 'template',
        codeLists: template.codeLists,
      };
    }
    if (mode === 'edifact') return edifactInput();
    const name = messageType.trim();
    if (mode === 'blank') {
      return { input: { editype, messageType: name, body: blankGrammar(editype, name) } };
    }
    const result = await clientQuery(GrammarEditorQuery, tenant, { id: sourceId });
    const source = result.grammar;
    if (!source) {
      return { errors: [{ code: 'NOT_FOUND', message: 'The grammar to copy was not found' }] };
    }
    const { body, extendsId } = copyGrammar(source, name);
    return {
      input: {
        editype: source.editype,
        messageType: name,
        ...(extendsId ? { extendsId } : {}),
        body,
      },
    };
  }

  /**
   * The chosen directory message as the tenant's own EDIFACT draft (WP-918, Q-1095): the body is
   * the generated grammar as it is. A tenant grammar of that message type is named instead, and
   * nothing is saved (deliverable 4). Only the chosen message's grammar and code lists leave the
   * worker; the files themselves never leave the browser (AC5).
   */
  async function edifactInput(): Promise<
    DraftPlan | { errors: SaveError[] } | { duplicate: Duplicate }
  > {
    if (edifactType === null) {
      return { errors: [{ code: 'CONFIG_INVALID', message: 'Choose a message type' }] };
    }
    const draft = draftFromBuilt(await directoryReader().build(edifactType));
    const { grammars: listed } = await clientQuery(GrammarListQuery, tenant, {
      editype: 'EDIFACT',
      search: draft.messageType,
      // Q-1208: an archived grammar does not block the import.
      includeArchived: false,
    });
    const found = existingGrammar(listed, draft.messageType);
    if (found) {
      return {
        duplicate: {
          id: found.id,
          label: `edifact ${found.messageType} v${found.version} (${found.status.toLowerCase()})`,
        },
      };
    }
    return {
      input: { editype: 'EDIFACT', messageType: draft.messageType, body: draft.body },
      label: `edifact ${draft.messageType}`,
      source: 'message',
      codeLists: draft.codeLists,
    };
  }

  const onFile = async (file: File | undefined) => {
    setTemplate(null);
    setErrors([]);
    if (!file) {
      setFileNote(null);
      return;
    }
    if (file.size > TEMPLATE_MAX_BYTES) {
      setFileNote(`The file is larger than ${TEMPLATE_MAX_BYTES} bytes.`);
      return;
    }
    if (file.name.toLowerCase().endsWith('.csv')) {
      // SPEC-Q-1080: only the JSON template exists so far.
      setFileNote('Only the JSON template is supported; the CSV form is not.');
      return;
    }
    setFileNote(null);
    setTemplate(importTemplate(await file.text()));
  };

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    setErrors([]);
    save.mutate();
  };

  const split = splitSaveErrors(errors);
  const needsName = mode !== 'import' && mode !== 'edifact';
  const ready =
    mode === 'import'
      ? template?.ok === true
      : mode === 'edifact'
        ? edifactType !== null
        : messageType.trim() !== '' && (mode === 'blank' || sourceId !== '');
  const typeId = `${ids}-type`;
  const typeErrId = `${ids}-type-err`;

  return (
    <DialogRoot
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) reset();
        else dropReader();
      }}
    >
      <DialogTrigger asChild>
        <Button>New grammar</Button>
      </DialogTrigger>
      <DialogContent>
        <DialogTitle className="text-lg font-semibold">New grammar</DialogTitle>
        <DialogDescription className="mt-2 text-sm">
          Saves a draft and opens it in the grammar editor. The server numbers the version.
        </DialogDescription>
        <p className="mt-1">
          <HelpLink target={EXTRA_HELP.newGrammar} />
        </p>
        {saved ? (
          <DraftSaved saved={saved} onOpen={() => openDraft(saved.id)} />
        ) : (
          <form onSubmit={onSubmit} className="mt-3 flex flex-col gap-3">
            <fieldset className="flex flex-col gap-1">
              <legend className="text-sm font-medium">Start from</legend>
              {MODES.map((m) => (
                <label key={m.id} className="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    name={`${ids}-mode`}
                    value={m.id}
                    checked={mode === m.id}
                    onChange={() => {
                      setMode(m.id);
                      setErrors([]);
                      setDuplicate(null);
                    }}
                  />
                  {m.label}
                </label>
              ))}
            </fieldset>

            {mode === 'blank' && (
              <label className="flex flex-col gap-1 text-sm">
                Editype
                <select
                  className="rounded border border-border bg-bg px-2 py-1"
                  value={editype}
                  onChange={(e) => setEditype(e.target.value as Editype)}
                >
                  {EDITYPES.map((e) => (
                    <option key={e} value={e}>
                      {editypeLabel(e.toLowerCase())}
                    </option>
                  ))}
                </select>
              </label>
            )}

            {mode === 'copy' && (
              <label className="flex flex-col gap-1 text-sm">
                Grammar to copy
                <select
                  className="rounded border border-border bg-bg px-2 py-1"
                  value={sourceId}
                  onChange={(e) => {
                    setSourceId(e.target.value);
                    const source = grammars.find((g) => g.id === e.target.value);
                    if (source && messageType.trim() === '') setMessageType(source.messageType);
                  }}
                >
                  <option value="">Choose a grammar</option>
                  {grammars.map((g) => (
                    <option key={g.id} value={g.id}>
                      {`${g.editype.toLowerCase()} ${g.messageType} v${g.version} (${g.status.toLowerCase()}${g.shared ? ', shared pack' : ''})`}
                    </option>
                  ))}
                </select>
              </label>
            )}

            {mode === 'import' && (
              <ImportFields template={template} fileNote={fileNote} onFile={onFile} />
            )}

            {mode === 'edifact' && (
              <EdifactImportFields
                reader={directoryReader}
                onPick={(picked) => {
                  setEdifactType(picked);
                  setDuplicate(null);
                  setErrors([]);
                }}
              />
            )}

            {needsName && (
              <div className="flex flex-col gap-1 text-sm">
                <label htmlFor={typeId}>Message type</label>
                <Input
                  id={typeId}
                  value={messageType}
                  onChange={(e) => setMessageType(e.target.value)}
                  aria-invalid={split.messageType.length > 0 || undefined}
                  aria-describedby={split.messageType.length > 0 ? typeErrId : undefined}
                />
                {split.messageType.length > 0 && (
                  <p id={typeErrId} className="text-sm">
                    {split.messageType.map(errorText).join(' ')}
                  </p>
                )}
              </div>
            )}

            {duplicate && (
              <div role="alert" className="flex flex-col gap-2 text-sm">
                <p>
                  The tenant already has {duplicate.label}. Nothing was saved; open that grammar to
                  change it.
                </p>
                <div>
                  <Button type="button" variant="secondary" onClick={() => openDraft(duplicate.id)}>
                    Open the existing grammar
                  </Button>
                </div>
              </div>
            )}
            {save.isError && (
              <p role="alert" className="text-sm">
                Saving failed: {save.error.message}
              </p>
            )}
            {errors.length > 0 && (
              <div role="alert" className="text-sm">
                <p>The draft was not saved:</p>
                <ul className="list-disc pl-5">
                  {(needsName ? split.other : errors).map((e, i) => (
                    <li key={i}>
                      {errorText(e)}
                      {e.field?.length ? ` (${e.field.join('.')})` : ''}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <div className="mt-1 flex justify-end gap-2">
              <DialogClose asChild>
                <Button variant="secondary">Cancel</Button>
              </DialogClose>
              <Button type="submit" disabled={!ready || save.isPending}>
                Create draft
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </DialogRoot>
  );
}

/** The code lists of an import, by code. */
const listNames = (lists: readonly GeneratedCodeList[]) =>
  `${lists.length} code list${lists.length === 1 ? '' : 's'} (${lists.map((l) => l.code).join(', ')})`;

/**
 * The result step of an import that brings code lists (WP-916, WP-918): the draft is saved; a
 * Developer or Admin may also save the code lists (REQ-CL-001, REQ-WEB-004), then open the draft.
 */
function DraftSaved({ saved, onOpen }: { saved: SavedImport; onOpen: () => void }) {
  const canSaveLists = useCan('editCodeList');
  return (
    <div className="mt-3 flex flex-col gap-3 text-sm">
      <p role="status">Draft saved: {saved.label}.</p>
      <p>
        The {saved.source === 'message' ? 'message also uses' : 'template also defines'}{' '}
        {listNames(saved.codeLists)}. They are not part of the draft
        {canSaveLists
          ? '; save them to the tenant here, or later on the Code lists screen.'
          : ': create them on the Code lists screen.'}
      </p>
      {canSaveLists && <SaveCodeLists lists={saved.codeLists} />}
      <div className="mt-1 flex justify-end gap-2">
        <Button onClick={onOpen}>Open the draft</Button>
      </div>
    </div>
  );
}

function ImportFields({
  template,
  fileNote,
  onFile,
}: {
  template: TemplateImport | null;
  fileNote: string | null;
  onFile: (file: File | undefined) => void;
}) {
  return (
    <>
      <label className="flex flex-col gap-1 text-sm">
        X12 template (JSON)
        <input
          type="file"
          accept=".json,application/json"
          onChange={(e) => onFile(e.target.files?.[0])}
        />
      </label>
      <p className="text-sm text-fg-muted">
        The template is read in your browser and never uploaded. Spur ships no X12 transaction sets;
        you supply the definition.
      </p>
      {fileNote && (
        <p role="alert" className="text-sm">
          {fileNote}
        </p>
      )}
      {template?.ok === false && (
        <div role="alert" className="text-sm">
          <p>
            The template has {template.problems.length} problem
            {template.problems.length === 1 ? '' : 's'}; nothing is saved.
          </p>
          <ul className="list-disc pl-5">
            {template.problems.map((p, i) => (
              <li key={i}>
                Row {p.row}
                {p.field ? `, field ${p.field}` : ''}: {p.message}
              </li>
            ))}
          </ul>
        </div>
      )}
      {template?.ok === true && (
        <div role="status" className="text-sm">
          <p>
            Ready: x12 {template.grammar.messageType} v{template.grammar.version}
            {template.grammar.title ? `, ${template.grammar.title}` : ''}.
          </p>
          {template.codeLists.length > 0 && (
            // SPEC-Q-1103: the draft holds the grammar only; WP-916 offers the code lists once it is
            // saved, or they are created on the Code lists screen.
            <p>
              The template also defines {listNames(template.codeLists)}. They are not saved with the
              draft; the next step can save them, or create them on the Code lists screen.
            </p>
          )}
        </div>
      )}
    </>
  );
}
