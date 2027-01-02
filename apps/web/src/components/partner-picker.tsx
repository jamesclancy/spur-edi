'use client';
import { cn, type DataTableFilter, type DataTableFilterField, focusRing, Input } from '@spur/ui';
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

/**
 * What the picker's text stands for: a filter value, a search still out, several partners, or
 * text that cannot be checked because the search failed.
 */
export type PartnerResolution =
  | { kind: 'value'; value: string }
  | { kind: 'pending' }
  | { kind: 'ambiguous' }
  | { kind: 'failed' };

/** Partner ids are UUIDs (the API's id schema); any version is accepted here. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The filter value for the picker's text (WP-856): the picked partner's id while its label is
 * shown; else, from the server's matches for this very text (`undefined` while the search is
 * out), the partner whose code, name or label it equals, or the only match. With no match the text
 * itself is the value, so a pasted partner id still filters. Several matches, none exact, are
 * never sent as an id: the user picks one. When the search failed (`'failed'`), only text shaped
 * like a partner id goes through; anything else waits for a search that works.
 */
export function resolvePartner(
  text: string,
  picked: PartnerOption | null,
  matches: readonly PartnerOption[] | undefined | 'failed',
): PartnerResolution {
  const t = text.trim();
  if (!t) return { kind: 'value', value: '' };
  if (picked && t === partnerLabel(picked)) return { kind: 'value', value: picked.id };
  if (matches === undefined) return { kind: 'pending' };
  if (matches === 'failed') return UUID.test(t) ? { kind: 'value', value: t } : { kind: 'failed' };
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
  // Apply was held back: the text matches several partners, or the search failed.
  const [blocked, setBlocked] = useState<'ambiguous' | 'failed' | null>(null);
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
    // One quick retry against a transient failure (a rate limit); a held-back Apply waits on it.
    retry: 1,
    retryDelay: 250,
  });
  // Matches count only once they answer the text as it stands.
  const fresh = term === text.trim();
  const settled = fresh && typed;
  // A failed search is reported as a failure, never as "no match"; a retry in flight is pending.
  const failed = settled && search.isError && !search.isFetching;
  const answered = settled && !failed && search.data !== undefined;
  const results = answered ? (search.data?.partners.edges ?? []).map((e) => e.node) : [];
  const resolution = resolvePartner(
    text,
    picked,
    !dirty || isLabel(text.trim()) ? [] : failed ? 'failed' : answered ? results : undefined,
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
      else setBlocked(r.kind);
    };
    form.addEventListener('submit', onSubmit);
    return () => form.removeEventListener('submit', onSubmit);
  }, []);
  useEffect(() => {
    if (!waiting || resolution.kind === 'pending') return;
    setWaiting(false);
    if (resolution.kind === 'value') hidden.current?.form?.requestSubmit();
    else setBlocked(resolution.kind);
  }, [waiting, resolution.kind]);
  useEffect(() => {
    // A search that works again lifts the hold it caused.
    if (blocked === 'failed' && !failed && !search.isFetching) setBlocked(null);
  }, [blocked, failed, search.isFetching]);
  // Closing the list (Escape, or leaving the field to apply) keeps the results for the value.
  const matches = open ? results : [];
  const expanded = matches.length > 0;
  const listId = `${id}-list`;
  const optionId = (i: number) => `${id}-option-${i}`;
  const pick = (p: PartnerOption) => {
    setPicked(p);
    setText(partnerLabel(p));
    setBlocked(null);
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
  const hint =
    blocked === 'ambiguous'
      ? `Pick a partner from the list: ${results.length} partners match.`
      : failed
        ? "Couldn't search partners. Try again, or paste a partner id."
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
        aria-invalid={blocked !== null || undefined}
        aria-describedby={`${id}-hint`}
        onChange={(event) => {
          setText(event.target.value);
          setDirty(true);
          setBlocked(null);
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
      <div
        className={cn(
          'absolute top-full left-0 z-10 mt-1 flex w-72 items-start gap-2 bg-surface text-xs',
          expanded && 'sr-only',
        )}
      >
        <p
          id={`${id}-hint`}
          aria-live="polite"
          className={blocked || failed ? 'text-danger' : 'text-fg-muted'}
        >
          {hint}
        </p>
        {failed && (
          <button
            type="button"
            aria-label="Retry partner search"
            className={cn('shrink-0 underline', focusRing)}
            onClick={() => void search.refetch()}
          >
            Retry
          </button>
        )}
      </div>
    </div>
  );
}

/** The partner filter of the list screens: the `partnerId` URL param, picked by code or name. */
export const PARTNER_FILTER: DataTableFilter = {
  id: 'partnerId',
  label: 'Partner',
  render: (field) => <PartnerPicker {...field} />,
};
