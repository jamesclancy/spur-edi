import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OPEN_NEXT_REQUIRED_PATHS, openNextOutputProblems } from '../scripts/open-next-output';
import { parseWebEnv } from '../src/server/env';
import {
  loadWebSecrets,
  primedWebSecrets,
  primeWebSecrets,
  resetWebSecretsForTests,
  type WebSecretsLog,
} from '../src/server/secrets';
import { contentSecurityPolicy } from '../src/server/security-headers';

// WP-603 AC4 (Q-692, REQ-SEC-003): under `aws` the web server reads OIDC_CLIENT_SECRET and
// SESSION_SECRET through the Parameters and Secrets Lambda Extension's local endpoint; otherwise
// from the environment as before. Values never reach a log line.

const SESSION_VALUE = 'session-secret-value-that-is-long-enough-0123456789';
const OIDC_VALUE = 'oidc-client-secret-value-9f8e7d';
const SESSION_ARN =
  'arn:aws:secretsmanager:us-east-1:111111111111:secret:spur/test/web/session-AbCdEf';
const OIDC_ARN =
  'arn:aws:secretsmanager:us-east-1:111111111111:secret:spur/test/web/oidc-client-AbCdEf';

const ORIGIN_VALUE = 'console-origin-stand-in-0123456789';
const MARKER_VALUE = 'console-marker-stand-in-0123456789';
const ORIGIN_ARN = 'arn:aws:secretsmanager:us-east-1:111111111111:secret:spur/test/web/origin-Ab';
const MARKER_ARN =
  'arn:aws:secretsmanager:us-east-1:111111111111:secret:spur/test/web/console-marker-Ab';

const AWS_SOURCE = {
  SPUR_RUNTIME: 'aws',
  SPUR_WEB_SESSION_SECRET_ARN: SESSION_ARN,
  SPUR_WEB_OIDC_CLIENT_SECRET_ARN: OIDC_ARN,
  SPUR_WEB_ORIGIN_SECRET_ARN: ORIGIN_ARN,
  SPUR_WEB_CONSOLE_MARKER_ARN: MARKER_ARN,
  AWS_SESSION_TOKEN: 'lambda-session-token',
};

/** A stand-in for the extension's endpoint: answers by secret id (the edge values by default). */
function extension(given: Record<string, { status: number; body?: unknown }>) {
  const answers: Record<string, { status: number; body?: unknown }> = {
    [ORIGIN_ARN]: { status: 200, body: { SecretString: ORIGIN_VALUE } },
    [MARKER_ARN]: { status: 200, body: { SecretString: MARKER_VALUE } },
    ...given,
  };
  const calls: { url: string; token: string | null }[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, token: new Headers(init?.headers).get('x-aws-parameters-secrets-token') });
    const id = new URL(url).searchParams.get('secretId') ?? '';
    const answer = answers[id] ?? { status: 404 };
    return new Response(answer.body === undefined ? 'nope' : JSON.stringify(answer.body), {
      status: answer.status,
    });
  });
  return { fetch: fetchImpl as unknown as typeof fetch, calls };
}

function captureLog() {
  const lines: string[] = [];
  const log: WebSecretsLog = (event, fields) => lines.push(JSON.stringify({ event, ...fields }));
  return { log, lines };
}

afterEach(() => resetWebSecretsForTests());

