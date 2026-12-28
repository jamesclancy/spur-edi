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
  /** DynamoDB Local (in memory), for the tracking store (WP-504b). */
  dynamoEndpoint: string;
  /** OpenSearch with the security plugin off, for the search index (WP-504b). */
  opensearchUrl: string;
}

declare module 'vitest' {
  export interface ProvidedContext {
    env: IntegrationEnv;
  }
}

const dockerDir = fileURLToPath(new URL('../../../docker/', import.meta.url));
const compose = parse(readFileSync(`${dockerDir}compose.yaml`, 'utf8')) as {
  services: Record<string, { image: string; environment?: Record<string, unknown> }>;
};
/** Images pinned in docker/compose.yaml (section 17). */
const image = (service: string) => {
  const found = compose.services[service]?.image;
  if (!found) throw new Error(`docker/compose.yaml has no ${service} image`);
  return found;
};

/**
 * The local mock-oauth2-server config, which gives every user `aud: spur-api` (Q-119), plus a
 * user the seed does not know, for the first sign-in test, and the local admin with MFA.
 */
function oidcConfigWithNewcomer(): string {
  const config = JSON.parse(readFileSync(`${dockerDir}mock-oauth2-server/config.json`, 'utf8')) as {
    tokenCallbacks: { requestMappings: unknown[] }[];
  };
  for (const callback of config.tokenCallbacks) {
    callback.requestMappings.push({
      requestParam: 'username',
      match: 'newcomer@spur.local',
      claims: {
        sub: randomUUID(),
        email: 'newcomer@spur.local',
        // CR-039: an email counts only when verified, as for the seeded users.
        email_verified: true,
        name: 'Newcomer',
        aud: 'spur-api',
      },
    });
    // CR-041: the local admin signed in with a second factor (RFC 8176 `amr`).
    callback.requestMappings.push({
      requestParam: 'username',
      match: 'admin-mfa@spur.local',
      claims: {
        sub: '00000000-0000-4000-8000-00000000a001',
        email: 'admin@spur.local',
        email_verified: true,
        name: 'Local Admin',
        aud: 'spur-api',
        amr: ['pwd', 'otp'],
      },
    });
  }
  const path = join(tmpdir(), `spur-oidc-${randomBytes(6).toString('hex')}.json`);
  writeFileSync(path, JSON.stringify(config));
  return path;
}

/** The OpenSearch environment of docker/compose.yaml (single node, no security plugin). */
const opensearchEnv = () =>
  Object.fromEntries(
    Object.entries(compose.services.opensearch?.environment ?? {}).map(([k, v]) => [k, String(v)]),
  );

let pg: StartedPostgreSqlContainer | undefined;
let oidc: StartedTestContainer | undefined;
let dynamo: StartedTestContainer | undefined;
let opensearch: StartedTestContainer | undefined;

export async function setup(project: TestProject): Promise<void> {
  const secret = () => randomBytes(18).toString('base64url');
  const passwords = { superuserPassword: secret(), ownerPassword: secret(), appPassword: secret() };
  [pg, oidc, dynamo, opensearch] = await Promise.all([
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
        { source: oidcConfigWithNewcomer(), target: '/config/config.json' },
      ])
      .withExposedPorts(8080)
      .withWaitStrategy(Wait.forHttp('/spur-local/.well-known/openid-configuration', 8080))
      .start(),
    new GenericContainer(image('dynamodb-local'))
      .withCommand(['-jar', 'DynamoDBLocal.jar', '-inMemory', '-sharedDb'])
      .withExposedPorts(8000)
      .withWaitStrategy(Wait.forListeningPorts())
      .start(),
    new GenericContainer(image('opensearch'))
      .withEnvironment(opensearchEnv())
      .withExposedPorts(9200)
      .withWaitStrategy(
        Wait.forHttp('/_cluster/health?wait_for_status=yellow', 9200).forStatusCode(200),
      )
      .withStartupTimeout(240_000)
      .start(),
  ]);
  project.provide('env', {
    pg: { host: pg.getHost(), port: pg.getPort(), ...passwords },
    oidc: `http://${oidc.getHost()}:${oidc.getMappedPort(8080)}`,
    dynamoEndpoint: `http://${dynamo.getHost()}:${dynamo.getMappedPort(8000)}`,
    opensearchUrl: `http://${opensearch.getHost()}:${opensearch.getMappedPort(9200)}`,
  });
}

export async function teardown(): Promise<void> {
  await Promise.all([pg?.stop(), oidc?.stop(), dynamo?.stop(), opensearch?.stop()]);
}
