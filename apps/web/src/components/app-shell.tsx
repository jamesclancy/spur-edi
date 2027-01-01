'use client';
import { cn, focusRing, type Role, ThemeToggle } from '@spur/ui';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { screenHelp } from '../lib/help-links';
import { type NavGroup, visibleScreens } from '../lib/nav';
import { CommandPalette } from './command-palette';
import { HelpLink } from './help-link';
import { TenantSwitcher } from './tenant-switcher';

const GROUPS: NavGroup[] = ['Monitoring', 'Config', 'Admin'];

export interface AppShellProps {
  tenant: string;
  role: Role;
  /** The membership has a partner scope: only the scoped screens are listed (REQ-SEC-015). */
  scoped?: boolean;
  userName: string;
  tenants: { slug: string; name: string }[];
  children: ReactNode;
}

/** Header, grouped navigation for the screens the role may see (REQ-WEB-004), and content. */
export function AppShell({
  tenant,
  role,
  scoped = false,
  userName,
  tenants,
  children,
}: AppShellProps) {
  const pathname = usePathname();
  const screens = visibleScreens(role, scoped);
  // WP-910: the guide page of the screen on show, for every role (REQ-WEB-004).
  const prefix = `/t/${tenant}`;
  const help = pathname.startsWith(`${prefix}/`)
    ? screenHelp(
        pathname
          .slice(prefix.length + 1)
          .split('/')
          .filter(Boolean),
      )
    : pathname === prefix
      ? screenHelp([])
      : undefined;
  return (
    <div className="flex min-h-screen flex-col">
      <a
        href="#main"
        className={cn('sr-only focus:not-sr-only focus:absolute focus:p-2', focusRing)}
      >
        Skip to content
      </a>
      <header className="flex items-center gap-4 border-b border-border bg-surface px-4 py-2">
        <span className="font-semibold">Spur</span>
        <TenantSwitcher initial={tenants} />
        <CommandPalette />
        {help === undefined ? null : <HelpLink target={help} />}
        <span className="ml-auto text-sm text-fg-muted">
          {userName} · {role.toLowerCase()}
          {scoped ? ' · scoped' : ''}
        </span>
        <ThemeToggle />
        <form action="/auth/logout" method="post">
          <button type="submit" className={cn('rounded px-2 py-1 text-sm underline', focusRing)}>
            Sign out
          </button>
        </form>
      </header>
      <div className="flex flex-1">
        <nav aria-label="Main" className="w-56 shrink-0 border-r border-border bg-surface p-3">
          {GROUPS.map((group) => {
            const items = screens.filter((s) => s.group === group);
            if (items.length === 0) return null;
            return (
              <section key={group} aria-labelledby={`nav-${group}`} className="mb-4">
                <h2
                  id={`nav-${group}`}
                  className="mb-1 text-xs font-semibold uppercase text-fg-muted"
                >
                  {group}
                </h2>
                <ul>
                  {items.map((s) => {
                    const href = s.path ? `/t/${tenant}/${s.path}` : `/t/${tenant}`;
                    const active =
                      pathname === href || (s.path !== '' && pathname.startsWith(`${href}/`));
                    return (
                      <li key={s.path}>
                        <Link
                          href={href}
                          aria-current={active ? 'page' : undefined}
                          className={cn(
                            'block rounded px-2 py-1 text-sm hover:bg-muted',
                            active && 'bg-muted font-medium',
                            focusRing,
                          )}
                        >
                          {s.title}
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </nav>
        <main id="main" className="flex-1 p-6">
          {children}
        </main>
      </div>
    </div>
  );
}
