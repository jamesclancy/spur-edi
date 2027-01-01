import {
  AwsAs2TransferTransport,
  createAwsS3ClientFactory,
  type TransferSender,
} from '@spur/adapters-aws';
import {
  AS2_WITHOUT_TRANSFER_MESSAGE,
  type As2InboundOptions,
  type As2OutboundOptions,
  type As2Unavailable,
  type ChannelLogger,
  type ChannelRegistry,
  createChannelRegistry,
  createLocalAs2Inbox,
  type DestinationPolicy,
  type DestinationResolver,
  LocalAs2Transport,
  registerAs2Channel,
  registerDatabaseChannel,
  registerFtpChannels,
  registerHttpChannels,
  registerLocaldirChannel,
  registerMailChannels,
  registerS3Channel,
  registerSftpChannel,
  type S3AdapterOptions,
  type S3ClientFactory,
} from '@spur/channels';
import { createChannelSettingsRegistry, SpurError } from '@spur/domain';
import { withAs2ObjectNames } from '@spur/engine';
import type { AdapterSet, Clock } from '@spur/ports';

/**
 * The clients behind `s3` and `as2`, which the registry requires so that no runtime can leave them
 * out (Q-666): the same ones the worker of the runtime uses, built by `apiChannelClients`.
 */
export interface ApiChannelClients {
  s3: S3AdapterOptions;
  /** WP-844: `{ unavailable }` under `aws` without a Transfer Family server. */
  as2: (As2OutboundOptions & As2InboundOptions) | As2Unavailable;
}

/**
 * Every channel type of section 11, for settings checks, secret fields and `testChannel`. `s3`
 * and `as2` take the clients of the runtime's worker (Q-666), so `testChannel` connects with what
 * the worker polls and sends with. `localdir` reads the server's own disk, so it exists in
 * development only.
 *
 * `destinations` is the policy of `destinationPolicyFor(SPUR_RUNTIME, SPUR_CHANNEL_ALLOWED_NETWORKS)`
 * (REQ-SEC-012, CR-038): it applies to every host-based type, at save and at connect, and so to
 * `testChannel`, which runs in this process. `resolve` replaces the system resolver in tests.
 */
export function apiChannelRegistry(
  options: ApiChannelClients & {
    clock: Clock;
    localdir: boolean;
    destinations: DestinationPolicy;
    resolve?: DestinationResolver;
  },
): ChannelRegistry {
  const registry = createChannelRegistry(createChannelSettingsRegistry());
  const destinations = {
    destinations: options.destinations,
    ...(options.resolve === undefined ? {} : { resolve: options.resolve }),
  };
  registerHttpChannels(registry, { clock: options.clock, ...destinations });
  registerSftpChannel(registry, destinations);
  registerFtpChannels(registry, destinations);
  registerMailChannels(registry, destinations);
  registerDatabaseChannel(registry, destinations);
  registerS3Channel(registry, options.s3);
  registerAs2Channel(registry, options.as2);
  if (options.localdir) registerLocaldirChannel(registry);
  return registry;
}

/** What `apiChannelClients` builds the `as2` folder stub and the clients from. */
export interface ApiChannelClientDeps {
  /** `SPUR_AS2_STUB_DIR`, resolved. An unusable folder fails the `as2` test, not the API. */
  as2StubRoot: string;
  adapters: Pick<AdapterSet, 'blobs' | 'tracking' | 'clock'>;
  logger: ChannelLogger;
  /** The `s3` client factory under `local` and `aws`; default the AWS SDK one. Tests replace it. */
  s3ClientFactory?: S3ClientFactory;
  /**
   * Under `aws`, required: the region, the payload bucket `as2` sends from, the buckets `s3`
   * channels may not name (Q-704), and whether Transfer Family exists (`SPUR_TRANSFER_ENABLED`,
   * WP-844). From `parseAwsChannelEnv`.
   */
  aws?: {
    region: string;
    payloadBucket: string;
    deploymentBuckets: readonly string[];
    transferEnabled: boolean;
  };
  /** The Transfer Family client under `aws`; default a new one. Tests replace it. */
  as2Client?: TransferSender;
}

/** The `s3` client of a runtime whose worker has no `s3` (Q-666, AC4). */
const s3NeedsLocal: S3ClientFactory = () => {
  throw new SpurError('CONFIG_INVALID', 's3 channels need SPUR_RUNTIME=local', {
    details: { variable: 'SPUR_RUNTIME' },
  });
};

/**
 * Q-666: the `s3` and `as2` clients of the worker of the same runtime (`buildLocalChannelRegistry`
 * in apps/worker), so that `testChannel` and the API's run functions agree with what it can poll.
 * - `local`: `s3` on the AWS SDK client with the endpoint override for the local S3 server, `as2`
 *   on the folder stub.
 * - `memory`: `as2` on the folder stub; `s3` saves, but its client answers CONFIG_INVALID, as the
 *   `memory` worker has no `s3` and nothing could poll the channel.
 * - `aws` (WP-604b, as `buildAwsChannelRegistry` in apps/worker): `s3` on
 *   `createAwsS3ClientFactory()` without the endpoint override (REQ-SEC-012), with the channel's
 *   own credentials required and the deployment's buckets refused (Q-704); `as2` on
 *   `AwsAs2TransferTransport` over the payload bucket, with no stub inbox. WP-844: without a
 *   Transfer Family server, `as2` is registered unavailable and no Transfer client is built.
 */
export function apiChannelClients(
  runtime: 'aws' | 'local' | 'memory',
  deps: ApiChannelClientDeps,
): ApiChannelClients {
  if (runtime === 'aws') {
    if (deps.aws === undefined) {
      throw new SpurError('CONFIG_INVALID', 'The aws channel clients need the aws environment', {
        details: { variable: 'SPUR_S3_BUCKET' },
      });
    }
    const { region, payloadBucket, deploymentBuckets, transferEnabled } = deps.aws;
    const as2: ApiChannelClients['as2'] = transferEnabled
      ? {
          transport: withAs2ObjectNames(
            new AwsAs2TransferTransport({
              bucket: payloadBucket,
              region,
              ...(deps.as2Client === undefined ? {} : { client: deps.as2Client }),
            }),
          ),
          tracking: deps.adapters.tracking,
        }
      : { unavailable: AS2_WITHOUT_TRANSFER_MESSAGE };
    return {
      // Q-704: no endpoint override, the channel's own credentials, no deployment bucket.
      s3: {
        clientFactory: deps.s3ClientFactory ?? createAwsS3ClientFactory(),
        requireCredentials: true,
        deploymentBuckets,
      },
      as2,
    };
  }
  const { adapters, as2StubRoot, logger } = deps;
  const { blobs, clock, tracking } = adapters;
  const stub = new LocalAs2Transport({
    stubRoot: as2StubRoot,
    blobs,
    clock,
    logger,
    // REQ-ACK-005: the stub's synthetic MDN is recorded on the outbound file artifact.
    mdnEvents: { tracking, clock, logger },
  });
  const as2 = {
    transport: withAs2ObjectNames(stub),
    tracking,
    inbox: createLocalAs2Inbox(as2StubRoot),
  };
  if (runtime === 'memory') return { s3: { clientFactory: s3NeedsLocal }, as2 };
  return {
    s3: {
      clientFactory: deps.s3ClientFactory ?? createAwsS3ClientFactory(),
      allowEndpointOverride: true,
    },
    as2,
  };
}
