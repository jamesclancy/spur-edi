import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import type { TestProject } from 'vitest/node';
import { parse } from 'yaml';

export interface IntegrationEnv {
  pg: {
    host: string;
    port: number;
    superuserPassword: string;
    ownerPassword: string;
    appPassword: string;
  };
  /** Base URL of mock-oauth2-server, for example `http://127.0.0.1:41234`. */
  oidc: string;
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
/** Images pinned in docker/compose.yaml (section 17). */
const image = (service: string) => {
  const found = compose.services[service]?.image;
  if (!found) throw new Error(`docker/compose.yaml has no ${service} image`);
  return found;
};

/**
 * The local mock-oauth2-server config with an `aud` claim added to every user, because the
 * compose config issues tokens without one. SPEC-Q-119
 */
function oidcConfigWithAudience(): string {
  const config = JSON.parse(readFileSync(`${dockerDir}mock-oauth2-server/config.json`, 'utf8')) as {
    tokenCallbacks: { requestMappings: { claims: Record<string, unknown> }[] }[];
  };
  for (const callback of config.tokenCallbacks) {
    // A user the seed does not know, for the first sign-in test.
    callback.requestMappings.push({
      requestParam: 'username',
      match: 'newcomer@spur.local',
      claims: { sub: randomUUID(), email: 'newcomer@spur.local', name: 'Newcomer' },
    } as never);
    for (const mapping of callback.requestMappings) mapping.claims.aud = 'spur-api';
  }
  const path = join(tmpdir(), `spur-oidc-${randomBytes(6).toString('hex')}.json`);
  writeFileSync(path, JSON.stringify(config));
  return path;
}

let pg: StartedPostgreSqlContainer | undefined;
let oidc: StartedTestContainer | undefined;

export async function setup(project: TestProject): Promise<void> {
  const secret = () => randomBytes(18).toString('base64url');
  const passwords = { superuserPassword: secret(), ownerPassword: secret(), appPassword: secret() };
  [pg, oidc] = await Promise.all([
    new PostgreSqlContainer(image('postgres'))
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
      .start(),
    new GenericContainer(image('mock-oauth2-server'))
      .withEnvironment({ SERVER_PORT: '8080', JSON_CONFIG_PATH: '/config/config.json' })
      .withCopyFilesToContainer([
        { source: oidcConfigWithAudience(), target: '/config/config.json' },
      ])
      .withExposedPorts(8080)
      .withWaitStrategy(Wait.forHttp('/spur-local/.well-known/openid-configuration', 8080))
      .start(),
  ]);
  project.provide('env', {
    pg: { host: pg.getHost(), port: pg.getPort(), ...passwords },
    oidc: `http://${oidc.getHost()}:${oidc.getMappedPort(8080)}`,
  });
}

export async function teardown(): Promise<void> {
  await Promise.all([pg?.stop(), oidc?.stop()]);
}
