import { describe, expect, it } from 'vitest';
import { CASES } from './cases.ts';
import { runNode } from './drivers.ts';

// WP-203 SDK conformance suite, Node driver. The sandbox driver runs the same table in
// packages/script-runtime/test/conformance and checks byte identity with this one (AC1).
describe('WP-203 SDK conformance (Node driver)', () => {
  it.each(CASES.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    expect(runNode(c)).toEqual(c.expected);
  });
});
