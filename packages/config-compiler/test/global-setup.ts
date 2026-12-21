import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { TestProject } from 'vitest/node';
import { parse } from 'yaml';

/** Connection facts the integration tests share; passwords are random per run. */
export interface PgTestServer {
  host: string;
  port: number;
  superuserPassword: string;
  ownerPassword: string;
  appPassword: string;
}

declare module 'vitest' {
  export interface ProvidedContext {
    pg: PgTestServer;
  }
}

const dockerDir = fileURLToPath(new URL('../../../docker/', import.meta.url));

/** The PostgreSQL image pinned in docker/compose.yaml (section 17). */
export function composePostgresImage(): string {
  const compose = parse(readFileSync(`${dockerDir}compose.yaml`, 'utf8')) as {
    services?: { postgres?: { image?: unknown } };
  };
  const image = compose.services?.postgres?.image;
  if (typeof image !== 'string') throw new Error('docker/compose.yaml has no postgres image');
  return image;
}

let container: StartedPostgreSqlContainer | undefined;

// Same setup as packages/db/test/global-setup.ts (test files are not exported across packages).
// One container per run on a random host port; the WP-002 init script creates spur_owner and
// spur_app exactly as the local stack does.
export async function setup(project: TestProject): Promise<void> {
  const secret = () => randomBytes(18).toString('base64url');
  const server = { superuserPassword: secret(), ownerPassword: secret(), appPassword: secret() };
  container = await new PostgreSqlContainer(composePostgresImage())
    .withUsername('postgres')
    .withPassword(server.superuserPassword)
    .withDatabase('postgres')
    .withEnvironment({
      SPUR_DB_OWNER_PASSWORD: server.ownerPassword,
      SPUR_DB_APP_PASSWORD: server.appPassword,
    })
    .withCopyFilesToContainer([
      {
        source: `${dockerDir}postgres/init/10-spur-roles.sh`,
        target: '/docker-entrypoint-initdb.d/10-spur-roles.sh',
        mode: 0o755,
      },
    ])
    .start();
  project.provide('pg', {
    host: container.getHost(),
    port: container.getPort(),
    ...server,
  });
}

export async function teardown(): Promise<void> {
  await container?.stop();
}
