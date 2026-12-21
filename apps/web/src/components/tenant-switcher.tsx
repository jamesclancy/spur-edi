'use client';
import {
  Button,
  DropdownContent,
  DropdownItem,
  DropdownLabel,
  DropdownRoot,
  DropdownTrigger,
} from '@spur/ui';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { ShellMeQuery } from '../lib/me-query';
import { clientQuery } from './client-graphql';
import { useTenant } from './providers';

interface Option {
  slug: string;
  name: string;
}

/**
 * Lists `me.memberships` and moves to `/t/<slug>` (REQ-WEB-003). It issues the same ShellMe
 * document as the server layout, through TanStack Query (REQ-WEB-001); the server's list shows
 * until the client copy arrives.
 */
export function TenantSwitcher({ initial }: { initial: Option[] }) {
  const tenant = useTenant();
  const router = useRouter();
  const { data } = useQuery({
    queryKey: ['ShellMe'],
    queryFn: () => clientQuery(ShellMeQuery, tenant),
  });
  const options = data?.me.memberships.map((m) => m.tenant) ?? initial;
  const current = options.find((o) => o.slug === tenant);
  return (
    <DropdownRoot>
      <DropdownTrigger asChild>
        <Button
          variant="secondary"
          aria-label={`Tenant: ${current?.name ?? tenant}. Switch tenant`}
        >
          {current?.name ?? tenant}
          <span aria-hidden>▾</span>
        </Button>
      </DropdownTrigger>
      <DropdownContent align="start">
        <DropdownLabel className="px-2 py-1 text-xs text-fg-muted">Switch tenant</DropdownLabel>
        {options.map((o) => (
          <DropdownItem key={o.slug} onSelect={() => router.push(`/t/${o.slug}`)}>
            {o.name}
            {o.slug === tenant && <span className="sr-only"> (current)</span>}
          </DropdownItem>
        ))}
      </DropdownContent>
    </DropdownRoot>
  );
}
