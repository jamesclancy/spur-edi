// Usage: pnpm api:mock
// Serves the stub schema on the local API port (section 4) for the console lane.
import { startMockServer } from './mock-server.ts';

const port = Number(process.env.PORT ?? 4000);
const host = process.env.HOST ?? '127.0.0.1';
await startMockServer(port, host);
process.stdout.write(`Mock GraphQL API on http://${host}:${port}/graphql (health: /healthz)\n`);
