'use client';
import {
  Button,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogRoot,
  DialogTitle,
  DialogTrigger,
  useCan,
} from '@spur/ui';
import { useMutation } from '@tanstack/react-query';
import { useId, useState } from 'react';
import type { PublishMappingMutation as PublishResult } from '../../gql/graphql';
import { lineDiff } from '../../lib/mappings/diff';
import { PublishMappingMutation, TestMappingMutation } from '../../lib/mappings/documents';
import type { UserErrorLike } from '../../lib/mappings/markers';
import { clientQuery } from '../client-graphql';
import { useTenant } from '../providers';

export type PublishedMapping = NonNullable<PublishResult['publishMapping']['mapping']>;

export interface PublishMappingProps {
  mappingId: string;
  name: string;
  /** Source of the current published version; null when nothing is published yet. */
  published: { version: number; source: string } | null;
  /** The saved draft. */
  draft: { version: number; source: string };
  /** The editor holds changes that are not saved yet. */
  dirty: boolean;
  onPublished: (mapping: PublishedMapping) => void;
}

/**
 * Publish dialog (REQ-SCR-011): the diff from the published version, a test run against the
 * draft, and Publish only when every case passes. With failing cases an admin may publish with a
 * recorded override reason; a developer cannot. The studio renders this for Developer and up.
 */
export function PublishMapping(props: PublishMappingProps) {
  const { mappingId, name, published, draft, dirty, onPublished } = props;
  const tenant = useTenant();
  const canOverride = useCan('overridePublish');
  const ids = { notes: useId(), reason: useId(), hint: useId() };
  const [open, setOpen] = useState(false);
  const [notes, setNotes] = useState('');
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<UserErrorLike[]>([]);
  const test = useMutation({
    mutationFn: () => clientQuery(TestMappingMutation, tenant, { mappingId, draft: true }),
  });
  const publish = useMutation({
    mutationFn: (vars: { notes: string | null; overrideReason: string | null }) =>
      clientQuery(PublishMappingMutation, tenant, { mappingId, ...vars }),
  });

  const report = test.data?.testMapping;
  const failing = report ? report.failed > 0 : false;
  const allowed = report !== undefined && (!failing || (canOverride && reason.trim() !== ''));
  const diff = lineDiff(published?.source ?? '', draft.source);

  const onConfirm = async () => {
    setErrors([]);
    const result = await publish
      .mutateAsync({
        notes: notes.trim() || null,
        overrideReason: failing ? reason.trim() : null,
      })
      .catch(() => null);
    if (!result) return;
    const { mapping, errors: userErrors } = result.publishMapping;
    setErrors(userErrors);
    if (userErrors.length === 0 && mapping) {
      setOpen(false);
      onPublished(mapping);
    }
  };

  return (
    <DialogRoot
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setErrors([]);
          setReason('');
          publish.reset();
          test.mutate();
        }
      }}
    >
      <DialogTrigger asChild>
        {/* SPEC-Q-170: publish only what was saved; nothing is saved implicitly. */}
        <Button
          variant="secondary"
          disabled={dirty}
          aria-describedby={dirty ? ids.hint : undefined}
        >
          Publish
        </Button>
      </DialogTrigger>
      {dirty && (
        <span id={ids.hint} className="self-center text-sm">
          Save the draft before publishing.
        </span>
      )}
      <DialogContent className="max-w-3xl">
        <DialogTitle className="text-lg font-semibold">
          Publish {name} v{draft.version}?
        </DialogTitle>
        <DialogDescription className="mt-2 text-sm">
          {published
            ? `Changes from published version ${published.version}:`
            : 'Nothing is published yet; the whole draft is new:'}
        </DialogDescription>
        <section
          aria-label="Diff from the published version"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable regions must be focusable
          tabIndex={0}
          className="mt-2 max-h-64 overflow-auto rounded border border-border p-2 text-xs"
        >
          <pre>
            {diff.map((d, i) => (
              <div key={i} data-op={d.op}>
                {d.op === '+' ? (
                  <ins>+ {d.text}</ins>
                ) : d.op === '-' ? (
                  <del>- {d.text}</del>
                ) : (
                  `  ${d.text}`
                )}
              </div>
            ))}
          </pre>
        </section>
        <div aria-live="polite" className="mt-3 text-sm">
          {test.isPending && <p>Running test cases…</p>}
          {test.isError && <p role="alert">The test run failed: {test.error.message}</p>}
          {report && !failing && <p>All {report.passed} test cases pass.</p>}
          {report && failing && (
            <p>
              {report.failed} of {report.passed + report.failed} test cases fail.{' '}
              {canOverride
                ? 'Publishing needs an override reason, which is recorded.'
                : 'Publishing is blocked while any test case fails; an admin can override it.'}
            </p>
          )}
        </div>
        <label htmlFor={ids.notes} className="mt-3 block text-sm font-medium">
          Release notes
        </label>
        <textarea
          id={ids.notes}
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          className="mt-1 w-full rounded border border-border bg-bg p-2 text-sm"
          rows={2}
        />
        {failing && canOverride && (
          <>
            <label htmlFor={ids.reason} className="mt-3 block text-sm font-medium">
              Override reason (required)
            </label>
            <textarea
              id={ids.reason}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              className="mt-1 w-full rounded border border-border bg-bg p-2 text-sm"
              rows={2}
              required
            />
          </>
        )}
        {publish.isError && (
          <p role="alert" className="mt-3 text-sm">
            Publishing failed: {publish.error.message}
          </p>
        )}
        {errors.length > 0 && (
          <div role="alert" className="mt-3 text-sm">
            <p>The mapping was not published:</p>
            <ul className="list-disc pl-5">
              {errors.map((e, i) => (
                <li key={i}>
                  {e.code}: {e.message}
                </li>
              ))}
            </ul>
          </div>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <DialogClose asChild>
            <Button variant="secondary">Cancel</Button>
          </DialogClose>
          <Button onClick={onConfirm} disabled={!allowed || publish.isPending}>
            Publish version {draft.version}
          </Button>
        </div>
      </DialogContent>
    </DialogRoot>
  );
}
