import { invalidateDatabaseUrl } from '@spur/adapters-aws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type ApiLambdaOptions, createApiLambda, READYZ_FAILURE_CACHE_MS } from '../src/lambda.ts';
import type { HttpApiEventV2 } from '../src/lambda-adapter.ts';
import { lambdaHandler } from '../src/lambda-adapter.ts';
import { type Api, buildApi } from '../src/wiring.ts';
import { captureLogger, testServer } from './fakes.ts';

// WP-602b: the `api` Lambda entry under `aws`. The database URL comes from a fake Secrets Manager
// client (Q-692); nothing here reaches AWS or a database.

const PASSWORD = 'wp602b-secret-pw!';
const HOST = 'spur-test-db-proxy.proxy-abc.us-east-1.rds.amazonaws.com';

/** The complete `aws` environment of the function, as the API stack sets it; no secret. */
const awsEnv = (secretArn: string): Record<string, string> => ({
  SPUR_RUNTIME: 'aws',
  SPUR_ENV: 'development',
  SPUR_AWS_REGION: 'us-east-1',
  SPUR_S3_BUCKET: 'spur-test-payloads',
  SPUR_SQS_INGEST_URL: 'https://sqs.us-east-1.amazonaws.com/111111111111/spur-test-ingest',
  SPUR_SQS_PROCESS_URL: 'https://sqs.us-east-1.amazonaws.com/111111111111/spur-test-process',
  SPUR_SQS_FLUSH_URL: 'https://sqs.us-east-1.amazonaws.com/111111111111/spur-test-flush',
  SPUR_SQS_DELIVER_URL: 'https://sqs.us-east-1.amazonaws.com/111111111111/spur-test-deliver',
  SPUR_SQS_INGEST_ARN: 'arn:aws:sqs:us-east-1:111111111111:spur-test-ingest',
  SPUR_DYNAMODB_TABLE: 'spur-test-tracking',
  SPUR_OPENSEARCH_URL: 'https://search.spur.invalid',
  SPUR_SECRETS_PREFIX: 'spur/test/channels/',
  SPUR_SECRETS_KMS_KEY_ID: 'arn:aws:kms:us-east-1:111111111111:key/stand-in',
  SPUR_SCHEDULE_GROUP: 'spur-test-polls',
  SPUR_SCHEDULER_ROLE_ARN: 'arn:aws:iam::111111111111:role/spur-test-poll-scheduler',
  SPUR_SES_SENDER: 'noreply@test.spur.invalid',
  SPUR_OIDC_ISSUER: 'https://auth.test.spur.invalid',
  SPUR_OIDC_AUDIENCE: 'spur-test',
  SPUR_DATABASE_SECRET_ARN: secretArn,
  SPUR_DATABASE_HOST: HOST,
});

let arnCount = 0;
/** A fresh secret ARN per test: the URL cache is per container (module), as in Lambda. */
const nextArn = () => {
  arnCount += 1;
  return `arn:aws:secretsmanager:us-east-1:111111111111:secret:spur/test/db/app-${arnCount}`;
};

/** A fake Secrets Manager client that returns the application role's secret. */
function fakeSecrets(password = () => PASSWORD) {
  const send = vi.fn(async () => ({
    SecretString: JSON.stringify({ username: 'spur_app', password: password(), port: 5432 }),
  }));
  return { send } as unknown as NonNullable<ApiLambdaOptions['secrets']> & {
    send: typeof send;
  };
}

/** The CloudFront origin header's value in these tests (Q-694); a stand-in, not a secret. */
const ORIGIN = 'origin-header-stand-in-0123456789';

const event = (path: string, method = 'GET'): HttpApiEventV2 => ({
  rawPath: path,
  headers: { 'x-spur-origin-secret': ORIGIN },
  requestContext: { domainName: 'api.test.spur.invalid', http: { method } },
});

const opened: Api[] = [];
afterEach(async () => {
  for (const api of opened.splice(0)) await api.close();
});

