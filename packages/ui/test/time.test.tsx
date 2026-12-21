import { cleanup, render, screen } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { formatLocal, formatUtc, Time } from '../src/time.tsx';

afterEach(cleanup);

// vitest.config.ts runs these tests with TZ=America/New_York, standing in for the browser's zone.
const VALUE = '2026-07-04T16:30:00.000Z';

describe('REQ-WEB-008 Time', () => {
  it('REQ-WEB-008 Time renders in the browser time zone', () => {
    render(<Time value={VALUE} />);
    const el = screen.getByText((text) => text.includes('12:30:00'));
    expect(el.tagName).toBe('TIME');
    expect(el.textContent).toBe(formatLocal(new Date(VALUE), 'America/New_York'));
    expect(el.textContent).toMatch(/EDT/);
  });

  it('REQ-WEB-008 Time shows UTC on hover', () => {
    render(<Time value={VALUE} />);
    const el = screen.getByText((text) => text.includes('12:30:00'));
    expect(el.getAttribute('title')).toBe('2026-07-04 16:30:00 UTC');
    expect(el.getAttribute('datetime')).toBe(VALUE);
  });

  it('REQ-WEB-008 Time renders UTC on the server, which cannot know the browser zone', () => {
    expect(renderToString(<Time value={VALUE} />)).toContain('2026-07-04 16:30:00 UTC');
    expect(formatUtc(new Date(VALUE))).toBe('2026-07-04 16:30:00 UTC');
  });
});
