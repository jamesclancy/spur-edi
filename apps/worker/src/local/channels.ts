import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { SystemClock } from '@spur/adapters-local';
import {
  type As2Transport,
  type ChannelLogger,
  type ChannelRegistry,
  createChannelRegistry,
  createImapInboundAdapter,
  createLocalAs2Inbox,
  createPop3InboundAdapter,
  createSmtpOutboundAdapter,
  destinationPolicyFor,
  LocalAs2Transport,
  type ReceiveSink,
  registerAs2Channel,
  registerDatabaseChannel,
  registerFtpChannels,
  registerHttpChannels,
  registerLocaldirChannel,
  registerS3Channel,
  registerSftpChannel,
  type S3ClientFactory,
  type StubMdnMode,
} from '@spur/channels';
import { createChannelSettingsRegistry, SpurError } from '@spur/domain';
import { withAs2ObjectNames } from '@spur/engine';
import type { AdapterSet } from '@spur/ports';

/** What the `as2` twin and `http-out` with `storeResponse` need from the worker (WP-310b). */
export interface LocalChannelOptions {
  /** The worker's own stores: the stub reads outbound objects and records MDNs with them. */
  adapters?: Pick<AdapterSet, 'blobs' | 'tracking' | 'clock' | 'configSnapshots'>;
  /** A writable AS2 stub root (`prepareAs2StubRoot`); absent, an `as2` send is CONFIG_INVALID. */
  as2StubRoot?: string | undefined;
  /** The receive sink of `http-out` with `storeResponse`. */
  sink?: ReceiveSink;
  logger?: ChannelLogger;
  /** The MDN the AS2 stub reports for a send by connector id; default positive (Q-590). */
  as2MdnMode?: (connectorId: string) => StubMdnMode;
}

const silent: ChannelLogger = { info() {}, warn() {}, error() {} };

/** The `as2` transport of a worker without a usable stub root. */
const as2Unavailable = (): never => {
  throw new SpurError(
    'CONFIG_INVALID',
    'The AS2 stub folder is not usable; set SPUR_AS2_STUB_DIR to a writable folder',
    { details: { variable: 'SPUR_AS2_STUB_DIR' } },
  );
};
const unavailableTransport: As2Transport = {
  startSend: as2Unavailable,
  describeConnector: as2Unavailable,
};

/**
 * The channel types a local worker registers (section 11 local twins): `localdir`, `sftp`, `ftp`,
 * `ftps`, `http-in` (settings only: the API serves it), `http-out`, `smtp`, `imap`, `pop3`,
 * `database` (WP-707) and `as2` on the folder stub in both runtimes, and `s3` under
 * `SPUR_RUNTIME=local`, where the bucket is the compose stack's and its endpoint may be overridden. `ses-in` has no twin (Q-339).
 * The worker's stage handlers and its run functions share one registry, and `spur run` builds the
 * same one, so `runRoute` refuses a route exactly when this worker could not poll it (Q-302 point 1).
 */
export function buildLocalChannelRegistry(
  runtime: 'local' | 'memory',
  s3: S3ClientFactory,
  options: LocalChannelOptions = {},
): ChannelRegistry {
  const { adapters, as2StubRoot } = options;
  const logger = options.logger ?? silent;
  const clock = adapters?.clock ?? new SystemClock();
  const registry = createChannelRegistry(createChannelSettingsRegistry());
  // REQ-SEC-012, CR-038 "Compatibility": this registry exists under `local` and `memory` only, so
  // the policy is off and the loopback twins work. The `aws` worker registry is
  // `buildAwsChannelRegistry` (src/aws.ts), with the API's policy (P6 note 6).
  const destinations = destinationPolicyFor(runtime, []);
  registerLocaldirChannel(registry);
  registerSftpChannel(registry, { destinations });
  registerFtpChannels(registry, { destinations });
  // WP-707: the `partnerdb` twin on loopback, without TLS; the policy is off here.
  registerDatabaseChannel(registry, { destinations });
  registerHttpChannels(registry, {
    clock,
    destinations,
    ...(options.sink === undefined ? {} : { sink: options.sink }),
    ...(adapters === undefined ? {} : { config: adapters.configSnapshots }),
  });
  // Not registerMailChannels: it would add `ses-in`, which has no local twin (Q-339).
  registry.registerOutbound(createSmtpOutboundAdapter({ destinations }));
  registry.registerInbound(createImapInboundAdapter({ destinations }));
  registry.registerInbound(createPop3InboundAdapter({ destinations }));
  if (adapters !== undefined && as2StubRoot !== undefined) {
    const stub = new LocalAs2Transport({
      stubRoot: as2StubRoot,
      blobs: adapters.blobs,
      clock,
      logger,
      // REQ-ACK-005: the stub's synthetic MDN is recorded on the outbound file artifact.
      mdnEvents: { tracking: adapters.tracking, clock, logger },
      ...(options.as2MdnMode === undefined ? {} : { mdn: options.as2MdnMode }),
    });
    registerAs2Channel(registry, {
      transport: withAs2ObjectNames(stub),
      tracking: adapters.tracking,
      inbox: createLocalAs2Inbox(as2StubRoot),
    });
  } else {
    registerAs2Channel(registry, {
      transport: unavailableTransport,
      resolveObjectKey: async () => as2Unavailable(),
    });
  }
  if (runtime === 'local') {
    registerS3Channel(registry, { clientFactory: s3, allowEndpointOverride: true });
  }
  return registry;
}

/**
 * The AS2 stub root when it is a writable folder, else undefined after one
 * `worker.as2_stub_unavailable` warning. The folder is not created: the default is the checkout's
 * `docker/as2-stub/`, which the partner simulator shares. The warning names the variable only,
 * never the path (AC6).
 */
export async function prepareAs2StubRoot(
  stubRoot: string,
  log: Pick<ChannelLogger, 'warn'>,
): Promise<string | undefined> {
  try {
    if (!(await stat(stubRoot)).isDirectory()) {
      throw Object.assign(new Error('Not a folder'), { code: 'ENOTDIR' });
    }
    await access(stubRoot, constants.R_OK | constants.W_OK);
    return stubRoot;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    log.warn('worker.as2_stub_unavailable', {
      variable: 'SPUR_AS2_STUB_DIR',
      code: typeof code === 'string' ? code : 'UNKNOWN',
    });
    return undefined;
  }
}
