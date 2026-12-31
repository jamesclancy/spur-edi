'use client';
import { Button, cn, focusRing, RoleGate, StatusBadge } from '@spur/ui';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useId, useState } from 'react';
import type { ConfigKind } from '../../gql/graphql';
import {
  blockingUsages,
  showArchived,
  type Usage,
  usageHref,
  usageLabel,
  withShowArchived,
} from '../../lib/archive';
import {
  ArchiveConfigItemMutation,
  ConfigUsagesQuery,
  RestoreConfigItemMutation,
} from '../../lib/archive-documents';
import type { Document } from '../../lib/graphql';
import { clientQuery } from '../client-graphql';
import { useTenant } from '../providers';
import { ConfigDialog } from './config-dialog';
import { useConfigClient } from './use-config-client';

// Archive and restore controls of the config screens (WP-823, REQ-WEB-014, REQ-API-012).

/** The archived marker next to an item's code or title; text, not colour alone (WCAG 1.4.1). */
export function ArchivedBadge({ archivedAt }: { archivedAt: string | null | undefined }) {
  if (archivedAt == null) return null;
  return (
    <StatusBadge tone="neutral" className="ml-2">
      Archived
    </StatusBadge>
  );
}

/** The "Show archived" filter; it lives in the URL so a link keeps it (REQ-WEB-005). */
export function ShowArchivedToggle() {
  const id = useId();
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const on = showArchived(params);
  return (
    <span className="inline-flex items-center gap-2 text-sm">
      <input
        id={id}
        type="checkbox"
        className={cn('size-4', focusRing)}
        checked={on}
        onChange={(e) => {
          const next = withShowArchived(params, e.currentTarget.checked);
          router.push(next.size ? `${pathname}?${next}` : pathname);
        }}
      />
      <label htmlFor={id}>Show archived</label>
    </span>
  );
}

export interface ArchiveActionsProps {
  kind: ConfigKind;
  id: string;
  /** The item as people know it, such as its code; it names the buttons and the dialog. */
  label: string;
  archivedAt: string | null | undefined;
  /** Called after a successful archive or restore, besides refreshing the server page. */
  onChanged?: () => void;
}

/**
 * Archive (where-used first) or Restore on a server-rendered screen, which is refreshed after a
 * change. For Developers and Admins only (REQ-WEB-004): Viewers and Operators see neither; the
 * API enforces the same rule.
 */
export function ArchiveActions(props: ArchiveActionsProps) {
  return (
    <RoleGate capability="editConfig">
      <RefreshingButtons {...props} />
    </RoleGate>
  );
}

/**
 * The same controls on a screen that loads its data with React Query (grammars, mappings): no
 * server page to refresh, so `onChanged` refetches.
 */
export function QueryArchiveActions(props: ArchiveActionsProps & { onChanged: () => void }) {
  return (
    <RoleGate capability="editConfig">
      <ArchiveButtons {...props} />
    </RoleGate>
  );
}

function RefreshingButtons({ onChanged, ...props }: ArchiveActionsProps) {
  const { done } = useConfigClient();
  return (
    <ArchiveButtons
      {...props}
      onChanged={() => {
        done();
        onChanged?.();
      }}
    />
  );
}

/** Sends one archive document for the current tenant; no router needed. */
function useSend() {
  const tenant = useTenant();
  return <R, V>(doc: Document<R, V>, variables: V) => clientQuery(doc, tenant, variables);
}

