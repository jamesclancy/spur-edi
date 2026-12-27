import { SpurError } from '@spur/domain';
import type { ZodType, z } from 'zod';
import { DESTINATION_REFUSED_MESSAGE, DestinationRefused } from '../destination/policy.ts';
import { logPollRefusals, logSendRefusals } from '../destination/refusal-log.ts';
import { isTempName, tempName } from '../filename.ts';
import { openSource, sendStep, throwIfStopped, tidyStep } from '../stop.ts';
import type {
  ChannelTestResult,
  InboundChannelAdapter,
  IncomingFile,
  OutboundChannelAdapter,
  Secrets,
} from '../types.ts';
import type { S3ChannelClient, S3ClientConfig, S3ClientFactory } from './client.ts';
import {
  normalizePrefix,
  S3_SECRET_FIELDS,
  type S3InboundSettings,
  type S3OutboundSettings,
  s3InboundSettingsSchema,
  s3OutboundSettingsSchema,
} from './settings.ts';

export const S3_CHANNEL_TYPE = 's3';

export interface S3AdapterOptions {
  clientFactory: S3ClientFactory;
  /**
   * Accept the `endpoint` setting. Only the local runner sets it, for the local S3-compatible
   * server; in AWS a channel may not point the runtime's credentials at another host.
   */
  allowEndpointOverride?: boolean;
  /**
   * Q-704, under `aws`: the channel must carry its own credentials. Without them the adapter
   * answers CHANNEL_AUTH and builds no client, so the runtime's own role is never used for a
   * tenant's channel.
   */
  requireCredentials?: boolean;
  /**
   * Q-704, under `aws`: the deployment's own buckets. A channel naming one is refused at save
   * (CONFIG_INVALID on `bucket`) and at connect (CHANNEL_UNREACHABLE, like any refused destination).
   */
  deploymentBuckets?: readonly string[];
}

type Connection = Pick<S3InboundSettings, 'region' | 'endpoint' | 'forcePathStyle'>;

const OK: ChannelTestResult = { ok: true, latencyMs: null, errorCode: null, message: null };

const baseName = (key: string): string => key.slice(key.lastIndexOf('/') + 1);

/** The message of an `s3` channel without credentials under `aws` (Q-704). */
export const S3_NEEDS_CREDENTIALS =
  'This channel needs credentials: set its access key id and secret access key';

const DEPLOYMENT_BUCKET = 'deployment-bucket';

/** The settings schema with the Q-704 save-time check: no deployment bucket. */
function withoutDeploymentBuckets<S extends { bucket: string }>(
  schema: ZodType<S>,
  options: S3AdapterOptions,
): ZodType<S> {
  const own = options.deploymentBuckets ?? [];
  if (own.length === 0) return schema;
  return (schema as unknown as z.ZodType<S>).superRefine((settings, ctx) => {
    if (own.includes(settings.bucket)) {
      ctx.addIssue({ code: 'custom', path: ['bucket'], message: DESTINATION_REFUSED_MESSAGE });
    }
  }) as unknown as ZodType<S>;
}

function connect(
  options: S3AdapterOptions,
  s: Connection & { bucket: string },
  secrets: Secrets,
): S3ChannelClient {
  // Q-704: refused before any client exists, so nothing reaches the bucket.
  if (options.deploymentBuckets?.includes(s.bucket))
    throw new DestinationRefused(DEPLOYMENT_BUCKET);
  if (s.endpoint !== undefined && options.allowEndpointOverride !== true) {
    throw new SpurError('CONFIG_INVALID', 'The s3 endpoint override is only for local runs', {
      details: { setting: 'endpoint' },
    });
  }
  const { accessKeyId, secretAccessKey } = secrets;
  if ((accessKeyId === undefined) !== (secretAccessKey === undefined)) {
    throw new SpurError('CONFIG_INVALID', 'Set both s3 credential fields or neither', {
      details: { fields: ['accessKeyId', 'secretAccessKey'] },
    });
  }
  if (options.requireCredentials === true && accessKeyId === undefined) {
    throw new SpurError('CHANNEL_AUTH', S3_NEEDS_CREDENTIALS, {
      details: { fields: ['accessKeyId', 'secretAccessKey'] },
    });
  }
  const config: S3ClientConfig = {
    region: s.region,
    forcePathStyle: s.forcePathStyle ?? s.endpoint !== undefined,
    ...(s.endpoint === undefined ? {} : { endpoint: s.endpoint }),
    ...(accessKeyId === undefined || secretAccessKey === undefined
      ? {}
      : { credentials: { accessKeyId, secretAccessKey } }),
  };
  return options.clientFactory(config);
}

