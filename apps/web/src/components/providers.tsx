'use client';
import { type Role, RoleProvider, ToastProvider, ToastViewport, TooltipProvider } from '@spur/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createContext, type ReactNode, use, useState } from 'react';

const TenantContext = createContext<string>('');

/** The tenant slug from the URL, for client requests' `x-spur-tenant` header (Q-070). */
export function useTenant(): string {
  return use(TenantContext);
}

const ScopedContext = createContext<boolean>(false);

/**
 * True for a partner-scoped member (REQ-SEC-015): screens then leave out the fields and controls
 * the API refuses them (Q-1041), rather than showing an error. The API enforces the scope anyway.
 */
export function useScoped(): boolean {
  return use(ScopedContext);
}

/** Client-side context for one tenant: TanStack Query, role, scope, tenant, toasts and tooltips. */
export function TenantProviders({
  tenant,
  role,
  scoped = false,
  children,
}: {
  tenant: string;
  role: Role;
  /** The membership has a partner scope (REQ-SEC-015). */
  scoped?: boolean;
  children: ReactNode;
}) {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { staleTime: 30_000, retry: 1 } } }),
  );
  return (
    <QueryClientProvider client={queryClient}>
      <TenantContext value={tenant}>
        <ScopedContext value={scoped}>
          <RoleProvider value={role}>
            <TooltipProvider>
              <ToastProvider>
                {children}
                <ToastViewport />
              </ToastProvider>
            </TooltipProvider>
          </RoleProvider>
        </ScopedContext>
      </TenantContext>
    </QueryClientProvider>
  );
}
