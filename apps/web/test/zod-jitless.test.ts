// WP-535 deliverable 2 (Q-481): Zod 4 probes `new Function('')` when it builds its first object
// schema unless jitless is set, and the console's CSP has no 'unsafe-eval', so the browser would
// report a violation. The client instrumentation, which Next.js runs before the app's code, sets it.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

afterEach(() => {
  z.config({ jitless: false });
  vi.unstubAllGlobals();
});

describe('Q-481 jitless Zod in the browser', () => {
  it('Q-481 REQ-WEB-002 the client instrumentation makes Zod jitless', async () => {
    z.config({ jitless: false });
    vi.resetModules();
    const { z: fresh } = await import('zod');
    await import('../src/instrumentation-client');
    expect(fresh.config().jitless).toBe(true);
  });

  it('Q-481 REQ-WEB-002 after it, building and parsing schemas constructs no Function', async () => {
    vi.resetModules();
    const constructed: unknown[][] = [];
    const Spy = new Proxy(Function, {
      construct(target, args: unknown[]) {
        constructed.push(args);
        return Reflect.construct(target, args);
      },
    });
    vi.stubGlobal('Function', Spy);
    await import('../src/instrumentation-client');
    const { z: fresh } = await import('zod');
    const schema = fresh.object({ name: fresh.string(), max: fresh.number().optional() });
    expect(schema.parse({ name: 'a', max: 1 })).toEqual({ name: 'a', max: 1 });
    expect(constructed).toEqual([]);
  });
});