/** Inbound `s3`: polls a bucket prefix (the local twin, Q-012); events use `receiveS3Object`. */
export function createS3InboundAdapter(
  options: S3AdapterOptions,
): InboundChannelAdapter<S3InboundSettings> {
  return {
    type: S3_CHANNEL_TYPE,
    settings: withoutDeploymentBuckets(s3InboundSettingsSchema, options),
    secretFields: S3_SECRET_FIELDS,
    poll: logPollRefusals(async function* (_ctx, s, secrets) {
      const client = connect(options, s, secrets);
      const objects = await client.list(s.bucket, normalizePrefix(s.prefix));
      for (const object of objects) {
        if (isTempName(baseName(object.key))) continue;
        const file: IncomingFile = {
          remoteId: object.key,
          name: baseName(object.key),
          size: object.size,
          modifiedAt: object.lastModified,
          open: () => client.get(s.bucket, object.key),
          meta: { bucket: s.bucket, key: object.key },
        };
        yield file;
      }
    }),
    async afterStore(file, s, secrets) {
      if (s.postAction === 'leave') return;
      const client = connect(options, s, secrets);
      if (s.postAction === 'move' && s.moveTo !== undefined) {
        await client.copy(s.bucket, file.remoteId, `${normalizePrefix(s.moveTo)}${file.name}`);
      }
      await client.delete(s.bucket, file.remoteId);
    },
    async test(s, secrets) {
      await connect(options, s, secrets).list(s.bucket, normalizePrefix(s.prefix), 1);
      return { ...OK };
    },
  };
}

/** Outbound `s3`: put under a temporary key, copy to the final key, delete the temporary one. */
export function createS3OutboundAdapter(
  options: S3AdapterOptions,
): OutboundChannelAdapter<S3OutboundSettings> {
  return {
    type: S3_CHANNEL_TYPE,
    settings: withoutDeploymentBuckets(s3OutboundSettingsSchema, options),
    secretFields: S3_SECRET_FIELDS,
    supportsRename: true,
    send: logSendRefusals(async (ctx, file, s, secrets) => {
      const { signal } = ctx;
      throwIfStopped(signal);
      const startedAt = ctx.clock.now();
      if (file.filename.includes('/') || file.filename === '') {
        throw new SpurError('CONFIG_INVALID', 'Outbound filename must be one key segment');
      }
      const client = connect(options, s, secrets);
      const prefix = normalizePrefix(s.keyPrefix);
      const finalKey = `${prefix}${file.filename}`;
      const receipt = { remoteName: file.filename, remoteId: finalKey, startedAt };
      // REQ-ENG-006: on a repeat, a final key of the same size means the earlier send landed.
      if (file.mayHaveSent === true) {
        const existing = await sendStep(signal, () => client.head(s.bucket, finalKey));
        if (existing?.size === file.size) {
          return { ...receipt, bytes: 0, completedAt: ctx.clock.now(), alreadyPresent: true };
        }
      }
      const body = await openSource(signal, file);
      const put = (key: string): Promise<void> =>
        sendStep(signal, () => client.put(s.bucket, key, body, file.size, signal), {
          stop: () => body.destroy(),
        });
      if (s.rename) {
        const temporaryKey = `${prefix}${tempName(file.filename)}`;
        const removeTemporary = () => tidyStep(signal, () => client.delete(s.bucket, temporaryKey));
        try {
          await put(temporaryKey);
          await sendStep(signal, () => client.copy(s.bucket, temporaryKey, finalKey));
        } catch (error) {
          if (signal.aborted) await removeTemporary();
          throw error;
        }
        await removeTemporary();
      } else {
        // A put is atomic: a stopped one leaves the final key as it was.
        await put(finalKey);
      }
      return { ...receipt, bytes: file.size, completedAt: ctx.clock.now() };
    }),
    async test(s, secrets) {
      await connect(options, s, secrets).headBucket(s.bucket);
      return { ...OK };
    },
  };
}
