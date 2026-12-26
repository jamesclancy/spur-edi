import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import type { TestProject } from 'vitest/node';
import { parse } from 'yaml';

declare module 'vitest' {
  export interface ProvidedContext {
    dynamoEndpoint: string;
    opensearchUrl: string;
    s3Endpoint: string;
    s3Credentials: { accessKeyId: string; secretAccessKey: string };
    sqsEndpoint: string;
    motoEndpoint: string;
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

/** The local S3-compatible server of docker/compose.yaml: pinned image and command (WP-002). */
export function composeS3(): { image: string; command: string[] } {
  const service = composeServices().s3 as (ComposeService & { command?: unknown }) | undefined;
  if (typeof service?.image !== 'string') throw new Error('docker/compose.yaml has no s3 image');
  const command = Array.isArray(service.command) ? service.command.map(String) : [];
  return { image: service.image, command };
}

/** The ElasticMQ image pinned in docker/compose.yaml (WP-002). */
export function composeElasticMqImage(): string {
  const image = composeServices().elasticmq?.image;
  if (typeof image !== 'string') throw new Error('docker/compose.yaml has no elasticmq image');
  return image;
}

// Placeholders for a throwaway container, not secrets.
const S3_CREDENTIALS = { accessKeyId: 'testaccesskey', secretAccessKey: 'test-secret-key-1234' };

function startS3(): Promise<StartedTestContainer> {
  const { image, command } = composeS3();
  return new GenericContainer(image)
    .withEnvironment({
      ROOT_ACCESS_KEY_ID: S3_CREDENTIALS.accessKeyId,
      ROOT_SECRET_ACCESS_KEY: S3_CREDENTIALS.secretAccessKey,
      VGW_REGION: 'us-east-1',
      VGW_PORT: ':7070',
      VGW_HEALTH: '/health',
      VGW_QUIET: 'true',
    })
    .withCommand(command)
    .withTmpFs({ '/data': 'rw' })
    .withExposedPorts(7070)
    .withWaitStrategy(Wait.forHttp('/health', 7070).forStatusCode(200))
    .start();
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

/** ElasticMQ with no queues: each test file creates its own (bootstrapQueues). */
function startElasticMq(): Promise<StartedTestContainer> {
  return new GenericContainer(composeElasticMqImage())
    .withExposedPorts(9324)
    .withWaitStrategy(Wait.forListeningPorts())
    .start();
}

/**
 * Q-697: the AWS API emulator for Secrets Manager, EventBridge Scheduler and SES, test-only (not
 * in docker/compose.yaml). Apache-2.0; the tag is pinned so results do not drift.
 */
export const MOTO_IMAGE = 'docker.io/motoserver/moto:5.1.18';

function startMoto(): Promise<StartedTestContainer> {
  return new GenericContainer(MOTO_IMAGE)
    .withExposedPorts(5000)
    .withWaitStrategy(Wait.forHttp('/moto-api/data.json', 5000).forStatusCode(200))
    .start();
}

const containers: StartedTestContainer[] = [];

// One DynamoDB Local (in memory), OpenSearch, local S3 server, ElasticMQ and moto per run, started
// in parallel, each on a random host port and configured as the local stack configures it.
export async function setup(project: TestProject): Promise<void> {
  const results = await Promise.allSettled([
    startDynamo(),
    startOpenSearch(),
    startS3(),
    startElasticMq(),
    startMoto(),
  ]);
  for (const r of results) if (r.status === 'fulfilled') containers.push(r.value);
  const failed = results.find((r) => r.status === 'rejected');
  if (failed) {
    await teardown();
    throw failed.reason;
  }
  const [dynamo, opensearch, s3, elasticMq, moto] = containers as [
    StartedTestContainer,
    StartedTestContainer,
    StartedTestContainer,
    StartedTestContainer,
    StartedTestContainer,
  ];
  project.provide('dynamoEndpoint', `http://${dynamo.getHost()}:${dynamo.getMappedPort(8000)}`);
  project.provide(
    'opensearchUrl',
    `http://${opensearch.getHost()}:${opensearch.getMappedPort(9200)}`,
  );
  project.provide('s3Endpoint', `http://${s3.getHost()}:${s3.getMappedPort(7070)}`);
  project.provide('s3Credentials', S3_CREDENTIALS);
  project.provide('sqsEndpoint', `http://${elasticMq.getHost()}:${elasticMq.getMappedPort(9324)}`);
  project.provide('motoEndpoint', `http://${moto.getHost()}:${moto.getMappedPort(5000)}`);
}

export async function teardown(): Promise<void> {
  await Promise.all(containers.splice(0).map((c) => c.stop()));
}
