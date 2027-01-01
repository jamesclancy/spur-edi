// The `inbound-http` Lambda entry for `POST /inbound/{tenant}/{channel}` (WP-602b, REQ-API-010,
// REQ-CH-008): the http-in handler the local API server mounts (REQ-ARC-005), over the `aws`
// adapter set. It reads channel settings from the snapshot and keys from the SecretStore, and
// needs no database.
import { createAwsAdapters, deploymentBucketsOf, parseAwsAdapterEnv } from '@spur/adapters-aws';
import type { Logger } from '@spur/adapters-local';
import { destinationPolicyFor } from '@spur/channels';
import { maxFileBytesFrom } from '@spur/engine';
import type { AdapterSet } from '@spur/ports';
import { z } from 'zod';
import { apiChannelClients, apiChannelRegistry } from './channel-registry.ts';
import {
  clientIdentityOf,
  type HttpApiEventV2,
  type HttpApiResultV2,
  originSecretFromEnv,
  requireOrigin,
  toRequest,
  toResult,
} from './lambda-adapter.ts';
import { createInboundHandler, stdoutLogger } from './wiring.ts';

/**
 * Q-693: the largest body `inbound-http` accepts under `aws`, 4 MiB, so that a base64-encoded
 * body still fits Lambda's synchronous payload. It applies first, before the body is read or any
 * channel is looked up. Then the smaller of the channel's `maxBodyBytes` and the file cap
 * (`SPUR_MAX_FILE_BYTES`, NFR-06) applies as the body is read (WP-715). A file cap below 4 MiB
 * lowers this first check too.
 */
export const AWS_INBOUND_BODY_CAP = 4 * 1024 * 1024;

export interface InboundLambdaOptions {
  logger?: Logger;
  /** The adapter set; default `createAwsAdapters(source)`. Tests pass memory adapters. */
  adapters?: AdapterSet;
  /** The CloudFront origin secret (Q-694); default read through the Lambda extension. */
  originSecret?: () => Promise<string>;
}

/** The mutual TLS custom domain (REQ-CH-008), when the environment has one. */
const mtlsEnvSchema = z.object({ SPUR_MTLS_DOMAIN: z.string().min(1).max(253).optional() });

/** The http-in error answer, in the handler's own shape. */
const tooLarge = (): Promise<HttpApiResultV2> =>
  toResult(
    new Response(
      JSON.stringify({
        error: { code: 'FILE_TOO_LARGE', message: 'The body is larger than this endpoint allows' },
      }),
      {
        status: 413,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      },
    ),
  );

/** The decoded size of the event's body, without decoding it. */
function bodyBytes(event: HttpApiEventV2): number {
  const body = event.body ?? '';
  if (!event.isBase64Encoded) return Buffer.byteLength(body, 'utf8');
  const padding = body.endsWith('==') ? 2 : body.endsWith('=') ? 1 : 0;
  return Math.floor((body.length * 3) / 4) - padding;
}

/** The declared `Content-Length`, whatever the header's case; undefined when absent. */
function declaredLength(event: HttpApiEventV2): number | undefined {
  for (const [name, value] of Object.entries(event.headers ?? {})) {
    if (name.toLowerCase() === 'content-length' && value !== undefined) return Number(value);
  }
  return undefined;
}

/**
 * The `inbound-http` handler (WP-602b deliverable 3): a body over the Q-693 cap, or over a lower
 * file cap, is answered with 413 `FILE_TOO_LARGE` before it is read or decoded and before any
 * channel lookup; anything else goes to the same handler as the local mount, which applies the
 * smaller of the channel's own `maxBodyBytes` and the file cap (WP-715).
 */
export function createInboundLambda(
  source: Record<string, string | undefined>,
  options: InboundLambdaOptions = {},
): (event: HttpApiEventV2) => Promise<HttpApiResultV2> {
  // Refuses an AWS endpoint override, as every `aws` entry does (section 4).
  const env = parseAwsAdapterEnv(source);
  // NFR-06 (WP-715): the worker's file cap, by the same parser; CONFIG_INVALID on a bad value.
  const maxFileBytes = maxFileBytesFrom(source);
  const bodyCap = Math.min(AWS_INBOUND_BODY_CAP, maxFileBytes);
  const logger = options.logger ?? stdoutLogger;
  const adapters = options.adapters ?? createAwsAdapters(source, { logger });
  const channels = apiChannelRegistry({
    clock: adapters.clock,
    localdir: false,
    destinations: destinationPolicyFor('aws', env.SPUR_CHANNEL_ALLOWED_NETWORKS),
    ...apiChannelClients('aws', {
      as2StubRoot: '',
      adapters,
      logger,
      aws: {
        region: env.SPUR_AWS_REGION,
        payloadBucket: env.SPUR_S3_BUCKET,
        deploymentBuckets: deploymentBucketsOf(env),
        transferEnabled: env.SPUR_TRANSFER_ENABLED,
      },
    }),
  });
  const inbound = createInboundHandler({
    adapters,
    channels,
    log: logger,
    metrics: (line) => {
      process.stdout.write(`${line}\n`);
    },
    maxFileBytes,
  });
  const { SPUR_MTLS_DOMAIN: mtlsDomain } = mtlsEnvSchema.parse(source);
  /** A request API Gateway authenticated by mutual TLS on the mTLS domain (Q-694 point 2). */
  const viaMtls = (event: HttpApiEventV2) =>
    mtlsDomain !== undefined &&
    event.requestContext.domainName === mtlsDomain &&
    clientIdentityOf(event) !== undefined;
  const handle = async (event: HttpApiEventV2): Promise<HttpApiResultV2> => {
    // Q-693: refused before the body is read.
    const declared = declaredLength(event);
    if (declared !== undefined && declared > bodyCap) return tooLarge();
    if (bodyBytes(event) > bodyCap) return tooLarge();
    // REQ-CH-008: the verified certificate subject is the http-in edge context; a request that
    // came through CloudFront has none, so a channel that requires mTLS refuses it.
    const clientIdentity = viaMtls(event) ? clientIdentityOf(event) : undefined;
    return toResult(
      await inbound(toRequest(event), clientIdentity === undefined ? {} : { clientIdentity }),
    );
  };
  // WP-603 AC6, Q-694: through CloudFront (origin secret) or the mTLS domain only.
  return requireOrigin(handle, {
    secret: options.originSecret ?? originSecretFromEnv(source),
    exempt: viaMtls,
    onUnavailable: (code) => logger.warn('origin.secret_unavailable', { code }),
  });
}

let entry: ((event: HttpApiEventV2) => Promise<HttpApiResultV2>) | undefined;

/** The Lambda handler: built from `process.env` on the first invocation of the container. */
export const handler = (event: HttpApiEventV2): Promise<HttpApiResultV2> => {
  entry ??= createInboundLambda(process.env);
  return entry(event);
};
