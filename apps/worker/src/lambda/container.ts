import { buildWorker } from '../worker.ts';

/** Built when the module loads: once per Lambda container, reused by every invocation. */
export const worker = buildWorker(process.env);
