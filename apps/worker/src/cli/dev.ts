// Usage: pnpm dev (compose stack) or pnpm dev:lite (PostgreSQL only), from the repository root.
// Starts the services, migrates and seeds the database, seeds the demo route, then runs the API,
// the worker with its scheduler, and the web console until Ctrl+C (WP-310, section 4).
import { type ChildProcess, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { devEnvironment } from '../local/dev-env.ts';

const mode = process.argv.includes('--lite') ? 'lite' : 'full';
const root = fileURLToPath(new URL('../../../../', import.meta.url));
const env = devEnvironment(mode, root, process.env);

const run = (command: string, args: string[]): Promise<void> =>
  new Promise((resolve, reject) => {
    process.stdout.write(`\n> ${[command, ...args].join(' ')}\n`);
    const child = spawn(command, args, { cwd: root, env, stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`${command} ${args.join(' ')} exited ${code}`)),
    );
  });

const services = mode === 'full' ? [] : ['postgres'];
await run('pnpm', ['stack:up', ...services]);
await run('pnpm', ['stack:health', ...(mode === 'full' ? [] : ['--only', 'postgres'])]);
await run('pnpm', [
  'exec',
  'turbo',
  'run',
  'build',
  '--filter=@spur/api^...',
  '--filter=@spur/worker^...',
  '--filter=@spur/web^...',
  '--output-logs=errors-only',
]);
await run('pnpm', ['--filter', '@spur/db', 'migrate']);
await run('pnpm', ['--filter', '@spur/db', 'seed']);
await run('node', ['apps/worker/src/cli/dev-seed.ts']);
await run('pnpm', ['--filter', '@spur/web', 'run', 'codegen']);

const processes: [string, string, string[]][] = [
  ['api', 'node', ['apps/api/src/local.ts']],
  ['worker', 'node', ['apps/worker/src/local.ts']],
  ['web', 'pnpm', ['--filter', '@spur/web', 'run', 'dev']],
];
const children: ChildProcess[] = [];
let stopping = false;
const stopAll = (): void => {
  stopping = true;
  for (const child of children) if (child.exitCode === null) child.kill('SIGTERM');
};
for (const [name, command, args] of processes) {
  const child = spawn(command, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const prefix = (chunk: Buffer, out: NodeJS.WriteStream) => {
    for (const line of chunk.toString('utf8').split('\n')) {
      if (line !== '') out.write(`[${name}] ${line}\n`);
    }
  };
  child.stdout?.on('data', (chunk: Buffer) => prefix(chunk, process.stdout));
  child.stderr?.on('data', (chunk: Buffer) => prefix(chunk, process.stderr));
  child.on('exit', (code) => {
    if (!stopping) {
      process.stderr.write(`[${name}] exited with ${code}; stopping the others\n`);
      process.exitCode = 1;
      stopAll();
    }
  });
  children.push(child);
}
process.stdout.write(
  `\nSpur is starting (${mode === 'full' ? 'pnpm dev' : 'pnpm dev:lite'}): console http://localhost:3000, ` +
    `API http://localhost:${env.PORT ?? '4000'}/graphql. Drop ${env.SPUR_DEMO_DIR}/samples/orders.edi ` +
    `into ${env.SPUR_DEMO_DIR}/inbound and watch ${env.SPUR_DEMO_DIR}/outbound.\n`,
);
process.on('SIGINT', stopAll);
process.on('SIGTERM', stopAll);
