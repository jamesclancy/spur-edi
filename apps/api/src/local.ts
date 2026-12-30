// Usage: pnpm dev:api (needs SPUR_DATABASE_URL; see src/config.ts for the other variables)
// Serves GraphQL, /healthz, /readyz, POST /inbound/{tenant}/{channel} and POST /sync/... on port 4000.
import { startLocalServer } from './node-adapter.ts';
import { startLocalApi } from './wiring.ts';

// SPUR_RUNTIME=local (pnpm dev) or memory (pnpm dev:lite), with the in-process indexer (WP-310).
const api = await startLocalApi(process.env);
await startLocalServer({
  graphql: api.yoga,
  inbound: api.inbound,
  sync: api.sync,
  port: api.env.PORT,
  host: api.env.HOST,
});
process.stdout.write(
  `${JSON.stringify({ level: 'info', message: 'api listening', port: api.env.PORT })}\n`,
);
