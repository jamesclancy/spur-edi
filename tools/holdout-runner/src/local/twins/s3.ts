import { Readable } from 'node:stream';
import {
  isTempName,
  normalizePrefix,
  type S3ChannelClient,
  type S3ClientConfig,
  type S3ClientFactory,
} from '@spur/channels';
import { z } from 'zod';
import type { OutboundFile } from '../../target.ts';
import {
  guardDriver,
  notEmpty,
  relocated,
  type TwinCallBounds,
  type TwinChannel,
  type TwinDriver,
  twinError,
  twinSettings,
} from './driver.ts';

/**
 * The local stack's S3 credentials (`SPUR_AWS_*`): the twin always signs with these, since a
 * bundle carries none (WP-314c).
 */
export interface S3TwinStack {
  credentials: { accessKeyId: string; secretAccessKey: string };
}

/**
 * The `s3` twin on `--target aws` (CR-065 section 3, WP-608g): the twin bucket of the target
 * config, signed with the operator's default credential chain (no endpoint, no stack keys), and
 * only keys under a prefix that holds the scenario token.
 */
export interface S3RemoteTwin {
  /** The twin bucket and its region (`twins.s3` of the target config). */
  bucket: string;
  region: string;
  /** The scenario token of the session: every prefix the twin touches must contain it. */
  scenario: string;
}

export interface S3TwinOptions {
  /** `createAwsS3ClientFactory` from `@spur/adapters-aws`; unit tests pass a memory server's. */
  clientFactory: S3ClientFactory;
  /** The local stack's keys; absent on `aws`, where `remote` is given instead. */
  stack?: S3TwinStack;
  remote?: S3RemoteTwin;
  /** WP-608j: the operation and close bounds of the driver's calls. */
  bounds?: TwinCallBounds;
}

// The connection fields of section 11 row `s3`, with the defaults of the worker's s3 adapter, so
// the twin talks to the server the worker talks to.
const settingsSchema = z.looseObject({
  bucket: z.string().min(3).max(63),
  region: z.string().min(1).optional(),
  endpoint: z.string().min(1).optional(),
  forcePathStyle: z.boolean().optional(),
  prefix: z.string().optional(),
  keyPrefix: z.string().optional(),
});

interface S3Location {
  bucket: string;
  /** The inbound `prefix` or the outbound `keyPrefix`, normalised to end in `/` unless empty. */
  prefix: string;
  config: S3ClientConfig;
}

const baseName = (key: string): string => key.slice(key.lastIndexOf('/') + 1);

