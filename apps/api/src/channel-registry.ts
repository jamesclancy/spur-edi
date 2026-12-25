import { createAwsS3ClientFactory } from '@spur/adapters-aws';
import {
  type As2InboundOptions,
  type As2OutboundOptions,
  type As2Transport,
  type ChannelLogger,
  type ChannelRegistry,
  createChannelRegistry,
  createLocalAs2Inbox,
  type DestinationPolicy,
  type DestinationResolver,
  LocalAs2Transport,
  registerAs2Channel,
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
  as2: As2OutboundOptions & As2InboundOptions;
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
  /** The `s3` client factory under `local`; default the AWS SDK one. Tests replace it. */
  s3ClientFactory?: S3ClientFactory;
}

/** The `s3` client of a runtime whose worker has no `s3` (Q-666, AC4). */
const s3NeedsLocal: S3ClientFactory = () => {
  throw new SpurError('CONFIG_INVALID', 's3 channels need SPUR_RUNTIME=local', {
    details: { variable: 'SPUR_RUNTIME' },
  });
};

/** The `s3` and `as2` clients of the `aws` runtime until the AWS adapter set exists (WP-604). */
const awsPending = (type: string) => (): never => {
  throw new SpurError('CONFIG_INVALID', `The AWS ${type} client is not configured on this server`);
};
const awsAs2Pending: As2Transport = {
  startSend: awsPending('as2'),
  describeConnector: awsPending('as2'),
};

/**
 * Q-666: the `s3` and `as2` clients of the worker of the same runtime (`buildLocalChannelRegistry`
 * in apps/worker), so that `testChannel` and the API's run functions agree with what it can poll.
 * - `local`: `s3` on the AWS SDK client with the endpoint override for the local S3 server, `as2`
 *   on the folder stub.
 * - `memory`: `as2` on the folder stub; `s3` saves, but its client answers CONFIG_INVALID, as the
 *   `memory` worker has no `s3` and nothing could poll the channel.
 * - `aws`: `createAdapters('aws')` throws until the AWS adapter set (WP-604), so both clients
 *   answer CONFIG_INVALID. WP-604 passes `createAwsS3ClientFactory()` without the endpoint
 *   override (REQ-SEC-012) and `AwsAs2TransferTransport` on the AS2 bucket, with no stub inbox.
 */
export function apiChannelClients(
  runtime: 'aws' | 'local' | 'memory',
  deps: ApiChannelClientDeps,
): ApiChannelClients {
  if (runtime === 'aws') {
    return {
      s3: { clientFactory: awsPending('s3') },
      as2: { transport: awsAs2Pending, resolveObjectKey: awsPending('as2') },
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
