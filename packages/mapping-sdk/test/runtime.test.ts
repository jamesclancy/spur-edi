import { describe, expect, it } from 'vitest';
import { defineHook, defineMapping } from '../index.js';

describe('placeholder runtime', () => {
  it('REQ-SCR-001 defineMapping outside the sandbox throws a SpurError-shaped INTERNAL', () => {
    const def = {
      from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
      to: { editype: 'json', messageType: 'acme_order_v1' },
      map: () => undefined,
    } as const;
    let caught: unknown;
    try {
      defineMapping(def);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught).toMatchObject({ name: 'SpurError', code: 'INTERNAL' });
    expect((caught as Error).message).toMatch(/sandbox/);
  });

  it('CR-030 REQ-SCR-012 defineHook outside the sandbox throws a SpurError-shaped INTERNAL', () => {
    let caught: unknown;
    try {
      defineHook({ kind: 'routeFilter', matches: () => true });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught).toMatchObject({ name: 'SpurError', code: 'INTERNAL' });
    expect((caught as Error).message).toMatch(/sandbox/);
  });
});
