import { createHash, timingSafeEqual } from 'node:crypto';
import { SpurError } from '@spur/domain';
import { z } from 'zod';

/**
 * The console's secrets (Q-692, REQ-SEC-003). Under `aws` they live in Secrets Manager
 * (`spur/<env>/web/*`, created by infra/cdk) and the function's environment holds only their
 * ARNs. Elsewhere the session key and OIDC client secret come from the environment as before, and
 * the two edge values do not exist:
 * - `ORIGIN_SECRET`: the header CloudFront adds to every request for the console (Q-775), so a
 *   request sent straight to the function URL, around the console's WAF, is refused;
 * - `CONSOLE_MARKER`: the header the console server adds to its calls to the API, which the API
 *   web ACL's per-IP rule leaves out (the console's own web ACL limits each browser instead).
 */
export type WebSecretName =
  'OIDC_CLIENT_SECRET' | 'SESSION_SECRET' | 'ORIGIN_SECRET' | 'CONSOLE_MARKER';
export type WebSecrets = Partial<Record<WebSecretName, string>>;

/** The secrets read from the environment outside `aws` (and refused there under `aws`). */
const ENV_SECRETS = ['SESSION_SECRET', 'OIDC_CLIENT_SECRET'] as const;

/** Which variable holds each secret's ARN under `aws`. */
const ARN_VARIABLES: Readonly<Record<WebSecretName, string>> = {
  SESSION_SECRET: 'SPUR_WEB_SESSION_SECRET_ARN',
  OIDC_CLIENT_SECRET: 'SPUR_WEB_OIDC_CLIENT_SECRET_ARN',
  ORIGIN_SECRET: 'SPUR_WEB_ORIGIN_SECRET_ARN',
  CONSOLE_MARKER: 'SPUR_WEB_CONSOLE_MARKER_ARN',
};

/** The header CloudFront sends to the console's server function (Q-775). */
export const CONSOLE_ORIGIN_HEADER = 'x-spur-origin-secret';
/** The header the console server sends with its API calls (the API web ACL reads it). */
export const CONSOLE_MARKER_HEADER = 'x-spur-console';

const secretArn = z.string().regex(/^arn:aws[a-z-]*:secretsmanager:/);

/** The Parameters and Secrets Lambda Extension's default port. */
const DEFAULT_EXTENSION_PORT = 2773;

const awsSourceSchema = z.object({
  SPUR_WEB_SESSION_SECRET_ARN: secretArn,
  SPUR_WEB_OIDC_CLIENT_SECRET_ARN: secretArn,
  SPUR_WEB_ORIGIN_SECRET_ARN: secretArn,
  SPUR_WEB_CONSOLE_MARKER_ARN: secretArn,
  /** Lambda sets it; the extension accepts only callers that present it. */
  AWS_SESSION_TOKEN: z.string().min(1),
  PARAMETERS_SECRETS_EXTENSION_HTTP_PORT: z.coerce
    .number()
    .int()
    .min(1)
    .max(65_535)
    .default(DEFAULT_EXTENSION_PORT),
});

const extensionAnswerSchema = z.object({ SecretString: z.string().min(1) });

/** A structured log line. Fields are names and statuses only, never a secret or a body. */
export type WebSecretsLog = (event: string, fields: Record<string, string | number>) => void;

export interface WebSecretsOptions {
  fetch?: typeof fetch;
  log?: WebSecretsLog;
}

const stdoutLog: WebSecretsLog = (event, fields) => {
  process.stdout.write(`${JSON.stringify({ level: 'error', event, ...fields })}\n`);
};

/**
 * Reads the console's secrets (WP-603 deliverable 3). Under `SPUR_RUNTIME=aws` each is fetched
 * from the extension's local endpoint (no AWS SDK in apps/web), and a value in the environment is
 * refused, since anyone who can read the function's configuration could read it. Otherwise the
 * environment's values are returned unchanged.
 */
