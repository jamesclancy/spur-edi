// The worker child process of one scenario (WP-314k deliverable 3), started by `spawnWorker`
// (child.ts) with the scenario's environment and its tenant id as the only argument. It runs
// `runWorkerChild` (worker-child-main.ts) on this process: log lines as JSON on stdout, the
// runner's messages over IPC.

import { createDbClient } from '@spur/db';
import type { LogSink } from '@spur/engine';
import { runWorkerChild } from './worker-child-main.ts';

const line =
  (level: string) =>
  (event: string, fields?: Record<string, unknown>): void => {
    process.stdout.write(`${JSON.stringify({ level, event, ...fields })}\n`);
  };
const log: LogSink = { info: line('info'), warn: line('warn'), error: line('error') };

// Ctrl-C in a terminal reaches the whole process group: the runner stops this process itself,
// after the scenario's session has closed.
process.on('SIGINT', () => {});

await runWorkerChild({
  env: process.env,
  tenantId: process.argv[2] ?? '',
  log,
  send: (message) =>
    new Promise<void>((resolve) => {
      if (process.send === undefined || !process.connected) return resolve();
      process.send(message, undefined, {}, () => resolve());
    }),
  connected: () => process.send !== undefined && process.connected,
  onMessage: (handler) => process.on('message', handler),
  onDisconnect: (handler) => process.on('disconnect', handler),
  exit: (code) => process.exit(code),
  openDb: () => {
    const client = createDbClient({
      connectionString: process.env.SPUR_DATABASE_URL ?? '',
      applicationName: 'spur-holdout-worker',
    });
    return { db: client.db, close: () => client.close() };
  },
});
