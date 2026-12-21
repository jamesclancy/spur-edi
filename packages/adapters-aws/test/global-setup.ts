import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import type { TestProject } from 'vitest/node';
import { parse } from 'yaml';

declare module 'vitest' {
  export interface ProvidedContext {
    dynamoEndpoint: string;
    opensearchUrl: string;
  }
}

const composeFile = fileURLToPath(new URL('../../../docker/compose.yaml', import.meta.url));

interface ComposeService {
  image?: unknown;
  environment?: Record<string, unknown>;
}

function composeServices(): Record<string, ComposeService | undefined> {
  const compose = parse(readFileSync(composeFile, 'utf8')) as {
    services?: Record<string, ComposeService | undefined>;
  };
  return compose.services ?? {};
}

/** The DynamoDB Local image pinned in docker/compose.yaml (WP-002). */
export function composeDynamoImage(): string {
  const image = composeServices()['dynamodb-local']?.image;
  if (typeof image !== 'string') throw new Error('docker/compose.yaml has no dynamodb-local image');
  return image;
}

/** The OpenSearch service of docker/compose.yaml: pinned image and environment (section 17). */
export function composeOpenSearch(): { image: string; environment: Record<string, string> } {
  const service = composeServices().opensearch;
  if (typeof service?.image !== 'string')
    throw new Error('docker/compose.yaml has no opensearch image');
  const environment = Object.fromEntries(
    Object.entries(service.environment ?? {}).map(([k, v]) => [k, String(v)]),
  );
  return { image: service.image, environment };
}

function startDynamo(): Promise<StartedTestContainer> {
  return new GenericContainer(composeDynamoImage())
    .withCommand(['-jar', 'DynamoDBLocal.jar', '-inMemory', '-sharedDb'])
    .withExposedPorts(8000)
    .withWaitStrategy(Wait.forListeningPorts())
    .start();
}

function startOpenSearch(): Promise<StartedTestContainer> {
  const { image, environment } = composeOpenSearch();
  return new GenericContainer(image)
    .withEnvironment(environment)
    .withExposedPorts(9200)
    .withWaitStrategy(
      Wait.forHttp('/_cluster/health?wait_for_status=yellow', 9200).forStatusCode(200),
    )
    .withStartupTimeout(240_000)
    .start();
}

const containers: StartedTestContainer[] = [];

// One DynamoDB Local (in memory) and one OpenSearch per run, started in parallel, each on a
// random host port and configured as the local stack configures it.
export async function setup(project: TestProject): Promise<void> {
  const results = await Promise.allSettled([startDynamo(), startOpenSearch()]);
  for (const r of results) if (r.status === 'fulfilled') containers.push(r.value);
  const failed = results.find((r) => r.status === 'rejected');
  if (failed) {
    await teardown();
    throw failed.reason;
  }
  const [dynamo, opensearch] = containers as [StartedTestContainer, StartedTestContainer];
  project.provide('dynamoEndpoint', `http://${dynamo.getHost()}:${dynamo.getMappedPort(8000)}`);
  project.provide(
    'opensearchUrl',
    `http://${opensearch.getHost()}:${opensearch.getMappedPort(9200)}`,
  );
}

export async function teardown(): Promise<void> {
  await Promise.all(containers.splice(0).map((c) => c.stop()));
}
