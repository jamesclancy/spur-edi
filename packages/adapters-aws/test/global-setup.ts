import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import type { TestProject } from 'vitest/node';
import { parse } from 'yaml';

declare module 'vitest' {
  export interface ProvidedContext {
    dynamoEndpoint: string;
  }
}

const composeFile = fileURLToPath(new URL('../../../docker/compose.yaml', import.meta.url));

/** The DynamoDB Local image pinned in docker/compose.yaml (WP-002). */
export function composeDynamoImage(): string {
  const compose = parse(readFileSync(composeFile, 'utf8')) as {
    services?: { 'dynamodb-local'?: { image?: unknown } };
  };
  const image = compose.services?.['dynamodb-local']?.image;
  if (typeof image !== 'string') throw new Error('docker/compose.yaml has no dynamodb-local image');
  return image;
}

let container: StartedTestContainer | undefined;

// One in-memory DynamoDB Local per run, on a random host port.
export async function setup(project: TestProject): Promise<void> {
  container = await new GenericContainer(composeDynamoImage())
    .withCommand(['-jar', 'DynamoDBLocal.jar', '-inMemory', '-sharedDb'])
    .withExposedPorts(8000)
    .withWaitStrategy(Wait.forListeningPorts())
    .start();
  project.provide(
    'dynamoEndpoint',
    `http://${container.getHost()}:${container.getMappedPort(8000)}`,
  );
}

export async function teardown(): Promise<void> {
  await container?.stop();
}
