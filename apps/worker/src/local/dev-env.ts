import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** `pnpm dev` runs on the compose stack, `pnpm dev:lite` on PostgreSQL only (section 4). */
export type DevMode = 'full' | 'lite';

/** `KEY=value` lines of a Compose env file; comments, blank lines and quotes as Compose reads them. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const eq = line.indexOf('=');
    if (line.startsWith('#') || eq <= 0) continue;
    out[line.slice(0, eq).trim()] = line
      .slice(eq + 1)
      .trim()
      .replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

const readEnvFile = (path: string): Record<string, string> =>
  existsSync(path) ? parseEnvFile(readFileSync(path, 'utf8')) : {};

/**
 * The environment of the three `pnpm dev` processes and the dev seed. The stack settings come with
 * Compose precedence (docker/.env.example, docker/.env, the shell), and the shell may override
 * every derived variable but `SPUR_RUNTIME`, which the mode decides.
 */
export function devEnvironment(
  mode: DevMode,
  root: string,
  shell: Record<string, string | undefined>,
): Record<string, string> {
  const docker = join(root, 'docker');
  const stack: Record<string, string | undefined> = {
    ...readEnvFile(join(docker, '.env.example')),
    ...readEnvFile(join(docker, '.env')),
    ...shell,
  };
  const port = (name: string, fallback: number) => stack[name] ?? String(fallback);
  const host = (name: string, fallback: number) => `http://127.0.0.1:${port(name, fallback)}`;
  const derived: Record<string, string> = {
    SPUR_ENV: 'development',
    SPUR_DATABASE_URL: `postgres://spur_app:${encodeURIComponent(stack.SPUR_DB_APP_PASSWORD ?? '')}@127.0.0.1:${port('SPUR_POSTGRES_PORT', 5432)}/spur`,
    SPUR_BLOB_DIR: join(root, '.data', 'blobs'),
    SPUR_DEMO_DIR: join(root, '.data', 'demo'),
    SPUR_SECRETS_FILE: join(root, '.env.local'),
    SPUR_S3_ENDPOINT: host('SPUR_S3_PORT', 7070),
    SPUR_SQS_ENDPOINT: host('SPUR_ELASTICMQ_PORT', 9324),
    SPUR_DYNAMODB_ENDPOINT: host('SPUR_DYNAMODB_PORT', 8000),
    SPUR_OPENSEARCH_URL: host('SPUR_OPENSEARCH_PORT', 9200),
    SPUR_OIDC_ISSUER: `http://localhost:${port('SPUR_OIDC_PORT', 8080)}/spur-local`,
  };
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...derived, ...stack })) {
    if (value !== undefined) merged[key] = value;
  }
  merged.SPUR_RUNTIME = mode === 'full' ? 'local' : 'memory';
  return merged;
}
