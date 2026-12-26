import { createAdapters, type LocalAdapterSet } from '@spur/adapters-local';
import type { CompiledConfig } from '@spur/ports';
import { describe, expect, it, vi } from 'vitest';
import { createInboundLambda } from '../src/inbound-lambda.ts';
import { createApiLambda } from '../src/lambda.ts';
import {
  type HttpApiEventV2,
  type HttpApiResultV2,
  ORIGIN_SECRET_HEADER,
  originSecretFromEnv,
  requireOrigin,
} from '../src/lambda-adapter.ts';
import { captureLogger } from './fakes.ts';

// WP-603 AC6 (Q-694): the HTTP API serves only what CloudFront forwards, proven by its origin
// header; AC7 (REQ-CH-008): a request on the mTLS domain carries the verified client certificate
// subject to the http-in handler as its edge context.

const ORIGIN = 'origin-header-stand-in-0123456789';
const ORIGIN_ARN = 'arn:aws:secretsmanager:us-east-1:111111111111:secret:spur/test/edge/origin-AbC';
const MTLS_DOMAIN = 'mtls.test.spur.invalid';
const SUBJECT = 'CN=edi.partner.example,O=Partner Inc,C=US';

const id = (n: number) => `01940000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const TENANT = id(0x603);
const IN = id(0x6031);
const API_KEY = 'api-key-for-the-wp-603-test';

/** The `aws` variables the entries read; placeholders, not secrets. */
const AWS_ENV: Record<string, string> = {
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
  SPUR_DATABASE_SECRET_ARN: 'arn:aws:secretsmanager:us-east-1:111111111111:secret:spur/test/db/app',
  SPUR_DATABASE_HOST: 'spur-test-db-proxy.proxy-abc.us-east-1.rds.amazonaws.com',
  SPUR_ORIGIN_SECRET_ARN: ORIGIN_ARN,
  SPUR_MTLS_DOMAIN: MTLS_DOMAIN,
  AWS_SESSION_TOKEN: 'lambda-session-token',
};

const event = (path: string, headers: Record<string, string> = {}): HttpApiEventV2 => ({
  rawPath: path,
  headers,
  requestContext: { domainName: 'api.test.spur.invalid', http: { method: 'GET' } },
});

const ok = async (seen: HttpApiEventV2): Promise<HttpApiResultV2> => ({
  statusCode: 200,
  headers: {},
  body: JSON.stringify(seen.headers ?? {}),
  isBase64Encoded: false,
});

describe('WP-603 AC6 Q-694 requests that bypass CloudFront are refused', () => {
  it('WP-603 AC6 the api entry refuses a request without the origin header under aws, before any secret or database work', async () => {
    const secrets = { send: vi.fn() };
    const build = vi.fn();
    const handler = createApiLambda(AWS_ENV, {
      originSecret: async () => ORIGIN,
      secrets: secrets as never,
      build,
      logger: captureLogger(),
    });
    const attempts: Record<string, string>[] = [{}, { [ORIGIN_SECRET_HEADER]: 'wrong-value' }];
    for (const headers of attempts) {
      const result = await handler(event('/graphql', headers));
      expect(result.statusCode).toBe(403);
    }
    // Even liveness: a direct call to the execute-api endpoint learns nothing.
    expect((await handler(event('/healthz'))).statusCode).toBe(403);
    expect((await handler(event('/healthz', { 'X-Spur-Origin-Secret': ORIGIN }))).statusCode).toBe(
      200,
    );
    expect(secrets.send).not.toHaveBeenCalled();
    expect(build).not.toHaveBeenCalled();
  });

  it('WP-603 AC6 the inbound entry refuses a request without the origin header', async () => {
    const handler = createInboundLambda(AWS_ENV, {
      adapters: await adapters(),
      logger: captureLogger(),
      originSecret: async () => ORIGIN,
    });
    expect((await handler(post({}))).statusCode).toBe(403);
    // Past the check, the channel itself answers: it requires mTLS, which CloudFront cannot give.
    expect((await handler(post({ [ORIGIN_SECRET_HEADER]: ORIGIN }))).statusCode).toBe(401);
  });

  it('WP-603 AC6 the header is removed before the application sees the request', async () => {
    const guarded = requireOrigin(ok, { secret: async () => ORIGIN });
    const result = await guarded(
      event('/graphql', { [ORIGIN_SECRET_HEADER]: ORIGIN, 'X-Spur-Console': 'marker', a: '1' }),
    );
    // The console marker (read only by the API web ACL) goes too.
    expect(JSON.parse(result.body)).toEqual({ a: '1' });
  });

  it('WP-603 AC6 an unreadable secret is 503 and logs the error code only; the next request reads again', async () => {
    const secret = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(Object.assign(new Error(`value ${ORIGIN}`), { name: 'TypeError' }))
      .mockResolvedValue(ORIGIN);
    const codes: string[] = [];
    const guarded = requireOrigin(ok, { secret, onUnavailable: (code) => codes.push(code) });
    const headers = { [ORIGIN_SECRET_HEADER]: ORIGIN };
    expect((await guarded(event('/graphql', headers))).statusCode).toBe(503);
    expect(codes).toEqual(['TypeError']);
    expect((await guarded(event('/graphql', headers))).statusCode).toBe(200);
  });

  it('WP-603 AC6 Q-692 the secret is read through the extension endpoint once per container', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      Response.json({ SecretString: ORIGIN }),
    );
    const read = originSecretFromEnv(AWS_ENV, fetchImpl as unknown as typeof fetch);
    expect(await read()).toBe(ORIGIN);
    expect(await read()).toBe(ORIGIN);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(String(url)).toBe(
      `http://localhost:2773/secretsmanager/get?secretId=${encodeURIComponent(ORIGIN_ARN)}`,
    );
    expect(new Headers(init?.headers).get('x-aws-parameters-secrets-token')).toBe(
      'lambda-session-token',
    );
  });

  it('WP-603 AC6 a failed extension read is not kept, and the ARN is required', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response('denied', { status: 400 }))
      .mockResolvedValue(Response.json({ SecretString: ORIGIN }));
    const read = originSecretFromEnv(AWS_ENV, fetchImpl as unknown as typeof fetch);
    await expect(read()).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(await read()).toBe(ORIGIN);
    const { SPUR_ORIGIN_SECRET_ARN: _arn, ...without } = AWS_ENV;
    expect(() => originSecretFromEnv(without)).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
  });
});

