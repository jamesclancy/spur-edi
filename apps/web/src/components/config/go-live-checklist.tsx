import { focusRing, StatusBadge, type StatusTone } from '@spur/ui';
import Link from 'next/link';
import { useId } from 'react';
import type { ChecklistItem, ChecklistState } from '../../lib/go-live';

// WP-829, REQ-WEB-013: the partner page's go-live checklist. Read-only for every role (AC4): each
// item has its state as text and a link to the screen that fixes it, and nothing else.

const STATES: Record<ChecklistState, { text: string; tone: StatusTone }> = {
  done: { text: 'Done', tone: 'success' },
  missing: { text: 'Missing', tone: 'warning' },
  notApplicable: { text: 'Not applicable', tone: 'neutral' },
};

const linkClass = `inline-block min-h-6 py-0.5 underline ${focusRing}`;

/** The checklist, or `unavailable` when its query failed (the partner page still works). */
export function GoLiveChecklist({ checklist }: { checklist: ChecklistItem[] | 'unavailable' }) {
  const heading = useId();
  return (
    <section
      aria-labelledby={heading}
      data-go-live-checklist=""
      className="flex flex-col gap-3 rounded-md border border-border bg-surface p-4"
    >
      <h2 id={heading} className="text-lg font-semibold">
        Go-live checklist
      </h2>
      {checklist === 'unavailable' ? (
        <p className="text-sm text-fg-muted">The checklist could not be loaded. Reload to retry.</p>
      ) : (
        <ul className="flex flex-col gap-3">
          {checklist.map((item) => (
            <li
              key={item.key}
              data-item={item.key}
              data-state={item.state}
              className="flex flex-col gap-1"
            >
              <div className="flex flex-wrap items-center gap-2">
                <StatusBadge tone={STATES[item.state].tone}>{STATES[item.state].text}</StatusBadge>
                <span className="font-medium">{item.label}</span>
              </div>
              <p className="text-sm">{item.detail}</p>
              {item.channels && (
                <ul aria-label="Channels serving this partner" className="ml-4 text-sm">
                  {item.channels.map((c) => (
                    <li key={c.href}>
                      <Link href={c.href} className={linkClass}>
                        {c.code}
                      </Link>{' '}
                      {c.name}: {c.recent ? 'recent success' : 'no success in the last 7 days'}
                    </li>
                  ))}
                </ul>
              )}
              <Link href={item.href} className={`text-sm ${linkClass}`}>
                {item.linkLabel}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