async function bytesOf(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

/**
 * The `s3` twin (WP-314c): the channel's bucket on the local S3 server. A drop puts
 * `<prefix><name>` (a put is atomic, so the poll never sees part of it); the outbound listing
 * reads the objects directly under the channel's key prefix, without the temporary keys of sends
 * in progress (REQ-ENG-006). Failures name the channel only; the target's guard words them.
 */
export function createS3Driver(options: S3TwinOptions): TwinDriver {
  const { remote } = options;
  const locationOf = (channel: TwinChannel): S3Location => {
    const s = twinSettings(channel, settingsSchema);
    const prefix = normalizePrefix((channel.direction === 'in' ? s.prefix : s.keyPrefix) ?? '');
    if (remote !== undefined) {
      // CR-065 section 3: the twin bucket only, and never a key another scenario could own.
      if (s.bucket !== remote.bucket) {
        throw twinError(channel, 'the bucket is not the twin bucket of the target config');
      }
      if (remote.scenario === '' || !prefix.includes(remote.scenario)) {
        throw twinError(channel, 'the s3 key prefix must contain the scenario token on target aws');
      }
      return {
        bucket: remote.bucket,
        prefix,
        config: { region: remote.region, forcePathStyle: false },
      };
    }
    // Without an endpoint the worker's channel goes to AWS itself; the twin never does.
    if (s.endpoint === undefined) {
      throw twinError(channel, 'the s3 twin needs the channel endpoint of the local S3 server');
    }
    if (options.stack === undefined) throw twinError(channel, 'the s3 twin has no stack keys');
    return {
      bucket: s.bucket,
      prefix,
      config: {
        region: s.region ?? 'us-east-1',
        endpoint: s.endpoint,
        forcePathStyle: s.forcePathStyle ?? true,
        credentials: options.stack.credentials,
      },
    };
  };
  /** On `aws`, a folder is a key prefix too: it must hold the scenario token (CR-065 section 3). */
  const guardFolder = (channel: TwinChannel, folder: string): void => {
    if (
      remote !== undefined &&
      (remote.scenario === '' || !normalizePrefix(folder).includes(remote.scenario))
    ) {
      throw twinError(channel, 'the s3 key prefix must contain the scenario token on target aws');
    }
  };
  const clientOf = (l: S3Location): S3ChannelClient => options.clientFactory(l.config);
  const visibleKeys = async (client: S3ChannelClient, l: S3Location): Promise<string[]> =>
    (await client.list(l.bucket, l.prefix))
      .map((o) => o.key)
      .filter((k) => !isTempName(baseName(k)));

  const driver: TwinDriver = {
    needsSecret: false,
    claimKey(channel) {
      const l = locationOf(channel);
      return `s3://${l.bucket}/${l.prefix}`;
    },
    async prepare(channel) {
      const l = locationOf(channel);
      // A missing bucket fails here: the twin uses the bucket the bundle names, never makes one.
      if ((await visibleKeys(clientOf(l), l)).length > 0) throw notEmpty(channel);
    },
    async drop(channel, _secrets, name, bytes) {
      const l = locationOf(channel);
      const body = Buffer.from(bytes);
      await clientOf(l).put(l.bucket, `${l.prefix}${name}`, Readable.from([body]), body.length);
    },
    async list(channel): Promise<OutboundFile[]> {
      const l = locationOf(channel);
      const client = clientOf(l);
      const files: OutboundFile[] = [];
      for (const key of (await visibleKeys(client, l)).sort()) {
        files.push({ name: baseName(key), bytes: await bytesOf(await client.get(l.bucket, key)) });
      }
      return files;
    },
    async clean(channel) {
      const l = locationOf(channel);
      const client = clientOf(l);
      // Temporary keys too: a send stopped with the worker may leave one.
      for (const object of await client.list(l.bucket, l.prefix).catch(() => [])) {
        await client.delete(l.bucket, object.key).catch(() => {});
      }
    },
    async listFolder(channel, _secrets, folder) {
      const l = locationOf(channel);
      if (folder !== undefined) guardFolder(channel, folder);
      const at = folder === undefined ? l : { ...l, prefix: normalizePrefix(folder) };
      return (await visibleKeys(clientOf(at), at)).map(baseName).sort();
    },
    // A folder is a key prefix: it exists once a key is under it, so nothing is created.
    // SPEC-Q-520 point 2: removing it deletes every object directly under the prefix (`list`
    // returns those only).
    folders: {
      at: (channel, folder) =>
        relocated(channel, channel.direction === 'in' ? 'prefix' : 'keyPrefix', folder),
      async exists(channel, _secrets, folder) {
        const l = locationOf(channel);
        guardFolder(channel, folder);
        return (await clientOf(l).list(l.bucket, normalizePrefix(folder), 1)).length > 0;
      },
      async remove(channel, _secrets, folder) {
        const l = locationOf(channel);
        guardFolder(channel, folder);
        const client = clientOf(l);
        const prefix = normalizePrefix(folder);
        if (prefix === '') return;
        for (const object of await client.list(l.bucket, prefix)) {
          await client.delete(l.bucket, object.key);
        }
      },
    },
    tokens(channel) {
      const { endpoint, bucket, region } = twinSettings(channel, settingsSchema);
      // WP-608g: `{twin.bucket}` and `{twin.region}` are the bundle's own unless the target
      // supplies them (Q-520, as host and port); on `aws` the config's (`twins.s3`).
      const own = {
        bucket: remote?.bucket ?? bucket,
        ...(remote !== undefined
          ? { region: remote.region }
          : region === undefined
            ? {}
            : { region }),
      };
      if (endpoint === undefined || !URL.canParse(endpoint)) return own;
      const url = new URL(endpoint);
      const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port);
      return { ...own, host: url.hostname, port };
    },
    async close() {},
  };
  return guardDriver(driver, options.bounds);
}
