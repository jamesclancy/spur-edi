// Entry point of the `housekeeping` Lambda (section 4); WP-602 wires it and its two schedules in
// CDK, each sending `{ "kind": "every15m" }` or `{ "kind": "daily" }`.
import { housekeepingHandler } from '../housekeeping.ts';
import { stdoutLog } from '../stdout.ts';
import { buildHousekeeping } from '../worker.ts';

/** Built when the module loads: once per Lambda container, reused by every invocation. */
const housekeeping = buildHousekeeping(process.env);

export const handler = housekeepingHandler(housekeeping, stdoutLog);
