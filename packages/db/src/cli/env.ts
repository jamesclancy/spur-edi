import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Owner connection for the CLI: `SPUR_DB_OWNER_URL` when set, otherwise the local stack's
 * settings with Compose precedence (process env, docker/.env, docker/.env.example).
 */
export function ownerConnectionFromEnv(env: NodeJS.ProcessEnv = process.env): unknown {
  if (env.SPUR_DB_OWNER_URL) return { connectionString: env.SPUR_DB_OWNER_URL };
  const dockerDir = fileURLToPath(new URL('../../../../docker/', import.meta.url));
  const merged: Record<string, string | undefined> = {
    ...readEnvFile(`${dockerDir}.env.example`),
    ...readEnvFile(`${dockerDir}.env`),
    ...env,
  };
  return {
    host: merged.SPUR_POSTGRES_HOST ?? '127.0.0.1',
    port: Number(merged.SPUR_POSTGRES_PORT),
    database: 'spur',
    user: 'spur_owner',
    password: merged.SPUR_DB_OWNER_PASSWORD,
  };
}

function readEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const raw of readFileSync(path, 'utf8').split(/\r?\n/)) {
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