describe('WP-602b Q-692 AC5 the api entry builds the database URL from the secret', () => {
  it('Q-692 REQ-SEC-003 AC5 the URL from a fake secret reader goes through connectionConfigFor and is never logged or put in the environment', async () => {
    const arn = nextArn();
    const source = awsEnv(arn);
    const before = { ...source };
    const secrets = fakeSecrets();
    const logger = captureLogger();
    const handler = createApiLambda(source, {
      originSecret: async () => ORIGIN,
      logger,
      secrets,
      check: async () => {},
      build: (input, log) => {
        const api = buildApi(input, log);
        opened.push(api);
        return api;
      },
    });
    // Any route but /healthz opens the database; Yoga answers an unknown path itself.
    const result = await handler(event('/nope'));
    expect(result.statusCode).toBe(404);
    expect(secrets.send).toHaveBeenCalledTimes(1);
    const api = opened[0] as Api;
    // What connectionConfigFor('aws', url) gives the pool: the URL, with verified TLS.
    const options = (api.pool as unknown as { options: Record<string, unknown> }).options;
    expect(options.connectionString).toBe(
      `postgres://spur_app:${encodeURIComponent(PASSWORD)}@${HOST}:5432/spur?sslmode=verify-full`,
    );
    expect(options.ssl).toEqual({ rejectUnauthorized: true });
    // Neither the log lines nor any environment holds the password or the URL.
    const logged = JSON.stringify(logger.lines);
    expect(logged).not.toContain(PASSWORD);
    expect(logged).not.toContain(encodeURIComponent(PASSWORD));
    expect(logged).not.toContain('postgres://');
    expect(source).toEqual(before);
    expect(process.env.SPUR_DATABASE_URL).toBeUndefined();
    expect(JSON.stringify(process.env)).not.toContain(encodeURIComponent(PASSWORD));
  });

  it('Q-692 section 4 AC5 an AWS endpoint override is refused before the secret is read', () => {
    const secrets = fakeSecrets();
    for (const extra of [
      { AWS_ENDPOINT_URL_S3: 'http://127.0.0.1:9000' },
      { AWS_ENDPOINT_URL: 'http://x' },
    ]) {
      expect(() => createApiLambda({ ...awsEnv(nextArn()), ...extra }, { secrets })).toThrow(
        expect.objectContaining({ code: 'CONFIG_INVALID' }),
      );
    }
    expect(secrets.send).not.toHaveBeenCalled();
  });

  it('Q-692 AC3 a SPUR_DATABASE_URL in the environment, or a missing secret ARN or host, is refused', () => {
    const secrets = fakeSecrets();
    const withUrl = { ...awsEnv(nextArn()), SPUR_DATABASE_URL: 'postgres://u:p@h/spur' };
    expect(() => createApiLambda(withUrl, { secrets })).toThrow(/SPUR_DATABASE_URL/);
    for (const name of ['SPUR_DATABASE_SECRET_ARN', 'SPUR_DATABASE_HOST']) {
      const source: Record<string, string | undefined> = awsEnv(nextArn());
      delete source[name];
      expect(() => createApiLambda(source, { secrets })).toThrow(new RegExp(name));
    }
    expect(secrets.send).not.toHaveBeenCalled();
  });
});

/** A stand-in Api whose pool fails its connects with `failure` while it is set. */
function fakeApi(state: { failure: { code: string } | null }) {
  const pool = {
    connect(callback: (error: unknown, client?: unknown, release?: () => void) => void) {
      if (state.failure) callback(Object.assign(new Error('refused'), state.failure));
      else callback(undefined, {}, () => {});
    },
  };
  const close = vi.fn(async () => {});
  const api = {
    pool,
    close,
    yoga: {
      // A request that needs the database: one connect, 500 when it fails.
      fetch: (_request: Request) =>
        new Promise<Response>((resolve) => {
          pool.connect((error) => resolve(new Response(null, { status: error ? 500 : 200 })));
        }),
    },
  };
  return api as unknown as Api & { close: typeof close };
}

