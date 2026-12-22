import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

const port = z.coerce.number().int().min(1).max(65_535);

/**
 * Simulator settings from the environment, validated at the boundary. Defaults fit `pnpm sim
 * --in-process` against `pnpm stack:up` on the host; compose sets the in-network values.
 * Every credential default is the dev-only twin credential from docker/.env.example.
 */
export const simEnvSchema = z.object({
  SPUR_SIM_SFTP_HOST: z.string().min(1).default('127.0.0.1'),
  SPUR_SIM_SFTP_PORT: port.default(2222),
  SPUR_SIM_SFTP_USER: z.string().min(1).default('spur'),
  SPUR_SIM_SFTP_PASSWORD: z.string().min(1).default('dev-only-sftp'),
  /** Comma-separated SHA-256 host key fingerprints to pin; empty accepts the twin's key. */
  SPUR_SIM_SFTP_HOST_KEYS: z.string().default(''),
  SPUR_SIM_AS2_STUB_ROOT: z.string().min(1).default(join(tmpdir(), 'spur-as2-stub')),
  /** The FlatFile http-in channel: `http://host:port/inbound/<tenant>/<channel>`. */
  SPUR_SIM_HTTP_IN_URL: z.url().optional(),
  SPUR_SIM_HTTP_IN_API_KEY: z.string().min(1).optional(),
  /** Where the service listens (health, webhooks, runs); port 0 picks a free one. */
  SPUR_SIM_LISTEN_HOST: z.string().min(1).default('127.0.0.1'),
  SPUR_SIM_LISTEN_PORT: z.coerce.number().int().min(0).max(65_535).default(4980),
  /** The running service `spur-sim run` talks to. */
  SPUR_SIM_SERVICE_URL: z.url().default('http://127.0.0.1:4980'),
  SPUR_SIM_PERSONA_DIR: z.string().min(1).optional(),
});
export type SimEnv = z.infer<typeof simEnvSchema>;

/** Parses the environment; the error names variables only, never their values. */
export function parseSimEnv(env: Record<string, string | undefined>): SimEnv {
  // Compose passes an unset `${VAR:-}` as an empty string; treat it as unset.
  const set = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ''));
  const parsed = simEnvSchema.safeParse(set);
  if (!parsed.success) {
    const names = parsed.error.issues.map((i) => i.path.join('.'));
    throw new Error(`Invalid simulator settings: ${[...new Set(names)].join(', ')}`);
  }
  return parsed.data;
}
