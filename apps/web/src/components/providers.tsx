'use client';
import { type Role, RoleProvider, ToastProvider, ToastViewport, TooltipProvider } from '@spur/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createContext, type ReactNode, use, useState } from 'react';

const TenantContext = createContext<string>('');

/** The tenant slug from the URL, for client requests' `x-spur-tenant` header (Q-070). */
export function useTenant(): string {
  return use(TenantContext);
}

/** Client-side context for one tenant: TanStack Query, role, tenant, toasts and tooltips. */
export function TenantProviders({
  tenant,
  role,
  children,
}: {
  tenant: string;
  role: Role;
  children: ReactNode;
}) {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { staleTime: 30_000, retry: 1 } } }),
  );
  return (
    <QueryClientProvider client={queryClient}>
      <TenantContext value={tenant}>
        <RoleProvider value={role}>
          <TooltipProvider>
            <ToastProvider>
              {children}
              <ToastViewport />
            </ToastProvider>
          </TooltipProvider>
        </RoleProvider>
      </TenantContext>
    </QueryClientProvider>
  );
}
