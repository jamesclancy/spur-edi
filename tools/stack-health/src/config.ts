import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

/** The services `stack:health` checks, in the order of the WP-002 table. */
export const STACK_SERVICES = [
  'postgres',
  'dynamodb-local',
  'opensearch',
  's3',
  'elasticmq',
  'mock-oauth2-server',
  'mailpit',
  'greenmail',
  'sftp',
  'ftp',
] as const;
export type StackService = (typeof STACK_SERVICES)[number];

export const PAYLOAD_BUCKET = 'spur-local-payloads';
export const OIDC_ISSUER_ID = 'spur-local';
/** Section 8 physical jobs, prefixed for the local stack; each has a `-dlq`. */
export const JOB_QUEUES = [
  'spur-local-ingest',
  'spur-local-process',
  'spur-local-flush',
  'spur-local-deliver',
] as const;
export const DLQ_MAX_RECEIVE_COUNT = 5;

const port = z.coerce.number().int().min(1).max(65_535);
const text = z.string().min(1);

const envSchema = z.object({
  SPUR_POSTGRES_PORT: port,
  SPUR_DYNAMODB_PORT: port,
  SPUR_OPENSEARCH_PORT: port,
  SPUR_S3_PORT: port,
  SPUR_ELASTICMQ_PORT: port,
  SPUR_OIDC_PORT: port,
  SPUR_MAILPIT_SMTP_PORT: port,
  SPUR_GREENMAIL_IMAPS_PORT: port,
  SPUR_GREENMAIL_POP3S_PORT: port,
  SPUR_SFTP_PORT: port,
  SPUR_FTP_PORT: port,
  SPUR_DB_APP_PASSWORD: text,
  SPUR_AWS_REGION: text,
  SPUR_AWS_ACCESS_KEY_ID: text,
  SPUR_AWS_SECRET_ACCESS_KEY: text,
});

export interface StackConfig {
  host: string;
  ports: {
    postgres: number;
    dynamodb: number;
    opensearch: number;
    s3: number;
    elasticmq: number;
    oidc: number;
    smtp: number;
    imaps: number;
    pop3s: number;
    sftp: number;
    ftp: number;
  };
  postgres: { user: string; password: string; database: string };
  aws: { region: string; accessKeyId: string; secretAccessKey: string };
  /** PEM of the dev-only CA the mail twins' certificate is signed by (WP-406b). */
  mailTlsCa: string;
}

/** The dev-only CA of the mail twins, relative to the `docker/` directory. */
export const MAIL_TLS_CA_FILE = 'mail-tls/dev-only-ca.pem';

/** Parses a dotenv file: `KEY=value` lines, `#` comments, optional single or double quotes. */
export function parseEnvFile(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    const quoted = value.match(/^(['"])(.*)\1$/);
    if (quoted) value = quoted[2] ?? '';
    out[key] = value;
  }
  return out;
}

export interface LoadStackConfigOptions {
  /** The `docker/` directory holding `.env.example` and the optional `.env`. */
  dockerDir: string;
  /** An extra env file that overrides `docker/.env`, for example a test stack on random ports. */
  envFile?: string;
  /** Process environment; wins over every file. */
  env?: Record<string, string | undefined>;
}

const readEnv = (path: string): Record<string, string> =>
  existsSync(path) ? parseEnvFile(readFileSync(path, 'utf8')) : {};

/** Same precedence as Compose: process env, then the env file, then the defaults in `.env.example`. */
export function loadStackConfig(options: LoadStackConfigOptions): StackConfig {
  const fromProcess = Object.fromEntries(
    Object.entries(options.env ?? {}).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && entry[0].startsWith('SPUR_'),
    ),
  );
  const merged = {
    ...readEnv(join(options.dockerDir, '.env.example')),
    ...readEnv(join(options.dockerDir, '.env')),
    ...(options.envFile ? readEnv(options.envFile) : {}),
    ...fromProcess,
  };
  const env = envSchema.parse(merged);
  return {
    host: '127.0.0.1',
    ports: {
      postgres: env.SPUR_POSTGRES_PORT,
      dynamodb: env.SPUR_DYNAMODB_PORT,
      opensearch: env.SPUR_OPENSEARCH_PORT,
      s3: env.SPUR_S3_PORT,
      elasticmq: env.SPUR_ELASTICMQ_PORT,
      oidc: env.SPUR_OIDC_PORT,
      smtp: env.SPUR_MAILPIT_SMTP_PORT,
      imaps: env.SPUR_GREENMAIL_IMAPS_PORT,
      pop3s: env.SPUR_GREENMAIL_POP3S_PORT,
      sftp: env.SPUR_SFTP_PORT,
      ftp: env.SPUR_FTP_PORT,
    },
    postgres: { user: 'spur_app', password: env.SPUR_DB_APP_PASSWORD, database: 'spur' },
    aws: {
      region: env.SPUR_AWS_REGION,
      accessKeyId: env.SPUR_AWS_ACCESS_KEY_ID,
      secretAccessKey: env.SPUR_AWS_SECRET_ACCESS_KEY,
    },
    mailTlsCa: readFileSync(join(options.dockerDir, MAIL_TLS_CA_FILE), 'utf8'),
  };
}
