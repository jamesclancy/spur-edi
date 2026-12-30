'use client';
import { Button, useCan } from '@spur/ui';
import { useRouter } from 'next/navigation';
import { type ReactNode, useState } from 'react';
import { type ConfigItemKind, configItemHref } from '../../lib/config-paths';
import { useScoped, useTenant } from '../providers';
import { ConfigDialog } from './config-dialog';

/**
 * "Clone" on an item page (WP-827, REQ-WEB-012): a create dialog filled from the item. Hidden
 * below Developer (REQ-WEB-004), on archived items and for partner-scoped members, who cannot create config
 * (REQ-SEC-015). A save opens the new item's page; the source is never sent.
 */
export function CloneAction({
  kind,
  code,
  description,
  archived = false,
  children,
}: {
  kind: Extract<ConfigItemKind, 'partner' | 'channel' | 'route'>;
  code: string;
  description: string;
  /** An archived item is not cloned (WP-822). */
  archived?: boolean;
  /** The create form; `onCreated` receives the new item's id. */
  children: (onCreated: (id: string | undefined) => void) => ReactNode;
}) {
  const canEdit = useCan('editConfig');
  const scoped = useScoped();
  const tenant = useTenant();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  if (!canEdit || scoped || archived) return null;
  const onCreated = (id: string | undefined) => {
    setOpen(false);
    if (id) router.push(configItemHref(tenant, kind, id));
  };
  return (
    <>
      <div>
        <Button variant="secondary" aria-label={`Clone ${code}`} onClick={() => setOpen(true)}>
          Clone
        </Button>
      </div>
      {open && (
        <ConfigDialog
          title={`Clone ${kind} ${code}`}
          description={description}
          open
          onOpenChange={() => setOpen(false)}
        >
          {children(onCreated)}
        </ConfigDialog>
      )}
    </>
  );
}
