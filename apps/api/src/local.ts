// Usage: pnpm dev:api (needs SPUR_DATABASE_URL; see src/config.ts for the other variables)
// Serves GraphQL, /healthz, /readyz and POST /inbound/{tenant}/{channel} on port 4000.
import { startLocalServer } from './node-adapter.ts';
import { buildApi } from './wiring.ts';

const api = buildApi(process.env);
await startLocalServer({
  graphql: api.yoga,
  inbound: api.inbound,
  port: api.env.PORT,
  host: api.env.HOST,
});
process.stdout.write(
  `${JSON.stringify({ level: 'info', message: 'api listening', port: api.env.PORT })}\n`,
);
