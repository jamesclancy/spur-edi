'use client';
import { cn, focusRing } from '@spur/ui';
import { jsonDiff } from '../../lib/admin';

const MARK = { ' ': '  ', '-': '- ', '+': '+ ' } as const;
const SPOKEN = { ' ': '', '-': 'Removed: ', '+': 'Added: ' } as const;

/**
 * Before and after JSON as a unified line diff. The region takes focus, so keyboard users can
 * scroll it (REQ-WEB-007); removed and added lines are announced as such, not by colour alone.
 */
export function JsonDiff({
  label,
  before,
  after,
}: {
  label: string;
  before: unknown;
  after: unknown;
}) {
  const lines = jsonDiff(before, after);
  return (
    <section
      aria-label={label}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable regions must be focusable
      tabIndex={0}
      className={cn(
        'max-h-96 overflow-auto rounded-md border border-border bg-muted p-2',
        focusRing,
      )}
    >
      {lines.length === 0 ? (
        <p className="text-sm text-fg-muted">No values</p>
      ) : (
        <pre className="font-mono text-xs leading-5">
          {lines.map((line, i) => (
            <div
              key={i}
              className={cn(line.op === '-' && 'bg-danger/10', line.op === '+' && 'bg-accent/10')}
            >
              <span className="sr-only">{SPOKEN[line.op]}</span>
              <span aria-hidden>{MARK[line.op]}</span>
              {line.text}
            </div>
          ))}
        </pre>
      )}
    </section>
  );
}