function ArchiveButtons({
  kind,
  id,
  label,
  archivedAt,
  onChanged: changed,
}: ArchiveActionsProps & { onChanged: () => void }) {
  const send = useSend();
  const [open, setOpen] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (archivedAt != null) {
    return (
      <span className="inline-flex items-center gap-2">
        <Button
          variant="secondary"
          disabled={busy}
          aria-label={`Restore ${label}`}
          onClick={async () => {
            setBusy(true);
            try {
              const { restoreConfigItem: result } = await send(RestoreConfigItemMutation, {
                kind,
                id,
              });
              const problem = result.errors[0]?.message ?? null;
              setRestoreError(problem);
              if (problem === null) changed();
            } catch (error) {
              setRestoreError(error instanceof Error ? error.message : 'Request failed');
            } finally {
              setBusy(false);
            }
          }}
        >
          Restore
        </Button>
        {restoreError && (
          <span role="alert" className="text-sm text-danger">
            {restoreError}
          </span>
        )}
      </span>
    );
  }
  return (
    <>
      <Button variant="secondary" aria-label={`Archive ${label}`} onClick={() => setOpen(true)}>
        Archive
      </Button>
      {open && (
        <ArchiveDialog
          kind={kind}
          id={id}
          label={label}
          onClose={() => setOpen(false)}
          onArchived={() => {
            setOpen(false);
            changed();
          }}
        />
      )}
    </>
  );
}

/**
 * The where-used list, then the confirm button, which stays disabled while an active item refers
 * to this one (CR-087). A refusal from the API (a reference added meanwhile) replaces the list.
 */
function ArchiveDialog({
  kind,
  id,
  label,
  onClose,
  onArchived,
}: {
  kind: ConfigKind;
  id: string;
  label: string;
  onClose(): void;
  onArchived(): void;
}) {
  const tenant = useTenant();
  const send = useSend();
  const usages = useQuery({
    queryKey: ['ConfigUsages', tenant, kind, id],
    queryFn: async () => (await send(ConfigUsagesQuery, { kind, id })).usages,
    staleTime: 0,
  });
  const [refused, setRefused] = useState<Usage[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const list = refused ?? usages.data ?? [];
  const blocking = blockingUsages(list);
  const ready = refused !== null || usages.isSuccess;
  return (
    <ConfigDialog
      title={`Archive ${label}`}
      description="An archived item leaves lists, pickers and the running configuration. Traces still show it, and it can be restored."
      open
      onOpenChange={onClose}
    >
      <section aria-labelledby={`${id}-usages`} className="mb-4 flex flex-col gap-2 text-sm">
        <h3 id={`${id}-usages`} className="font-medium">
          Where used
        </h3>
        {usages.isPending && refused === null && <p>Checking where it is used…</p>}
        {usages.isError && refused === null && (
          <p role="alert" className="text-danger">
            Could not check where it is used: {usages.error.message}
          </p>
        )}
        {ready && list.length === 0 && <p>Nothing refers to it.</p>}
        {list.length > 0 && (
          <ul className="flex flex-col gap-1">
            {list.map((u) => {
              const href = usageHref(tenant, u);
              const text = usageLabel(u);
              return (
                <li key={`${u.kind}:${u.id}`}>
                  {href ? (
                    <Link className={cn('underline', focusRing)} href={href}>
                      {text}
                    </Link>
                  ) : (
                    text
                  )}
                  {u.archived && ' (archived)'}
                </li>
              );
            })}
          </ul>
        )}
        {blocking.length > 0 && (
          <p role="alert">
            {blocking.length === 1
              ? 'An active item refers'
              : `${blocking.length} active items refer`}{' '}
            to {label}. Change or archive {blocking.length === 1 ? 'it' : 'them'} first.
          </p>
        )}
        {error && (
          <p role="alert" className="text-danger">
            {error}
          </p>
        )}
      </section>
      <div className="flex gap-2">
        <Button
          variant="danger"
          disabled={!ready || blocking.length > 0 || busy}
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              const { archiveConfigItem: result } = await send(ArchiveConfigItemMutation, {
                kind,
                id,
              });
              if (result.errors.length === 0) return onArchived();
              if (result.usages.length > 0) setRefused(result.usages);
              setError(result.errors.map((e) => e.message).join(' '));
            } catch (failure) {
              setError(failure instanceof Error ? failure.message : 'Request failed');
            } finally {
              setBusy(false);
            }
          }}
        >
          Archive {label}
        </Button>
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </ConfigDialog>
  );
}
