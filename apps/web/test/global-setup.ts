import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { TestProject } from 'vitest/node';
import { parse } from 'yaml';

// The console int test (WP-718, Q-932): PostgreSQL with the Spur roles (docker/postgres/init),
// the image pinned in docker/compose.yaml.
export interface IntegrationEnv {
  pg: {
    host: string;
    port: number;
    superuserPassword: string;
    ownerPassword: string;
    appPassword: string;
  };
}

declare module 'vitest' {
  export interface ProvidedContext {
    env: IntegrationEnv;
  }
}

const dockerDir = fileURLToPath(new URL('../../../docker/', import.meta.url));
const compose = parse(readFileSync(`${dockerDir}compose.yaml`, 'utf8')) as {
  services: Record<string, { image: string }>;
};

let pg: StartedPostgreSqlContainer | undefined;

export async function setup(project: TestProject): Promise<void> {
  const image = compose.services.postgres?.image;
  if (!image) throw new Error('docker/compose.yaml has no postgres image');
  const secret = () => randomBytes(18).toString('base64url');
  const passwords = { superuserPassword: secret(), ownerPassword: secret(), appPassword: secret() };
  pg = await new PostgreSqlContainer(image)
    .withUsername('postgres')
    .withPassword(passwords.superuserPassword)
    .withDatabase('postgres')
    .withEnvironment({
      SPUR_DB_OWNER_PASSWORD: passwords.ownerPassword,
      SPUR_DB_APP_PASSWORD: passwords.appPassword,
    })
    .withCopyFilesToContainer([
      {
        source: `${dockerDir}postgres/init/10-spur-roles.sh`,
        target: '/docker-entrypoint-initdb.d/10-spur-roles.sh',
        mode: 0o755,
      },
    ])
    .start();
  project.provide('env', { pg: { host: pg.getHost(), port: pg.getPort(), ...passwords } });
}

export async function teardown(): Promise<void> {
  await pg?.stop();
}
