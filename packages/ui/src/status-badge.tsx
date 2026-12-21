import type { ReactNode } from 'react';
import { cn } from './cn.ts';

export type StatusTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

// Text colours meet WCAG 2.2 AA (4.5:1) on the surface colour in both themes (REQ-WEB-007).
const tones: Record<StatusTone, string> = {
  neutral: 'border-border text-fg-muted',
  info: 'border-accent text-accent',
  success: 'border-green-700 text-green-800 dark:border-green-400 dark:text-green-300',
  warning: 'border-amber-700 text-amber-800 dark:border-amber-400 dark:text-amber-300',
  danger: 'border-danger text-danger',
};

const marks: Record<StatusTone, string> = {
  neutral: '○',
  info: '◔',
  success: '✓',
  warning: '!',
  danger: '✕',
};

export interface StatusBadgeProps {
  tone: StatusTone;
  /** The status as text; colour is never the only cue (WCAG 1.4.1). */
  children: ReactNode;
  className?: string;
}

/** A status pill: tone colour, a shape mark and the status text. */
export function StatusBadge({ tone, children, className }: StatusBadgeProps) {
  return (
    <span
      data-tone={tone}
      className={cn(
        'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium',
        tones[tone],
        className,
      )}
    >
      <span aria-hidden="true">{marks[tone]}</span>
      {children}
    </span>
  );
}
