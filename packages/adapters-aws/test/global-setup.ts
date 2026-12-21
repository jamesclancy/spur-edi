import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import type { TestProject } from 'vitest/node';
import { parse } from 'yaml';

declare module 'vitest' {
  export interface ProvidedContext {
    opensearchUrl: string;
  }
}

const composePath = fileURLToPath(new URL('../../../docker/compose.yaml', import.meta.url));

/** The OpenSearch service of docker/compose.yaml: pinned image and environment (section 17). */
export function composeOpenSearch(): { image: string; environment: Record<string, string> } {
  const compose = parse(readFileSync(composePath, 'utf8')) as {
    services?: { opensearch?: { image?: unknown; environment?: Record<string, unknown> } };
  };
  const service = compose.services?.opensearch;
  if (typeof service?.image !== 'string')
    throw new Error('docker/compose.yaml has no opensearch image');
  const environment = Object.fromEntries(
    Object.entries(service.environment ?? {}).map(([k, v]) => [k, String(v)]),
  );
  return { image: service.image, environment };
}

let container: StartedTestContainer | undefined;

// One container per run on a random host port, configured as the local stack configures it.
export async function setup(project: TestProject): Promise<void> {
  const { image, environment } = composeOpenSearch();
  container = await new GenericContainer(image)
    .withEnvironment(environment)
    .withExposedPorts(9200)
    .withWaitStrategy(
      Wait.forHttp('/_cluster/health?wait_for_status=yellow', 9200).forStatusCode(200),
    )
    .withStartupTimeout(240_000)
    .start();
  project.provide(
    'opensearchUrl',
    `http://${container.getHost()}:${container.getMappedPort(9200)}`,
  );
}

export async function teardown(): Promise<void> {
  await container?.stop();
}
