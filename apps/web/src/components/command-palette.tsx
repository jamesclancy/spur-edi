'use client';
import {
  Button,
  DialogContent,
  DialogDescription,
  DialogRoot,
  DialogTitle,
  focusRing,
} from '@spur/ui';
import { useQuery } from '@tanstack/react-query';
import { Command } from 'cmdk';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { rangeWindow } from '../lib/artifact-filter';
import {
  PaletteArtifactsQuery,
  PaletteConfigQuery,
  PalettePartnersQuery,
} from '../lib/monitoring-queries';
import { artifactItems, configItems, type PaletteItem, partnerItems } from '../lib/palette';
import { systemClock } from '../server/clock';
import { clientQuery } from './client-graphql';
import { useScoped, useTenant } from './providers';

const DEBOUNCE_MS = 200;

/** The text after the user stops typing for DEBOUNCE_MS. */
function useDebounced(value: string): string {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [value]);
  return debounced;
}

/**
 * Cmd/Ctrl-K palette (REQ-WEB-010, cmdk per Q-069): artifacts by business reference, control
 * number or filename over the last 400 days (REQ-BLOB-003), partners by code or name searched on
 * the server (so none is cut off by a page limit), and other config items by code or name for
 * every role, since config screens open read-only to all (Q-151). Enter opens the trace or the
 * config item's own path (Q-140).
 */
export function CommandPalette() {
  const tenant = useTenant();
  const scoped = useScoped();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  // Set by the effect that listens for Ctrl-K: the server-rendered button shows before hydration,
  // so e2e tests wait for this marker before pressing the shortcut (WP-722).
  const [listening, setListening] = useState(false);
  const q = useDebounced(text.trim());
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() === 'k' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        setOpen((o) => !o);
      }
    };
    window.addEventListener('keydown', onKey);
    setListening(true);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const artifacts = useQuery({
    queryKey: ['PaletteArtifacts', tenant, q],
    queryFn: () =>
      clientQuery(PaletteArtifactsQuery, tenant, {
        q,
        ...rangeWindow('400d', systemClock.now()),
      }),
    enabled: open && q.length >= 2,
  });
  const partners = useQuery({
    queryKey: ['PalettePartners', tenant, q],
    queryFn: () => clientQuery(PalettePartnersQuery, tenant, { q }),
    enabled: open && q.length >= 2,
  });
  const configData = useQuery({
    queryKey: ['PaletteConfig', tenant],
    queryFn: () => clientQuery(PaletteConfigQuery, tenant),
    // REQ-SEC-015: a scoped member reads partners only; the API refuses the other config lists.
    enabled: open && !scoped,
    staleTime: 60_000,
  });
  const items: PaletteItem[] =
    q.length >= 2
      ? [
          ...(artifacts.data ? artifactItems(tenant, artifacts.data) : []),
          ...(partners.data ? partnerItems(tenant, partners.data) : []),
          ...(configData.data ? configItems(tenant, configData.data, q) : []),
        ]
      : [];
  const searching = artifacts.isFetching || partners.isFetching;
  const groups = [...new Set(items.map((i) => i.group))];
  const go = (href: string) => {
    setOpen(false);
    setText('');
    router.push(href);
  };
  return (
    <>
      <Button
        variant="secondary"
        onClick={() => setOpen(true)}
        aria-keyshortcuts="Control+K Meta+K"
        data-shortcuts={listening ? 'ready' : undefined}
      >
        Search <kbd className="text-xs text-fg-muted">Ctrl K</kbd>
      </Button>
      <DialogRoot open={open} onOpenChange={setOpen}>
        <DialogContent className="p-0">
          <DialogTitle className="sr-only">Search</DialogTitle>
          <DialogDescription className="sr-only">
            Find artifacts by business reference, control number or filename, or a config item by
            code or name.
          </DialogDescription>
          <Command shouldFilter={false} label="Search" className="flex flex-col">
            <Command.Input
              value={text}
              onValueChange={setText}
              placeholder="Business reference, control number, filename, code…"
              className={`border-b border-border bg-surface px-4 py-3 text-sm ${focusRing}`}
            />
            {/* SPEC-Q-026: the API matches references exactly, or by prefix with a trailing `*`. */}
            <p className="px-4 pt-2 text-xs text-fg-muted">
              References match exactly; end with * to match a prefix.
            </p>
            <Command.List className="max-h-96 overflow-y-auto p-2">
              {q.length >= 2 && !searching && (
                <Command.Empty className="p-2 text-sm text-fg-muted">No matches</Command.Empty>
              )}
              {searching && (
                <Command.Loading>
                  <span className="p-2 text-sm text-fg-muted">Searching…</span>
                </Command.Loading>
              )}
              {groups.map((group) => (
                <Command.Group
                  key={group}
                  heading={group}
                  className="text-sm [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:text-fg-muted"
                >
                  {items
                    .filter((i) => i.group === group)
                    .map((i) => (
                      <Command.Item
                        key={i.key}
                        value={i.key}
                        onSelect={() => go(i.href)}
                        className="flex cursor-default justify-between rounded px-2 py-1.5 data-[selected=true]:bg-muted"
                      >
                        <span>{i.label}</span>
                        {i.hint && <span className="text-xs text-fg-muted">{i.hint}</span>}
                      </Command.Item>
                    ))}
                </Command.Group>
              ))}
            </Command.List>
          </Command>
        </DialogContent>
      </DialogRoot>
    </>
  );
}