describe('WP-602b Q-692 a rotated database password', () => {
  it('Q-692 an authentication failure of the open pool drops the cached URL and reconnects once', async () => {
    const arn = nextArn();
    let password = 'first-password';
    const secrets = fakeSecrets(() => password);
    const state = { failure: null as { code: string } | null };
    const built: (Api & { close: ReturnType<typeof vi.fn> })[] = [];
    const sources: string[] = [];
    const handler = createApiLambda(awsEnv(arn), {
      originSecret: async () => ORIGIN,
      secrets,
      check: async () => {},
      build: (input) => {
        sources.push(String(input.SPUR_DATABASE_URL));
        const api = fakeApi(state);
        built.push(api);
        return api;
      },
    });
    expect((await handler(event('/graphql', 'POST'))).statusCode).toBe(200);
    // The secret rotates; the open pool's next connect is refused.
    password = 'second-password';
    state.failure = { code: '28P01' };
    expect((await handler(event('/graphql', 'POST'))).statusCode).toBe(500);
    state.failure = null;
    expect((await handler(event('/graphql', 'POST'))).statusCode).toBe(200);
    expect(secrets.send).toHaveBeenCalledTimes(2);
    expect(built).toHaveLength(2);
    expect(built[0]?.close).toHaveBeenCalledTimes(1);
    expect(sources[1]).toContain('second-password');
    // Other failures do not re-read the secret.
    state.failure = { code: '57P01' };
    await handler(event('/graphql', 'POST'));
    state.failure = null;
    await handler(event('/graphql', 'POST'));
    expect(secrets.send).toHaveBeenCalledTimes(2);
    expect(built).toHaveLength(2);
    invalidateDatabaseUrl(arn, HOST);
  });

  it('Q-692 a refused login at cold start re-reads the secret once and opens again', async () => {
    const arn = nextArn();
    const secrets = fakeSecrets();
    const check = vi
      .fn<(api: Api) => Promise<void>>()
      .mockRejectedValueOnce(Object.assign(new Error('auth'), { code: '28000' }))
      .mockResolvedValue(undefined);
    const built: (Api & { close: ReturnType<typeof vi.fn> })[] = [];
    const handler = createApiLambda(awsEnv(arn), {
      originSecret: async () => ORIGIN,
      secrets,
      check,
      build: () => {
        const api = fakeApi({ failure: null });
        built.push(api);
        return api;
      },
    });
    expect((await handler(event('/graphql', 'POST'))).statusCode).toBe(200);
    expect(secrets.send).toHaveBeenCalledTimes(2);
    expect(built).toHaveLength(2);
    // The pool that was refused is closed.
    expect(built[0]?.close).toHaveBeenCalledTimes(1);
  });
});

describe('WP-821 REQ-API-010 the synchronous endpoints through createApiLambda', () => {
  it('REQ-API-015 WP-821 /sync/... goes to the sync handler, everything else to Yoga', async () => {
    const seen: string[] = [];
    const handler = createApiLambda(awsEnv(nextArn()), {
      originSecret: async () => ORIGIN,
      secrets: fakeSecrets(),
      check: async () => {},
      build: () => {
        const api = fakeApi({ failure: null });
        return Object.assign(api, {
          sync: async (request: Request) => {
            seen.push(`${request.method} ${new URL(request.url).pathname}`);
            return new Response('{}', { status: 201 });
          },
        });
      },
    });
    const sync = await handler(event('/sync/acme/validate', 'POST'));
    expect(sync.statusCode).toBe(201);
    expect((await handler(event('/graphql', 'POST'))).statusCode).toBe(200);
    expect(seen).toEqual(['POST /sync/acme/validate']);
  });
});

describe('WP-602b REQ-API-010 AC8 health routes through the Lambda adapter', () => {
  it('REQ-API-010 AC8 GET /healthz answers 200 without a database round trip', async () => {
    const { yoga, repo } = testServer();
    const ping = vi.spyOn(repo, 'ping');
    const handler = lambdaHandler((request) => yoga.fetch(request));
    repo.pingFails = true;
    const result = await handler(event('/healthz'));
    expect(result.statusCode).toBe(200);
    expect(ping).not.toHaveBeenCalled();
  });

  it('REQ-API-010 AC8 GET /readyz asks the database: 200 when it answers, 503 when it does not', async () => {
    const { yoga, repo } = testServer();
    const ping = vi.spyOn(repo, 'ping');
    const handler = lambdaHandler((request) => yoga.fetch(request));
    expect((await handler(event('/readyz'))).statusCode).toBe(200);
    repo.pingFails = true;
    const down = await handler(event('/readyz'));
    expect(down.statusCode).toBe(503);
    expect(ping).toHaveBeenCalledTimes(2);
  });
});

