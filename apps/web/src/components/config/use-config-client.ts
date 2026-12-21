'use client';
import { useRouter } from 'next/navigation';
import { useCallback } from 'react';
import type { Document } from '../../lib/graphql';
import { clientQuery } from '../client-graphql';
import { useTenant } from '../providers';

/**
 * Sends a config mutation for the current tenant. `done` re-renders the server page so the list
 * shows the change (the API is the only source of truth).
 */
export function useConfigClient() {
  const tenant = useTenant();
  const router = useRouter();
  const send = useCallback(
    <R, V>(doc: Document<R, V>, variables: V) => clientQuery(doc, tenant, variables),
    [tenant],
  );
  const done = useCallback(() => router.refresh(), [router]);
  return { send, done };
}