export async function loadWebSecrets(
  source: Record<string, string | undefined>,
  options: WebSecretsOptions = {},
): Promise<WebSecrets> {
  if (source.SPUR_RUNTIME !== 'aws') {
    const secrets: WebSecrets = {};
    for (const name of ENV_SECRETS) {
      const value = source[name];
      if (value !== undefined) secrets[name] = value;
    }
    return secrets;
  }
  const present = ENV_SECRETS.filter((name) => source[name] !== undefined);
  if (present.length > 0) {
    throw new SpurError(
      'CONFIG_INVALID',
      `${present.join(', ')} must come from Secrets Manager under aws, not the environment`,
      { details: { fields: present } },
    );
  }
  const parsed = awsSourceSchema.safeParse(source);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((issue) => issue.path.join('.'));
    throw new SpurError('CONFIG_INVALID', `Invalid web secrets settings: ${fields.join(', ')}`, {
      details: { fields },
    });
  }
  const env = parsed.data;
  const doFetch = options.fetch ?? fetch;
  const log = options.log ?? stdoutLog;
  const read = async (name: WebSecretName): Promise<string> => {
    const arn = env[ARN_VARIABLES[name] as keyof typeof env] as string;
    const url = `http://localhost:${env.PARAMETERS_SECRETS_EXTENSION_HTTP_PORT}/secretsmanager/get?secretId=${encodeURIComponent(arn)}`;
    const response = await doFetch(url, {
      headers: { 'X-Aws-Parameters-Secrets-Token': env.AWS_SESSION_TOKEN },
      cache: 'no-store',
    });
    if (!response.ok) {
      // The body is never logged: an error answer could quote the request.
      await response.body?.cancel();
      log('web.secret_read_failed', { secret: name, status: response.status });
      throw new SpurError('INTERNAL', `Could not read the ${name} secret`, {
        details: { secret: name, status: response.status },
      });
    }
    const answer = extensionAnswerSchema.safeParse(await response.json().catch(() => null));
    if (!answer.success) {
      log('web.secret_read_failed', { secret: name, status: response.status });
      throw new SpurError('INTERNAL', `The ${name} secret has no string value`, {
        details: { secret: name },
      });
    }
    return answer.data.SecretString;
  };
  const names = Object.keys(ARN_VARIABLES) as WebSecretName[];
  const values = await Promise.all(names.map(read));
  return Object.fromEntries(names.map((name, i) => [name, values[i]])) as WebSecrets;
}

/** One cache per process, shared by every bundle Next.js loads (proxy and route handlers). */
const STATE = Symbol.for('spur.web.secrets');
interface PrimeState {
  loaded?: WebSecrets;
  loading?: Promise<WebSecrets>;
}
const state = (): PrimeState => {
  const holder = globalThis as { [STATE]?: PrimeState };
  holder[STATE] ??= {};
  return holder[STATE];
};

/**
 * Loads the secrets once per container (the proxy awaits it before every request); a failed
 * load is not cached, so the next request tries again.
 */
export function primeWebSecrets(
  source: Record<string, string | undefined> = process.env,
  options: WebSecretsOptions = {},
): Promise<WebSecrets> {
  const current = state();
  if (current.loaded !== undefined) return Promise.resolve(current.loaded);
  if (current.loading === undefined) {
    const loading = loadWebSecrets(source, options).then(
      (secrets) => {
        current.loaded = secrets;
        current.loading = undefined;
        return secrets;
      },
      (error: unknown) => {
        current.loading = undefined;
        throw error;
      },
    );
    current.loading = loading;
  }
  return current.loading;
}

/** The loaded secrets, or undefined before `primeWebSecrets` has finished. */
export function primedWebSecrets(): WebSecrets | undefined {
  return state().loaded;
}

/** Forgets the loaded secrets (tests only). */
export function resetWebSecretsForTests(): void {
  const holder = globalThis as { [STATE]?: PrimeState };
  delete holder[STATE];
}

const digest = (value: string) => createHash('sha256').update(value).digest();

/**
 * Q-775: under `aws`, true only when the request carries CloudFront's origin secret (compared in
 * constant time). It fails closed: before the secrets are loaded, or without the header, it is
 * false. Outside `aws` there is no CloudFront and it is always true.
 */
export function hasConsoleOrigin(
  headers: Headers,
  source: Record<string, string | undefined> = process.env,
): boolean {
  if (source.SPUR_RUNTIME !== 'aws') return true;
  const expected = primedWebSecrets()?.ORIGIN_SECRET;
  const given = headers.get(CONSOLE_ORIGIN_HEADER);
  if (expected === undefined || given === null) return false;
  return timingSafeEqual(digest(given), digest(expected));
}

/** The console marker for a call to the API, when the secrets hold one (under `aws`). */
export function consoleMarkerHeaders(): Record<string, string> {
  const marker = primedWebSecrets()?.CONSOLE_MARKER;
  return marker === undefined ? {} : { [CONSOLE_MARKER_HEADER]: marker };
}