describe('WP-602b REQ-API-010 AC8 health routes through createApiLambda', () => {
  /** The entry over a fake Api whose Yoga answers /readyz 200 once the database is open. */
  const entry = (secrets: ReturnType<typeof fakeSecrets>, database: { up: boolean }) => {
    const logger = captureLogger();
    const build = vi.fn(() => fakeApi({ failure: null }));
    const time = { ms: 0 };
    const handler = createApiLambda(awsEnv(nextArn()), {
      originSecret: async () => ORIGIN,
      clock: { now: () => new Date(time.ms) },
      logger,
      secrets,
      build,
      check: async () => {
        if (!database.up)
          throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
      },
    });
    /** Moves past the /readyz failure cache. */
    const later = () => {
      time.ms += READYZ_FAILURE_CACHE_MS;
    };
    return { handler, build, logger, later, time };
  };

  it('REQ-API-010 AC8 /healthz is 200 with the database down, and reads neither the secret nor the database', async () => {
    const secrets = fakeSecrets();
    const { handler, build } = entry(secrets, { up: false });
    expect((await handler(event('/healthz'))).statusCode).toBe(200);
    expect(secrets.send).not.toHaveBeenCalled();
    expect(build).not.toHaveBeenCalled();
  });

  it('REQ-API-010 AC8 /readyz is 503 while the pool cannot open, and 200 once it can; requests after the failure cache try again', async () => {
    const secrets = fakeSecrets();
    const database = { up: false };
    const { handler, build, logger, later } = entry(secrets, database);
    expect((await handler(event('/readyz'))).statusCode).toBe(503);
    later();
    expect((await handler(event('/readyz'))).statusCode).toBe(503);
    // The failure is kept only briefly: both requests tried to open.
    expect(build).toHaveBeenCalledTimes(2);
    expect((await handler(event('/healthz'))).statusCode).toBe(200);
    database.up = true;
    later();
    expect((await handler(event('/readyz'))).statusCode).toBe(200);
    expect(build).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(logger.lines)).not.toContain(PASSWORD);
  });

  it('REQ-API-010 AC8 /readyz is 503 when the secret cannot be read, and recovers', async () => {
    const secrets = fakeSecrets();
    secrets.send.mockRejectedValueOnce(
      Object.assign(new Error('denied'), { name: 'AccessDeniedException' }),
    );
    const { handler, build, later } = entry(secrets, { up: true });
    expect((await handler(event('/readyz'))).statusCode).toBe(503);
    expect(build).not.toHaveBeenCalled();
    later();
    expect((await handler(event('/readyz'))).statusCode).toBe(200);
    expect(secrets.send).toHaveBeenCalledTimes(2);
  });

  it('WP-603 REQ-API-010 /readyz failures are cached briefly, and the log line carries the error code only', async () => {
    const secrets = fakeSecrets();
    const { handler, build, logger, time } = entry(secrets, { up: false });
    expect((await handler(event('/readyz'))).statusCode).toBe(503);
    time.ms += READYZ_FAILURE_CACHE_MS - 1;
    expect((await handler(event('/readyz'))).statusCode).toBe(503);
    expect((await handler(event('/readyz'))).statusCode).toBe(503);
    // Inside the cache window neither the secret nor the database is asked again.
    expect(build).toHaveBeenCalledTimes(1);
    expect(secrets.send).toHaveBeenCalledTimes(1);
    expect(logger.lines.filter((line) => line.message === 'database.open_failed')).toEqual([
      { message: 'database.open_failed', data: { code: 'ECONNREFUSED' } },
    ]);
    time.ms += 1;
    expect((await handler(event('/readyz'))).statusCode).toBe(503);
    expect(build).toHaveBeenCalledTimes(2);
  });
});
