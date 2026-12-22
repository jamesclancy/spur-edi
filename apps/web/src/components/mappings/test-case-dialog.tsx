'use client';
import {
  Button,
  cn,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogRoot,
  DialogTitle,
  DialogTrigger,
  focusRing,
  Input,
} from '@spur/ui';
import { useMutation } from '@tanstack/react-query';
import { type FormEvent, useId, useState } from 'react';
import type { UpsertMappingTestCaseMutation as UpsertResult } from '../../gql/graphql';
import { UpsertMappingTestCaseMutation } from '../../lib/mappings/documents';
import type { UserErrorLike } from '../../lib/mappings/markers';
import { parseCtxFixture, saveTestCase } from '../../lib/mappings/test-cases';
import { CreateConfigUploadMutation } from '../../lib/routing-documents';
import { clientQuery } from '../client-graphql';
import { useTenant } from '../providers';

export type SavedTestCase = NonNullable<UpsertResult['upsertMappingTestCase']['testCase']>;

export interface TestCaseDialogProps {
  mappingId: string;
  /** The case to edit; omitted to add one. */
  existing?: { id: string; name: string; ctxFixture: unknown };
  onSaved: (testCase: SavedTestCase) => void;
}

/**
 * Add or edit a test case (WP-528, REQ-API-005, REQ-SCR-011): name, input and expected files
 * staged through `createUpload`, and the `ctxFixture` JSON, which is checked before anything is
 * sent. Rendered for Developer and up.
 */
export function TestCaseDialog({ mappingId, existing, onSaved }: TestCaseDialogProps) {
  const tenant = useTenant();
  const ids = { name: useId(), input: useId(), expected: useId(), fixture: useId(), err: useId() };
  const initialFixture = () =>
    existing ? JSON.stringify(existing.ctxFixture ?? {}, null, 2) : '{}';
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(existing?.name ?? '');
  const [fixture, setFixture] = useState(initialFixture);
  const [problem, setProblem] = useState<string | null>(null);
  const [chosen, setChosen] = useState<{ input: File | null; expected: File | null }>({
    input: null,
    expected: null,
  });
  const [errors, setErrors] = useState<UserErrorLike[]>([]);
  const save = useMutation({
    mutationFn: (form: { input: File | null; expected: File | null }) =>
      saveTestCase(
        { ...(existing ? { id: existing.id } : {}), mappingId, name, ctxFixture: fixture, ...form },
        {
          createUpload: async (purpose, filename) =>
            (await clientQuery(CreateConfigUploadMutation, tenant, { purpose, filename }))
              .createUpload,
          put: (url, init) => fetch(url, init),
          upsert: async (input) =>
            (await clientQuery(UpsertMappingTestCaseMutation, tenant, { input }))
              .upsertMappingTestCase,
        },
      ),
  });

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setErrors([]);
    // Checked here too, so an invalid fixture never starts an upload.
    const checked = parseCtxFixture(fixture);
    if (!checked.ok) {
      setProblem(checked.message);
      return;
    }
    setProblem(null);
    const outcome = await save.mutateAsync(chosen).catch(() => null);
    if (!outcome) return;
    if (!outcome.ok) {
      setProblem(outcome.message);
      return;
    }
    const { testCase, errors: userErrors } = outcome.result;
    setErrors(userErrors);
    if (userErrors.length === 0 && testCase) {
      setOpen(false);
      onSaved(testCase);
    }
  };

  const title = existing ? `Edit test case ${existing.name}` : 'Add test case';
  return (
    <DialogRoot
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setName(existing?.name ?? '');
          setFixture(initialFixture());
          setProblem(null);
          setErrors([]);
          setChosen({ input: null, expected: null });
          save.reset();
        }
      }}
    >
      <DialogTrigger asChild>
        <Button
          variant={existing ? 'ghost' : 'secondary'}
          aria-label={existing ? `Edit ${existing.name}` : undefined}
        >
          {existing ? 'Edit' : 'Add test case'}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-xl">
        <DialogTitle className="text-lg font-semibold">{title}</DialogTitle>
        <DialogDescription className="mt-1 text-sm">
          {existing
            ? 'Choose a file only to replace it; the case keeps its other files.'
            : 'The input is run through the mapping and compared with the expected output.'}
        </DialogDescription>
        <form onSubmit={submit} className="mt-3 flex flex-col gap-3 text-sm" noValidate>
          <div className="flex flex-col gap-1">
            <label htmlFor={ids.name} className="font-medium">
              Name
            </label>
            <Input id={ids.name} value={name} required onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor={ids.input} className="font-medium">
              Input file
            </label>
            <input
              id={ids.input}
              type="file"
              onChange={(e) => setChosen((c) => ({ ...c, input: e.target.files?.[0] ?? null }))}
              className={cn('text-sm', focusRing)}
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor={ids.expected} className="font-medium">
              Expected output file
            </label>
            <input
              id={ids.expected}
              type="file"
              onChange={(e) => setChosen((c) => ({ ...c, expected: e.target.files?.[0] ?? null }))}
              className={cn('text-sm', focusRing)}
            />
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor={ids.fixture} className="font-medium">
              Context fixture (JSON)
            </label>
            <textarea
              id={ids.fixture}
              value={fixture}
              onChange={(e) => setFixture(e.target.value)}
              aria-invalid={problem ? true : undefined}
              aria-describedby={problem ? ids.err : undefined}
              rows={6}
              spellCheck={false}
              className="w-full rounded border border-border bg-bg p-2 font-mono text-xs"
            />
          </div>
          <div aria-live="polite">
            {problem && (
              <p id={ids.err} data-testid="test-case-problem">
                {problem}
              </p>
            )}
            {save.isError && <p>Saving the test case failed: {save.error.message}</p>}
            {errors.length > 0 && (
              <ul className="list-disc pl-5" data-testid="test-case-errors">
                {errors.map((e, i) => (
                  <li key={i}>
                    {e.code}: {e.message}
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="flex justify-end gap-2">
            <DialogClose asChild>
              <Button variant="secondary">Cancel</Button>
            </DialogClose>
            <Button type="submit" disabled={save.isPending}>
              {save.isPending ? 'Saving…' : 'Save test case'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </DialogRoot>
  );
}
