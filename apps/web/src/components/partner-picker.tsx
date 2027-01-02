'use client';
import { cn, type DataTableFilter, type DataTableFilterField, Input } from '@spur/ui';
import { useQuery } from '@tanstack/react-query';
import { type KeyboardEvent, useEffect, useRef, useState } from 'react';
import { PartnerPickerPartnerQuery, PartnerPickerSearchQuery } from '../lib/monitoring-queries';
import { clientQuery } from './client-graphql';
import { useTenant } from './providers';
import { useDebounced } from './use-debounced';

export interface PartnerOption {
  id: string;
  code: string;
  name: string;
}

export const partnerLabel = (p: PartnerOption) => `${p.code} · ${p.name}`;

/** What the picker's text stands for: a filter value, a search still out, or several partners. */
export type PartnerResolution =
  { kind: 'value'; value: string } | { kind: 'pending' } | { kind: 'ambiguous' };

/**
 * The filter value for the picker's text (WP-856): the picked partner's id while its label is
 * shown; else, from the server's matches for this very text (`undefined` while the search is
 * out), the partner whose code, name or label it equals, or the only match. With no match the text
 * itself is the value, so a pasted partner id still filters. Several matches, none exact, are
 * never sent as an id: the user picks one.
 */
export function resolvePartner(
  text: string,
  picked: PartnerOption | null,
  matches: readonly PartnerOption[] | undefined,
): PartnerResolution {
  const t = text.trim();
  if (!t) return { kind: 'value', value: '' };
  if (picked && t === partnerLabel(picked)) return { kind: 'value', value: picked.id };
  if (matches === undefined) return { kind: 'pending' };
  const lower = t.toLowerCase();
  const exact = matches.filter((p) =>
    [p.code, p.name, partnerLabel(p)].some((v) => v.toLowerCase() === lower),
  );
  const only = exact.length === 1 ? exact[0] : matches.length === 1 ? matches[0] : undefined;
  if (only) return { kind: 'value', value: only.id };
  return matches.length === 0 ? { kind: 'value', value: t } : { kind: 'ambiguous' };
}

/**
 * The list screens' partner filter (WP-856): an ARIA combobox that searches partners by code or
 * name on the server as the user types, and submits the chosen partner's id in a hidden field
 * named `field.name`, so the URL keeps `partnerId` as before.
 */
