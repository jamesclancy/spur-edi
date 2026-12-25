// Next.js runs this before the console's own client code. Zod 4 probes `new Function('')` when it
// builds its first object schema, to decide whether to compile parsers; the console's CSP has no
// 'unsafe-eval' (Q-481), so the probe would be reported as a violation. Jitless mode skips it.
import { z } from 'zod';

z.config({ jitless: true });
