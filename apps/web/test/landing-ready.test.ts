import { describe, expect, it } from 'vitest';
import { hasReactHandlers } from '../e2e/landing/ready.ts';

// WP-1002b: the landing capture acts on a control only once React has hydrated it. React marks a
// hydrated element with an own property named `__reactProps$<random>`; the check reads the keys.

describe('WP-1002b the capture waits for hydrated controls', () => {
  it('REQ-WEB-020 WP-1002b AC2 an element with React props counts as hydrated', () => {
    expect(hasReactHandlers(['__reactFiber$x1y2', '__reactProps$x1y2'])).toBe(true);
  });

  it('REQ-WEB-020 WP-1002b AC2 a server-rendered element without React props does not', () => {
    expect(hasReactHandlers([])).toBe(false);
    expect(hasReactHandlers(['_valueTracker', 'reactProps', '__reactFiber$x1y2'])).toBe(false);
  });
});
