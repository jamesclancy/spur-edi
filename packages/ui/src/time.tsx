'use client';
import { useSyncExternalStore } from 'react';

const subscribe = () => () => {};

/** Formats an instant in UTC, for the title and for the server render. */
export function formatUtc(date: Date): string {
  return `${date.toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}

/** Formats an instant in the given time zone, or the browser's own when omitted. */
export function formatLocal(date: Date, timeZone?: string): string {
  return new Intl.DateTimeFormat(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'short',
    ...(timeZone === undefined ? {} : { timeZone }),
  }).format(date);
}

export interface TimeProps {
  /** ISO 8601 instant, as the API returns `DateTime`. */
  value: string;
  className?: string;
}

/**
 * An instant in the user's time zone, with UTC on hover (REQ-WEB-008). The server render and
 * hydration show UTC, since the server cannot know the browser's zone; the client then switches.
 */
export function Time({ value, className }: TimeProps) {
  const date = new Date(value);
  const text = useSyncExternalStore(
    subscribe,
    () => formatLocal(date),
    () => formatUtc(date),
  );
  return (
    <time dateTime={date.toISOString()} title={formatUtc(date)} className={className}>
      {text}
    </time>
  );
}