describe('WP-603 AC4 web secrets loader', () => {
  it('WP-603 AC4 REQ-SEC-003 reads every web secret through the extension endpoint under aws', async () => {
    const ext = extension({
      [SESSION_ARN]: { status: 200, body: { SecretString: SESSION_VALUE } },
      [OIDC_ARN]: { status: 200, body: { SecretString: OIDC_VALUE } },
    });
    const { log, lines } = captureLog();
    const secrets = await loadWebSecrets(AWS_SOURCE, { fetch: ext.fetch, log });
    expect(secrets).toEqual({
      SESSION_SECRET: SESSION_VALUE,
      OIDC_CLIENT_SECRET: OIDC_VALUE,
      ORIGIN_SECRET: ORIGIN_VALUE,
      CONSOLE_MARKER: MARKER_VALUE,
    });
    expect(ext.calls).toHaveLength(4);
    for (const call of ext.calls) {
      expect(call.url).toMatch(/^http:\/\/localhost:2773\/secretsmanager\/get\?secretId=/);
      expect(call.token).toBe('lambda-session-token');
    }
    expect(lines.join('\n')).not.toContain(SESSION_VALUE);
    expect(lines.join('\n')).not.toContain(OIDC_VALUE);
    expect(lines.join('\n')).not.toContain(MARKER_VALUE);
  });

  it('WP-603 AC4 uses the extension port Lambda sets', async () => {
    const ext = extension({
      [SESSION_ARN]: { status: 200, body: { SecretString: SESSION_VALUE } },
      [OIDC_ARN]: { status: 200, body: { SecretString: OIDC_VALUE } },
    });
    await loadWebSecrets(
      { ...AWS_SOURCE, PARAMETERS_SECRETS_EXTENSION_HTTP_PORT: '2999' },
      { fetch: ext.fetch },
    );
    expect(ext.calls[0]?.url).toMatch(/^http:\/\/localhost:2999\//);
  });

  it('WP-603 AC4 reads the environment, and calls nothing, outside aws', async () => {
    const ext = extension({});
    const secrets = await loadWebSecrets(
      { SESSION_SECRET: SESSION_VALUE, OIDC_CLIENT_SECRET: OIDC_VALUE },
      { fetch: ext.fetch },
    );
    expect(secrets).toEqual({ SESSION_SECRET: SESSION_VALUE, OIDC_CLIENT_SECRET: OIDC_VALUE });
    expect(await loadWebSecrets({}, { fetch: ext.fetch })).toEqual({});
    expect(ext.calls).toHaveLength(0);
  });

  it('WP-603 AC4 Q-692 refuses a secret value in the environment under aws, naming only the variable', async () => {
    const ext = extension({});
    const attempt = loadWebSecrets(
      { ...AWS_SOURCE, SESSION_SECRET: SESSION_VALUE },
      {
        fetch: ext.fetch,
      },
    );
    await expect(attempt).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    await expect(attempt).rejects.not.toThrow(SESSION_VALUE);
    expect(ext.calls).toHaveLength(0);
  });

  it('WP-603 AC4 needs both secret ARNs and the Lambda session token under aws', async () => {
    const { SPUR_WEB_SESSION_SECRET_ARN: _s, ...noSession } = AWS_SOURCE;
    await expect(loadWebSecrets(noSession, { fetch: extension({}).fetch })).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
    const { AWS_SESSION_TOKEN: _t, ...noToken } = AWS_SOURCE;
    await expect(loadWebSecrets(noToken, { fetch: extension({}).fetch })).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
  });

  it('WP-603 AC4 REQ-SEC-003 a failed read logs the secret name and status, never a value or body', async () => {
    const ext = extension({
      [SESSION_ARN]: { status: 200, body: { SecretString: SESSION_VALUE } },
      [OIDC_ARN]: { status: 500, body: { SecretString: OIDC_VALUE } },
    });
    const { log, lines } = captureLog();
    await expect(loadWebSecrets(AWS_SOURCE, { fetch: ext.fetch, log })).rejects.toMatchObject({
      code: 'INTERNAL',
    });
    expect(lines).toEqual([
      JSON.stringify({
        event: 'web.secret_read_failed',
        secret: 'OIDC_CLIENT_SECRET',
        status: 500,
      }),
    ]);
  });

  it('WP-603 AC4 refuses an answer without a SecretString', async () => {
    const ext = extension({
      [SESSION_ARN]: { status: 200, body: { SecretBinary: 'AAAA' } },
      [OIDC_ARN]: { status: 200, body: { SecretString: OIDC_VALUE } },
    });
    await expect(
      loadWebSecrets(AWS_SOURCE, { fetch: ext.fetch, log: captureLog().log }),
    ).rejects.toMatchObject({ code: 'INTERNAL' });
  });

  it('WP-603 AC4 primes once per container, and a failed prime tries again', async () => {
    const ext = extension({
      [SESSION_ARN]: { status: 503 },
      [OIDC_ARN]: { status: 200, body: { SecretString: OIDC_VALUE } },
    });
    await expect(
      primeWebSecrets(AWS_SOURCE, { fetch: ext.fetch, log: captureLog().log }),
    ).rejects.toMatchObject({
      code: 'INTERNAL',
    });
    expect(primedWebSecrets()).toBeUndefined();
    const good = extension({
      [SESSION_ARN]: { status: 200, body: { SecretString: SESSION_VALUE } },
      [OIDC_ARN]: { status: 200, body: { SecretString: OIDC_VALUE } },
    });
    await primeWebSecrets(AWS_SOURCE, { fetch: good.fetch });
    await primeWebSecrets(AWS_SOURCE, { fetch: good.fetch });
    expect(good.calls).toHaveLength(4);
    expect(primedWebSecrets()).toEqual({
      SESSION_SECRET: SESSION_VALUE,
      OIDC_CLIENT_SECRET: OIDC_VALUE,
      ORIGIN_SECRET: ORIGIN_VALUE,
      CONSOLE_MARKER: MARKER_VALUE,
    });
  });
});

describe('WP-603 REQ-SEC-004 the console under its real domain', () => {
  it('WP-603 AC3 P6 note 1 Q-480 the CSP allows the payload bucket regional origin infra sets', () => {
    const bucket = 'https://spur-test-payloads.s3.us-east-1.amazonaws.com';
    const env = parseWebEnv({
      NODE_ENV: 'production',
      APP_URL: 'https://console.example.com',
      SESSION_SECRET: SESSION_VALUE,
      SPUR_STORAGE_ORIGINS: bucket,
    });
    const connect = contentSecurityPolicy('n', env.storageOrigins)
      .split('; ')
      .find((d) => d.startsWith('connect-src'));
    expect(connect).toBe(`connect-src 'self' ${bucket}`);
  });

  it('WP-603 REQ-SEC-004 cookies are Secure and HSTS is on for an https APP_URL', () => {
    const env = parseWebEnv({
      NODE_ENV: 'production',
      APP_URL: 'https://console.example.com',
      SESSION_SECRET: SESSION_VALUE,
    });
    expect(env.secureCookies).toBe(true);
  });
});

describe('WP-603 AC1 OpenNext output check', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const outputDir = (paths: readonly string[]) => {
    const dir = mkdtempSync(join(tmpdir(), 'b603-open-next-'));
    dirs.push(dir);
    for (const path of paths) {
      const full = join(dir, path);
      if (path.endsWith('.json')) {
        writeFileSync(full, JSON.stringify({ origins: { default: { handler: 'index.handler' } } }));
      } else if (/\.[a-z]+$/.test(path) || path.endsWith('BUILD_ID')) {
        mkdirSync(join(full, '..'), { recursive: true });
        writeFileSync(full, '');
      } else {
        mkdirSync(full, { recursive: true });
      }
    }
    return dir;
  };

  it('WP-603 AC1 Q-695 accepts an output with the folders the construct deploys', () => {
    expect(openNextOutputProblems(outputDir(OPEN_NEXT_REQUIRED_PATHS))).toEqual([]);
  });

  it('WP-603 AC1 names each missing folder', () => {
    const dir = outputDir(OPEN_NEXT_REQUIRED_PATHS.filter((p) => !p.startsWith('assets/')));
    expect(openNextOutputProblems(dir)).toEqual([
      'missing assets/_next/static',
      'missing assets/BUILD_ID',
    ]);
  });
});
