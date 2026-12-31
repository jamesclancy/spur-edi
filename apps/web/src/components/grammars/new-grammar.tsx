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
import { type FormEvent, useId, useState } from 'react';
import type { Editype, GrammarInput } from '../../gql/graphql';
import { GrammarEditorQuery, SaveGrammarDraftMutation } from '../../lib/grammars/documents';
import {
  blankGrammar,
  copyGrammar,
  importTemplate,
  type SaveError,
  splitSaveErrors,
  TEMPLATE_MAX_BYTES,
  type TemplateImport,
} from '../../lib/grammars/new-grammar';
import { EDITYPES, editypeLabel } from '../../lib/routing-forms';
import { clientQuery } from '../client-graphql';
import { useTenant } from '../providers';
import { SaveCodeLists } from './save-code-lists';

type Mode = 'blank' | 'copy' | 'import';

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
];

const errorText = (e: SaveError) => `${e.code}: ${e.message}`;

/** A draft saved from a template that defines code lists: the dialog's result step (WP-916). */
interface SavedImport {
  id: string;
  label: string;
  codeLists: GeneratedCodeList[];
}

/**
 * "New grammar" on the grammar list (WP-825, REQ-WEB-011): a blank grammar, a copy, or an X12
 * template imported in the browser, saved as a draft through `saveGrammarDraft`; the editor then
 * opens on it. The list renders this for Developer and Admin only (REQ-WEB-004).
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
  const openDraft = (id: string) => {
    setOpen(false);
    router.push(`/t/${tenant}/config/grammars/${id}`);
  };
  const save = useMutation({
    mutationFn: async (): Promise<SaveError[]> => {
      const input = await draftInput();
      if ('errors' in input) return input.errors;
      const result = await clientQuery(SaveGrammarDraftMutation, tenant, { input });
      const { grammar, errors: userErrors } = result.saveGrammarDraft;
      if (userErrors.length === 0 && grammar) {
        await queryClient.invalidateQueries({ queryKey: ['grammars', tenant] });
        if (mode === 'import' && template?.ok === true && template.codeLists.length > 0) {
          // The result step: the template's code lists can be saved too before the editor opens.
          const { messageType, version } = template.grammar;
          setSaved({
            id: grammar.id,
            label: `x12 ${messageType} v${version}`,
            codeLists: template.codeLists,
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
    save.reset();
  };

  /** The `saveGrammarDraft` input of the chosen way, or errors to show without calling it. */
  async function draftInput(): Promise<GrammarInput | { errors: SaveError[] }> {
    if (mode === 'import') {
      if (template?.ok !== true) {
        return {
          errors: [{ code: 'CONFIG_INVALID', message: 'Choose a template without problems' }],
        };
      }
      // The body is the importer's grammar as it is, the same as the CLI writes (REQ-GRM-020).
      const { grammar } = template;
      return { editype: 'X12', messageType: grammar.messageType, body: grammar };
    }
    const name = messageType.trim();
    if (mode === 'blank') return { editype, messageType: name, body: blankGrammar(editype, name) };
    const result = await clientQuery(GrammarEditorQuery, tenant, { id: sourceId });
    const source = result.grammar;
    if (!source) {
      return { errors: [{ code: 'NOT_FOUND', message: 'The grammar to copy was not found' }] };
    }
    const { body, extendsId } = copyGrammar(source, name);
    return {
      editype: source.editype,
      messageType: name,
      ...(extendsId ? { extendsId } : {}),
      body,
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
  const needsName = mode !== 'import';
  const ready =
    mode === 'import'
      ? template?.ok === true
      : messageType.trim() !== '' && (mode === 'blank' || sourceId !== '');
  const typeId = `${ids}-type`;
  const typeErrId = `${ids}-type-err`;

  return (
    <DialogRoot
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) reset();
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

/** The code lists of a template, by code. */
const listNames = (lists: readonly GeneratedCodeList[]) =>
  `${lists.length} code list${lists.length === 1 ? '' : 's'} (${lists.map((l) => l.code).join(', ')})`;

/**
 * The result step of an import whose template defines code lists (WP-916): the draft is saved;
 * a Developer or Admin may also save the code lists (REQ-CL-001, REQ-WEB-004), then open the draft.
 */
function DraftSaved({ saved, onOpen }: { saved: SavedImport; onOpen: () => void }) {
  const canSaveLists = useCan('editCodeList');
  return (
    <div className="mt-3 flex flex-col gap-3 text-sm">
      <p role="status">Draft saved: {saved.label}.</p>
      <p>
        The template also defines {listNames(saved.codeLists)}. They are not part of the draft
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
