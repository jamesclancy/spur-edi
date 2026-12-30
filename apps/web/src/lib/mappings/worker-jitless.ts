// Jitless Zod for the parse worker (WP-835, Q-481). The console's setting (instrumentation-client.ts)
// does not reach a worker, which has its own module graph; without it Zod would probe
// `new Function('')` under a CSP with no 'unsafe-eval'. Imported first, before any schema is built.
import { z } from 'zod';

z.config({ jitless: true });
