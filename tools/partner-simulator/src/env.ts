import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { DEFAULT_CAPTURE_MAX_BYTES, DEFAULT_CAPTURE_MAX_COUNT } from './capture.ts';

const port = z.coerce.number().int().min(1).max(65_535);

/**
 * The fingerprints of the SFTP twin's dev-only host keys (docker/sftp/dev-only-host-keys), the
 * same pins compose sets.
 */
export const DEV_ONLY_SFTP_HOST_KEYS = [
  '9PuOhIvr5IGXbGYxY9E8XP/VutZtzGFLqYZA6Qk92aM',
  '8+7qk74VP1xHloyv4L2VCT/01PQarlqr8Ye0PKAl3Hw',
] as const;

/** Splits a comma-separated fingerprint list, dropping blanks. */
export const splitHostKeys = (value: string): string[] =>
  value
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);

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
  /**
   * Comma-separated SHA-256 host key fingerprints to pin; unset means the twin's dev-only keys.
   * A value with no fingerprint fails at startup: SFTP never runs unpinned.
   */
  SPUR_SIM_SFTP_HOST_KEYS: z
    .string()
    .refine((v) => splitHostKeys(v).length > 0)
    .default(DEV_ONLY_SFTP_HOST_KEYS.join(',')),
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
  /** Bounds of the HTTP capture store (WP-408b); the oldest captures are dropped first. */
  SPUR_SIM_CAPTURE_MAX_COUNT: z.coerce.number().int().min(1).default(DEFAULT_CAPTURE_MAX_COUNT),
  SPUR_SIM_CAPTURE_MAX_BYTES: z.coerce.number().int().min(1).default(DEFAULT_CAPTURE_MAX_BYTES),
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
