'use client';
import { cloneElement, createContext, type ReactElement, type ReactNode, use } from 'react';
import { type Capability, can, type Role } from './roles.ts';

const RoleContext = createContext<Role | null>(null);

/** Supplies the user's role in the current tenant to `useCan` and `RoleGate`. */
export function RoleProvider({ value, children }: { value: Role | null; children: ReactNode }) {
  return <RoleContext value={value}>{children}</RoleContext>;
}

/** The current role, or null outside a tenant. */
export function useRole(): Role | null {
  return use(RoleContext);
}

/** True when the current role has `capability` (REQ-WEB-004). The API still enforces it. */
export function useCan(capability: Capability): boolean {
  return can(use(RoleContext), capability);
}

export interface RoleGateProps {
  capability: Capability;
  /** `hide` (default) renders nothing; `disable` passes `disabled` to the single child element. */
  mode?: 'hide' | 'disable';
  children: ReactElement<{ disabled?: boolean; title?: string }>;
}

/** Hides or disables a control the role cannot use (REQ-WEB-004). */
export function RoleGate({ capability, mode = 'hide', children }: RoleGateProps) {
  const allowed = useCan(capability);
  if (allowed) return children;
  if (mode === 'hide') return null;
  return (
    <span title="Your role does not allow this action" className="inline-flex">
      {cloneElement(children, { disabled: true })}
    </span>
  );
}
