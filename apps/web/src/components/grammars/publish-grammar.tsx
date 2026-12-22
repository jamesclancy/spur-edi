'use client';
import {
  Button,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogRoot,
  DialogTitle,
  DialogTrigger,
} from '@spur/ui';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { PublishGrammarMutation } from '../../lib/grammars/documents';
import type { UserErrorLike } from '../../lib/grammars/yaml';
import { clientQuery } from '../client-graphql';
import { useTenant } from '../providers';

export interface PublishedGrammar {
  id: string;
  version: number;
  status: 'DRAFT' | 'PUBLISHED' | 'RETIRED';
}

export interface PublishGrammarProps {
  grammar: { id: string; messageType: string; version: number };
  /** The editor holds changes that are not saved yet. */
  dirty: boolean;
  onPublished: (grammar: PublishedGrammar) => void;
}

/**
 * "Publish" for a draft (WP-516 AC6): a confirmation dialog, then `publishGrammar`. A returned
 * `UserError` stays in the dialog. The editor renders this only for drafts and Developer and up.
 */
export function PublishGrammar({ grammar, dirty, onPublished }: PublishGrammarProps) {
  const tenant = useTenant();
  const [open, setOpen] = useState(false);
  const [errors, setErrors] = useState<UserErrorLike[]>([]);
  const publish = useMutation({
    mutationFn: () => clientQuery(PublishGrammarMutation, tenant, { id: grammar.id }),
  });

  const onConfirm = async () => {
    setErrors([]);
    const result = await publish.mutateAsync().catch(() => null);
    if (!result) return;
    const { grammar: published, errors: userErrors } = result.publishGrammar;
    setErrors(userErrors);
    if (userErrors.length === 0 && published) {
      setOpen(false);
      onPublished(published);
    }
  };

  return (
    <DialogRoot
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setErrors([]);
          publish.reset();
        }
      }}
    >
      <DialogTrigger asChild>
        {/* SPEC-Q-170: publish only what was saved; nothing is saved implicitly. */}
        <Button
          variant="secondary"
          disabled={dirty}
          aria-describedby={dirty ? 'publish-hint' : undefined}
        >
          Publish
        </Button>
      </DialogTrigger>
      {dirty && (
        <span id="publish-hint" className="self-center text-sm">
          Save the draft before publishing.
        </span>
      )}
      <DialogContent>
        <DialogTitle className="text-lg font-semibold">
          Publish {grammar.messageType} v{grammar.version}?
        </DialogTitle>
        <DialogDescription className="mt-2 text-sm">
          The saved draft becomes the published version. Published versions are read-only; later
          changes need a new draft.
        </DialogDescription>
        {publish.isError && (
          <p role="alert" className="mt-3 text-sm">
            Publishing failed: {publish.error.message}
          </p>
        )}
        {errors.length > 0 && (
          <div role="alert" className="mt-3 text-sm">
            <p>The grammar was not published:</p>
            <ul className="list-disc pl-5">
              {errors.map((e, i) => (
                <li key={i}>
                  {e.code}: {e.message}
                  {e.field?.length ? ` (${e.field.join('.')})` : ''}
                </li>
              ))}
            </ul>
          </div>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <DialogClose asChild>
            <Button variant="secondary">Cancel</Button>
          </DialogClose>
          <Button onClick={onConfirm} disabled={publish.isPending}>
            Publish version {grammar.version}
          </Button>
        </div>
      </DialogContent>
    </DialogRoot>
  );
}
