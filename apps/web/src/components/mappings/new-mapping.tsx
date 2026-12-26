'use client';
import {
  Button,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogRoot,
  DialogTitle,
  DialogTrigger,
  Input,
} from '@spur/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { type FormEvent, useId, useState } from 'react';
import type { Editype } from '../../gql/graphql';
import { SaveMappingDraftMutation } from '../../lib/mappings/documents';
import type { UserErrorLike } from '../../lib/mappings/markers';
import { mappingSkeleton } from '../../lib/mappings/types';
import { EDITYPES, editypeLabel } from '../../lib/routing-forms';
import { clientQuery } from '../client-graphql';
import { useTenant } from '../providers';

// Raw payloads have no grammar, so a mapping cannot read or write them.
const MAPPING_EDITYPES = EDITYPES.filter((e) => e !== 'RAW');
/** A mapping reads a parsed document, never a `template` one (write only, Q-744). */
const SOURCE_EDITYPES = MAPPING_EDITYPES.filter((e) => e !== 'TEMPLATE');

const select = 'h-9 rounded border border-border bg-bg px-2 text-sm';

/**
 * "New mapping" (WP-528): code, name and the from and to message types. Saves a draft holding the
 * `defineMapping` skeleton for the chosen types, then opens it in the studio. Developer and up.
 */
export function NewMapping() {
  const tenant = useTenant();
  const router = useRouter();
  const queryClient = useQueryClient();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [errors, setErrors] = useState<UserErrorLike[]>([]);
  const create = useMutation({
    mutationFn: (input: {
      code: string;
      name: string;
      fromEditype: Editype;
      fromMessageType: string;
      toEditype: Editype;
      toMessageType: string;
    }) =>
      clientQuery(SaveMappingDraftMutation, tenant, {
        input: {
          ...input,
          source: mappingSkeleton(
            { editype: input.fromEditype.toLowerCase(), messageType: input.fromMessageType },
            { editype: input.toEditype.toLowerCase(), messageType: input.toMessageType },
          ),
        },
      }),
  });

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setErrors([]);
    const data = new FormData(event.currentTarget);
    const text = (key: string) => String(data.get(key) ?? '').trim();
    const result = await create
      .mutateAsync({
        code: text('code'),
        name: text('name'),
        fromEditype: text('fromEditype') as Editype,
        fromMessageType: text('fromMessageType'),
        toEditype: text('toEditype') as Editype,
        toMessageType: text('toMessageType'),
      })
      .catch(() => null);
    if (!result) return;
    const { mapping, errors: userErrors } = result.saveMappingDraft;
    setErrors(userErrors);
    if (userErrors.length > 0 || !mapping) return;
    setOpen(false);
    await queryClient.invalidateQueries({ queryKey: ['mappings', tenant] });
    router.push(`/t/${tenant}/config/mappings/${mapping.id}`);
  };

  const field = (name: string, label: string, placeholder?: string) => (
    <div className="flex flex-col gap-1">
      <label htmlFor={`${id}-${name}`} className="font-medium">
        {label}
      </label>
      <Input id={`${id}-${name}`} name={name} required placeholder={placeholder} />
    </div>
  );
  const editype = (
    name: string,
    label: string,
    initial: Editype,
    editypes: readonly Editype[] = MAPPING_EDITYPES,
  ) => (
    <div className="flex flex-col gap-1">
      <label htmlFor={`${id}-${name}`} className="font-medium">
        {label}
      </label>
      <select id={`${id}-${name}`} name={name} defaultValue={initial} className={select}>
        {editypes.map((e) => (
          <option key={e} value={e}>
            {editypeLabel(e.toLowerCase())}
          </option>
        ))}
      </select>
    </div>
  );

  return (
    <DialogRoot
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setErrors([]);
          create.reset();
        }
      }}
    >
      <DialogTrigger asChild>
        <Button>New mapping</Button>
      </DialogTrigger>
      <DialogContent className="max-w-lg">
        <DialogTitle className="text-lg font-semibold">New mapping</DialogTitle>
        <DialogDescription className="mt-1 text-sm">
          Creates a draft from a skeleton for the chosen message types.
        </DialogDescription>
        <form onSubmit={submit} className="mt-3 grid grid-cols-2 gap-3 text-sm">
          {field('code', 'Code', 'ORDERS-TO-JSON')}
          {field('name', 'Name')}
          {editype('fromEditype', 'From editype', 'EDIFACT', SOURCE_EDITYPES)}
          {field('fromMessageType', 'From message type', 'ORDERS_D96A')}
          {editype('toEditype', 'To editype', 'JSON')}
          {field('toMessageType', 'To message type', 'acme_order_v1')}
          <div aria-live="polite" className="col-span-2">
            {create.isError && <p>Creating the mapping failed: {create.error.message}</p>}
            {errors.length > 0 && (
              <ul className="list-disc pl-5" data-testid="new-mapping-errors">
                {errors.map((e, i) => (
                  <li key={i}>
                    {e.code}: {e.message}
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="col-span-2 flex justify-end gap-2">
            <DialogClose asChild>
              <Button variant="secondary">Cancel</Button>
            </DialogClose>
            <Button type="submit" disabled={create.isPending}>
              Create draft
            </Button>
          </div>
        </form>
      </DialogContent>
    </DialogRoot>
  );
}
