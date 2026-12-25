'use client';
import { z } from 'zod';

// Zod probes `new Function('')` to decide whether to compile object parsers. The console's CSP
// allows no eval (R-06), so the probe would be reported as a violation; parse without compiling.
z.config({ jitless: true });

/** Rendered once by the root layout so the setting above loads with the client bundle. */
export function ZodJitless(): null {
  return null;
}
