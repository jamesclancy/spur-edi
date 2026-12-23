import type { Readable } from 'node:stream';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig as SdkS3ClientConfig,
} from '@aws-sdk/client-s3';
import type {
  S3ChannelClient,
  S3ClientConfig,
  S3ClientFactory,
  S3ObjectInfo,
} from '@spur/channels';
import { SpurError } from '@spur/domain';
import { classifyS3Error } from './s3-errors.ts';
import { withStopSignal } from './stop-signal.ts';

// WP-402, Q-050: the `s3` channel's bucket client on AWS SDK v3. The endpoint and path-style
// overrides point it at the local S3-compatible server (docker/compose.yaml, Q-012).

/** CopySource is `bucket/key` with each key segment URL-encoded. */
const copySource = (bucket: string, key: string): string =>
  `${bucket}/${key.split('/').map(encodeURIComponent).join('/')}`;

export interface S3ChannelClientOptions {
  /** SDK attempts per call, including the first. Default 3. */
  maxAttempts?: number;
  /** Socket connect timeout in milliseconds. Default 5,000. */
  connectionTimeoutMs?: number;
  /** Per-request inactivity timeout in milliseconds. Default 60,000. */
  requestTimeoutMs?: number;
}

/** The `S3ChannelClient` over one SDK client. */
export class AwsS3ChannelClient implements S3ChannelClient {
  readonly #s3: S3Client;

  constructor(config: S3ClientConfig, options: S3ChannelClientOptions = {}) {
    const sdk: SdkS3ClientConfig = {
      region: config.region,
      forcePathStyle: config.forcePathStyle,
      maxAttempts: options.maxAttempts ?? 3,
      requestHandler: {
        connectionTimeout: options.connectionTimeoutMs ?? 5_000,
        requestTimeout: options.requestTimeoutMs ?? 60_000,
      },
      ...(config.credentials === undefined ? {} : { credentials: config.credentials }),
    };
    if (config.endpoint !== undefined) {
      sdk.endpoint = config.endpoint;
      // S3-compatible servers do not all accept the trailing checksums of aws-chunked uploads.
      sdk.requestChecksumCalculation = 'WHEN_REQUIRED';
      sdk.responseChecksumValidation = 'WHEN_REQUIRED';
    }
    this.#s3 = new S3Client(sdk);
  }

  async #call<T>(op: 'bucket' | 'object', work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw classifyS3Error(error, op);
    }
  }

  list(bucket: string, prefix: string, limit?: number): Promise<S3ObjectInfo[]> {
    return this.#call('bucket', async () => {
      const found: S3ObjectInfo[] = [];
      let token: string | undefined;
      do {
        const page = await this.#s3.send(
          new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: prefix,
            Delimiter: '/',
            ...(limit === undefined ? {} : { MaxKeys: Math.min(1000, limit - found.length) }),
            ...(token === undefined ? {} : { ContinuationToken: token }),
          }),
        );
        for (const object of page.Contents ?? []) {
          if (object.Key === undefined || object.Key.endsWith('/')) continue;
          found.push({
            key: object.Key,
            size: object.Size ?? 0,
            lastModified: object.LastModified ?? new Date(0),
          });
        }
        token = page.IsTruncated === true ? page.NextContinuationToken : undefined;
      } while (token !== undefined && (limit === undefined || found.length < limit));
      found.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      return limit === undefined ? found : found.slice(0, limit);
    });
  }

  get(bucket: string, key: string): Promise<Readable> {
    return this.#call('object', async () => {
      const out = await this.#s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      if (out.Body === undefined) throw new SpurError('NOT_FOUND', 'The s3 object has no body');
      // In Node the SDK's body is an http.IncomingMessage, a Readable.
      return out.Body as Readable;
    });
  }

  put(
    bucket: string,
    key: string,
    body: Readable,
    size: number,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.#call('object', async () => {
      await withStopSignal(signal, (options) =>
        this.#s3.send(
          new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentLength: size }),
          options,
        ),
      );
    });
  }

  copy(bucket: string, fromKey: string, toKey: string): Promise<void> {
    return this.#call('object', async () => {
      await this.#s3.send(
        new CopyObjectCommand({
          Bucket: bucket,
          Key: toKey,
          CopySource: copySource(bucket, fromKey),
        }),
      );
    });
  }

  delete(bucket: string, key: string): Promise<void> {
    return this.#call('object', async () => {
      await this.#s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    });
  }

  async head(bucket: string, key: string): Promise<S3ObjectInfo | undefined> {
    try {
      return await this.#call('object', async () => {
        const out = await this.#s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return {
          key,
          size: out.ContentLength ?? 0,
          lastModified: out.LastModified ?? new Date(0),
        };
      });
    } catch (error) {
      if (error instanceof SpurError && error.code === 'NOT_FOUND') return undefined;
      throw error;
    }
  }

  headBucket(bucket: string): Promise<void> {
    return this.#call('bucket', async () => {
      await this.#s3.send(new HeadBucketCommand({ Bucket: bucket }));
    });
  }

  destroy(): void {
    this.#s3.destroy();
  }
}

/**
 * A client factory for `createS3InboundAdapter` and `createS3OutboundAdapter`. Clients are cached
 * per connection config, so polls and sends reuse sockets.
 */
export function createAwsS3ClientFactory(options: S3ChannelClientOptions = {}): S3ClientFactory & {
  destroy(): void;
} {
  const clients = new Map<string, AwsS3ChannelClient>();
  const factory = (config: S3ClientConfig): S3ChannelClient => {
    const key = JSON.stringify([
      config.region,
      config.endpoint ?? null,
      config.forcePathStyle,
      config.credentials?.accessKeyId ?? null,
      config.credentials?.secretAccessKey ?? null,
    ]);
    let client = clients.get(key);
    if (client === undefined) {
      client = new AwsS3ChannelClient(config, options);
      clients.set(key, client);
    }
    return client;
  };
  return Object.assign(factory, {
    destroy() {
      for (const client of clients.values()) client.destroy();
      clients.clear();
    },
  });
}