/** One http-in channel that requires mTLS from SUBJECT, with an API key as well. */
function config(): CompiledConfig {
  return {
    tenantId: TENANT,
    version: 1,
    checksum: '',
    builtAt: '2026-12-26T00:00:00.000Z',
    routes: [],
    translationRules: [],
    grammars: [],
    mappingBundles: [],
    codeLists: [],
    partners: [],
    partnerGroups: [],
    channels: [
      {
        id: IN,
        code: 'IN',
        name: 'in',
        direction: 'in',
        type: 'http-in',
        settings: {
          auth: 'apiKey',
          mtls: { allowedIdentities: [SUBJECT] },
        } as unknown as CompiledConfig['channels'][number]['settings'],
        secretRef: `channel/${IN}`,
        timezone: 'UTC',
        archive: false,
      },
    ],
  } as unknown as CompiledConfig;
}

async function adapters(): Promise<LocalAdapterSet> {
  const set = createAdapters('memory', {}, { logger: captureLogger() });
  await set.configSnapshots.publish(TENANT, config());
  await set.secrets.put(`channel/${IN}`, { apiKey: API_KEY });
  return set;
}

function post(
  headers: Record<string, string>,
  context: Partial<HttpApiEventV2['requestContext']> = {},
): HttpApiEventV2 {
  return {
    rawPath: `/inbound/${TENANT}/${IN}`,
    rawQueryString: 'filename=orders.edi',
    headers: { 'content-type': 'application/octet-stream', 'x-spur-api-key': API_KEY, ...headers },
    body: 'UNA:+.? ',
    isBase64Encoded: false,
    requestContext: { domainName: 'api.test.spur.invalid', http: { method: 'POST' }, ...context },
  };
}

