import type { Readable } from 'node:stream';

// Q-050 (answered): the AWS SDK lives only in packages/adapters-aws. The `s3` channel depends
// on this interface; adapters-aws implements it with @aws-sdk/client-s3, and tests use the
// memory client in @spur/channels/testing.

/** One object of a listing or a head request. */
export interface S3ObjectInfo {
  key: string;
  size: number;
  lastModified: Date;
}

/** Where and how the client connects; built by the adapter from the channel's settings. */
export interface S3ClientConfig {
  region: string;
  /** Endpoint override, for the local S3-compatible server only. */
  endpoint?: string;
  forcePathStyle: boolean;
  /** Static credentials from the SecretStore; absent means the runtime's own role. */
  credentials?: { accessKeyId: string; secretAccessKey: string };
}

/**
 * The bucket operations the `s3` channel uses. Implementations throw a `ChannelFailure` (or a
 * Node error with an errno code) for refused credentials and network failures, so that
 * `toChannelError` classifies them, and a `SpurError` CONFIG_INVALID for a missing bucket.
 */
export interface S3ChannelClient {
  /**
   * Objects directly under `prefix` (not under a deeper `/`), in key order, at most `limit`
   * when given. Keys ending in `/` (folder markers) are left out.
   */
  list(bucket: string, prefix: string, limit?: number): Promise<S3ObjectInfo[]>;
  /** The object's bytes. NOT_FOUND when the key does not exist. */
  get(bucket: string, key: string): Promise<Readable>;
  /**
   * Writes an object of `size` bytes. An abort should cancel the request. The adapter also destroys
   * `body` then, so a client that ignores the signal cannot complete the object.
   */
  put(
    bucket: string,
    key: string,
    body: Readable,
    size: number,
    signal?: AbortSignal,
  ): Promise<void>;
  /** Server-side copy within one bucket. */
  copy(bucket: string, fromKey: string, toKey: string): Promise<void>;
  /** Deletes an object; a missing key is not an error. */
  delete(bucket: string, key: string): Promise<void>;
  /** The object's size and modified time, or undefined when the key does not exist. */
  head(bucket: string, key: string): Promise<S3ObjectInfo | undefined>;
  /** Checks that the bucket exists and the credentials may use it. */
  headBucket(bucket: string): Promise<void>;
}

/** Builds a client for one channel's connection settings. */
export type S3ClientFactory = (config: S3ClientConfig) => S3ChannelClient;
