'use client';
import { cn, type DataTableFilter, type DataTableFilterField, Input } from '@spur/ui';
import { useQuery } from '@tanstack/react-query';
import { type KeyboardEvent, useEffect, useState } from 'react';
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
 * The filter value for the picker's text (WP-856): the picked partner's id while its label is
 * shown; else, from the matches for this text, the partner whose code, name or label it equals,
 * or the only match; else the text itself, so a pasted partner id still filters.
 */
export function resolvePartner(
  text: string,
  picked: PartnerOption | null,
  matches: readonly PartnerOption[],
): string {
  const t = text.trim();
  if (!t) return '';
  if (picked && t === partnerLabel(picked)) return picked.id;
  const lower = t.toLowerCase();
  const exact = matches.filter((p) =>
    [p.code, p.name, partnerLabel(p)].some((v) => v.toLowerCase() === lower),
  );
  if (exact.length === 1) return (exact[0] as PartnerOption).id;
  if (matches.length === 1) return (matches[0] as PartnerOption).id;
  return t;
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
  const term = useDebounced(text.trim());
  const typed = term.length > 0 && (!picked || term !== partnerLabel(picked));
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
    enabled: open && typed,
    staleTime: 30_000,
  });
  // Matches count only once they answer the text as it stands.
  const fresh = term === text.trim();
  const results = fresh && typed ? (search.data?.partners.edges ?? []).map((e) => e.node) : [];
  // Closing the list (Escape, or leaving the field to apply) keeps the results for the value.
  const matches = open ? results : [];
  const expanded = matches.length > 0;
  const listId = `${id}-list`;
  const optionId = (i: number) => `${id}-option-${i}`;
  const pick = (p: PartnerOption) => {
    setPicked(p);
    setText(partnerLabel(p));
    setOpen(false);
    setActive(-1);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const chosen = expanded ? matches[active] : undefined;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setOpen(true);
      if (matches.length === 0) return;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActive((a) => (a + step + matches.length) % matches.length);
    } else if (event.key === 'Enter' && chosen) {
      event.preventDefault();
      pick(chosen);
    } else if (event.key === 'Escape' && expanded) {
      event.preventDefault();
      setOpen(false);
      setActive(-1);
    }
  };
  const hint =
    !open || !typed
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
        onChange={(event) => {
          setText(event.target.value);
          setOpen(true);
          setActive(-1);
        }}
        onKeyDown={onKeyDown}
        onBlur={() => setOpen(false)}
      />
      <input type="hidden" name={name} value={resolvePartner(text, picked, results)} />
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
        aria-live="polite"
        className={cn(
          'absolute top-full left-0 z-10 mt-1 w-72 bg-surface text-xs text-fg-muted',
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
