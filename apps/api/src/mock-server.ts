import { createServer, type Server } from 'node:http';
import { createMockWorld, createStubContext, schema } from '@spur/graphql';
import { createYoga } from 'graphql-yoga';

/**
 * The stub schema behind GraphQL Yoga: GraphiQL at /graphql and GET /healthz (WP-008).
 * Every request shares one in-memory world, so mutations last for the life of the process.
 */
export function createMockYoga() {
  const world = createMockWorld();
  return createYoga({
    schema,
    graphqlEndpoint: '/graphql',
    healthCheckEndpoint: '/healthz',
    graphiql: true,
    landingPage: false,
    context: () => createStubContext(world),
  });
}

/** Starts the mock server; port 0 picks a free port. Resolves once it is listening. */
export function startMockServer(port: number, host = '127.0.0.1'): Promise<Server> {
  const server = createServer(createMockYoga());
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}