describe('WP-603 AC7 REQ-CH-008 the mTLS domain', () => {
  const mtls = { domainName: MTLS_DOMAIN, authentication: { clientCert: { subjectDN: SUBJECT } } };

  it('WP-603 AC7 REQ-CH-008 the verified client certificate subject reaches the http-in edge context', async () => {
    const handler = createInboundLambda(AWS_ENV, {
      adapters: await adapters(),
      logger: captureLogger(),
      originSecret: async () => ORIGIN,
    });
    // No origin header: mutual TLS on the mTLS domain authenticated the caller.
    expect((await handler(post({}, mtls))).statusCode).toBe(202);
  });

  it('WP-603 AC7 REQ-CH-008 the same channel through CloudFront has no client identity and is refused', async () => {
    const handler = createInboundLambda(AWS_ENV, {
      adapters: await adapters(),
      logger: captureLogger(),
      originSecret: async () => ORIGIN,
    });
    expect((await handler(post({ [ORIGIN_SECRET_HEADER]: ORIGIN }))).statusCode).toBe(401);
  });

  it('WP-603 AC7 a subject the channel does not list is refused', async () => {
    const handler = createInboundLambda(AWS_ENV, {
      adapters: await adapters(),
      logger: captureLogger(),
      originSecret: async () => ORIGIN,
    });
    const other = { ...mtls, authentication: { clientCert: { subjectDN: 'CN=someone.else' } } };
    expect((await handler(post({}, other))).statusCode).toBe(401);
  });

  it('WP-603 AC6 AC7 a client certificate is honoured only on the configured mTLS domain', async () => {
    const handler = createInboundLambda(AWS_ENV, {
      adapters: await adapters(),
      logger: captureLogger(),
      originSecret: async () => ORIGIN,
    });
    const elsewhere = { ...mtls, domainName: 'abc123.execute-api.us-east-1.amazonaws.com' };
    expect((await handler(post({}, elsewhere))).statusCode).toBe(403);
    const { SPUR_MTLS_DOMAIN: _domain, ...noMtls } = AWS_ENV;
    const withoutDomain = createInboundLambda(noMtls, {
      adapters: await adapters(),
      logger: captureLogger(),
      originSecret: async () => ORIGIN,
    });
    expect((await withoutDomain(post({}, mtls))).statusCode).toBe(403);
  });

  /** Headers a caller might use to claim a certificate identity; only API Gateway's TLS counts. */
  const forged = {
    'x-client-subject': SUBJECT,
    'x-client-cert-subject': SUBJECT,
    'x-amzn-mtls-clientcert-subject': SUBJECT,
    'x-ssl-client-s-dn': SUBJECT,
    'x-forwarded-client-cert': `Subject="${SUBJECT}"`,
  };

  it('WP-603 AC7 REQ-CH-008 a forged identity header through CloudFront is ignored, so the mTLS channel refuses', async () => {
    const handler = createInboundLambda(AWS_ENV, {
      adapters: await adapters(),
      logger: captureLogger(),
      originSecret: async () => ORIGIN,
    });
    const result = await handler(post({ [ORIGIN_SECRET_HEADER]: ORIGIN, ...forged }));
    expect(result.statusCode).toBe(401);
    expect(JSON.parse(result.body)).toMatchObject({ error: { code: 'CHANNEL_AUTH' } });
  });

  it('WP-603 AC6 AC7 on the mTLS domain a request without a verified client certificate gets no identity and no exemption', async () => {
    const handler = createInboundLambda(AWS_ENV, {
      adapters: await adapters(),
      logger: captureLogger(),
      originSecret: async () => ORIGIN,
    });
    const noCert = { domainName: MTLS_DOMAIN };
    // Not exempt from the origin check: without the header it is refused before any lookup.
    expect((await handler(post(forged, noCert))).statusCode).toBe(403);
    const empty = { domainName: MTLS_DOMAIN, authentication: { clientCert: { subjectDN: '' } } };
    expect((await handler(post(forged, empty))).statusCode).toBe(403);
    // With the origin header it is served, but forged headers give it no identity.
    expect(
      (await handler(post({ [ORIGIN_SECRET_HEADER]: ORIGIN, ...forged }, noCert))).statusCode,
    ).toBe(401);
  });
});