export function PartnerPicker({ id, name, defaultValue }: DataTableFilterField) {
  const tenant = useTenant();
  const [text, setText] = useState(defaultValue);
  const [picked, setPicked] = useState<PartnerOption | null>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  // Set once the user edits the text; until then it is the URL's id or that partner's label.
  const [dirty, setDirty] = useState(false);
  // Apply was pressed while the search was out; submit once it answers.
  const [waiting, setWaiting] = useState(false);
  // Apply was pressed with text matching several partners.
  const [blocked, setBlocked] = useState(false);
  const hidden = useRef<HTMLInputElement>(null);
  const isLabel = (t: string) => picked !== null && t === partnerLabel(picked);
  const term = useDebounced(text.trim());
  const typed = dirty && term.length > 0 && !isLabel(term);
  const current = useQuery({
    queryKey: ['PartnerPickerPartner', tenant, defaultValue],
    queryFn: () => clientQuery(PartnerPickerPartnerQuery, tenant, { id: defaultValue }),
    enabled: defaultValue !== '',
    staleTime: 60_000,
  });
  const found = current.data?.partner;
  useEffect(() => {
    // Name the URL's partner, unless the user has already typed over its id.
    if (!found) return;
    setText((t) => (t === defaultValue ? partnerLabel(found) : t));
    setPicked((p) => p ?? found);
  }, [found, defaultValue]);
  const search = useQuery({
    queryKey: ['PartnerPickerSearch', tenant, term],
    queryFn: () => clientQuery(PartnerPickerSearchQuery, tenant, { search: term }),
    enabled: typed,
    staleTime: 30_000,
    // A held-back Apply waits on this answer; after a failure the text goes through as typed.
    retry: false,
  });
  // Matches count only once they answer the text as it stands.
  const fresh = term === text.trim();
  const answered = fresh && typed && (search.data !== undefined || search.isError);
  const results = answered ? (search.data?.partners.edges ?? []).map((e) => e.node) : [];
  const resolution = resolvePartner(
    text,
    picked,
    !dirty || answered || isLabel(text.trim()) ? results : undefined,
  );
  const resolutionRef = useRef(resolution);
  resolutionRef.current = resolution;
  useEffect(() => {
    // The DataTable form submits on Apply; hold it back until the text names a value.
    const form = hidden.current?.form;
    if (!form) return;
    const onSubmit = (event: Event) => {
      const r = resolutionRef.current;
      if (r.kind === 'value') return;
      event.preventDefault();
      event.stopPropagation();
      if (r.kind === 'pending') setWaiting(true);
      else setBlocked(true);
    };
    form.addEventListener('submit', onSubmit);
    return () => form.removeEventListener('submit', onSubmit);
  }, []);
  useEffect(() => {
    if (!waiting || resolution.kind === 'pending') return;
    setWaiting(false);
    if (resolution.kind === 'ambiguous') setBlocked(true);
    else hidden.current?.form?.requestSubmit();
  }, [waiting, resolution.kind]);
  // Closing the list (Escape, or leaving the field to apply) keeps the results for the value.
  const matches = open ? results : [];
  const expanded = matches.length > 0;
  const listId = `${id}-list`;
  const optionId = (i: number) => `${id}-option-${i}`;
  const pick = (p: PartnerOption) => {
    setPicked(p);
    setText(partnerLabel(p));
    setBlocked(false);
    setOpen(false);
    setActive(-1);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const chosen = expanded ? matches[active] : undefined;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setOpen(true);
      if (results.length === 0) return;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActive((a) => (a + step + results.length) % results.length);
    } else if (event.key === 'Enter' && chosen) {
      event.preventDefault();
      pick(chosen);
    } else if (event.key === 'Escape' && expanded) {
      event.preventDefault();
      setOpen(false);
      setActive(-1);
    }
  };
  const unknown = !dirty && defaultValue !== '' && current.isSuccess && !found;
  const hint = blocked
    ? `Pick a partner from the list: ${results.length} partners match.`
    : waiting
      ? 'Searching…'
      : unknown
        ? 'Unknown partner id.'
        : !open || !typed
          ? ''
          : !fresh || search.isFetching
            ? 'Searching…'
            : matches.length === 0
              ? 'No partner matches; the text is used as a partner id.'
              : `${matches.length} ${matches.length === 1 ? 'partner matches' : 'partners match'}.`;
  return (
    <div className="relative">
      <Input
        id={id}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={expanded}
        aria-controls={listId}
        aria-activedescendant={expanded && active >= 0 ? optionId(active) : undefined}
        autoComplete="off"
        placeholder="Code or name"
        value={text}
        aria-invalid={blocked || undefined}
        aria-describedby={`${id}-hint`}
        onChange={(event) => {
          setText(event.target.value);
          setDirty(true);
          setBlocked(false);
          setOpen(true);
          setActive(-1);
        }}
        onKeyDown={onKeyDown}
        onBlur={() => setOpen(false)}
      />
      <input
        ref={hidden}
        type="hidden"
        name={name}
        value={resolution.kind === 'value' ? resolution.value : text.trim()}
      />
      {expanded && (
        <div
          id={listId}
          role="listbox"
          aria-label="Matching partners"
          className="absolute z-10 mt-1 max-h-64 w-72 overflow-y-auto rounded-md border border-border bg-surface p-1 text-sm text-fg shadow"
        >
          {matches.map((p, i) => (
            // biome-ignore lint/a11y/useKeyWithClickEvents: the combobox input handles the keys (aria-activedescendant).
            <div
              key={p.id}
              id={optionId(i)}
              role="option"
              tabIndex={-1}
              aria-selected={i === active}
              className={cn('cursor-default rounded px-2 py-1', i === active && 'bg-muted')}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => pick(p)}
            >
              {partnerLabel(p)}
            </div>
          ))}
        </div>
      )}
      <p
        id={`${id}-hint`}
        aria-live="polite"
        className={cn(
          'absolute top-full left-0 z-10 mt-1 w-72 bg-surface text-xs text-fg-muted',
          blocked && 'text-danger',
          expanded && 'sr-only',
        )}
      >
        {hint}
      </p>
    </div>
  );
}

/** The partner filter of the list screens: the `partnerId` URL param, picked by code or name. */
export const PARTNER_FILTER: DataTableFilter = {
  id: 'partnerId',
  label: 'Partner',
  render: (field) => <PartnerPicker {...field} />,
};
