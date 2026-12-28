import { Readable } from 'node:stream';
import type { As2TwinTransfer } from '@spur/adapters-aws';
import {
  AS2_STUB_MANIFEST,
  isTempName,
  type S3ChannelClient,
  type S3ClientFactory,
} from '@spur/channels';
import {
  guardDriver,
  type TwinCallBounds,
  type TwinDriver,
  type TwinDriverContext,
  twinError,
} from '../local/twins/driver.ts';
import { type OutboundFile, SetupError } from '../target.ts';
import type { AwsTargetConfig } from './config.ts';

// The `as2` twin on `--target aws` (WP-608h, CR-065 section 3, Q-884): an AS2 partner twin in
// Transfer Family that a human provisions once per staging environment. Before the bindings, the
// runner makes the agreement `{twin.agreementId}` on Spur's server that writes the scenario's
// inbound channel's files into that channel's inbox (REQ-CH-010); a drop is put under the
// scenario's drop prefix and sent by the partner connector; an outbound read lists what the
// partner twin's AS2 server stored under its received prefix during the scenario. The agreement
// and the scenario's keys go when the scenario ends. Every Transfer Family call goes through
// `@spur/adapters-aws`; failures name the channel only, never an id, a bucket or a key.

export type As2TwinConfig = NonNullable<AwsTargetConfig['twins']['as2']>;

/**
 * Waits for the agreement slot of one target; returns its release. A wait given a `signal`
 * fails with a `SetupError` when it is aborted (Ctrl-C), and never takes the slot after that.
 */
export type AgreementLock = (signal?: AbortSignal) => Promise<() => void>;

const interrupted = (): SetupError =>
  new SetupError('the run was interrupted before the scenario started');

/**
 * Q-907 point 2: Spur's server routes an inbound AS2 message by its profile pair, so the
 * twin's scenarios hold one agreement at a time: a scenario with an inbound `as2` channel waits
 * for the one before it to end. Shared by the drivers of one target.
 */
export function agreementLock(): AgreementLock {
  let tail: Promise<void> = Promise.resolve();
  return (signal) => {
    if (signal?.aborted === true) return Promise.reject(interrupted());
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const before = tail;
    tail = before.then(() => held);
    let done = false;
    const unlock = (): void => {
      if (done) return;
      done = true;
      release();
    };
    return new Promise((resolve, reject) => {
      // Given up: the slot passes on as soon as the one before is released.
      const onAbort = (): void => {
        unlock();
        reject(interrupted());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      void before.then(() => {
        signal?.removeEventListener('abort', onAbort);
        if (!done) resolve(unlock);
      });
    });
  };
}

export interface AwsAs2TwinOptions {
  config: As2TwinConfig;
  /** `createAs2TwinTransfer` of `@spur/adapters-aws`; tests pass a fake. */
  transfer: As2TwinTransfer;
  /** The operator's S3 client (WP-608g); the drop and received buckets. */
  clientFactory: S3ClientFactory;
  lock: AgreementLock;
  /** WP-608j: the operation and close bounds of the driver's calls. */
  bounds?: TwinCallBounds;
}

/** Ids that go into the agreement's base directory: one path segment, never `/` or `..`. */
const PATH_SAFE_ID = /^[A-Za-z0-9-]{1,64}$/;

const baseName = (key: string): string => key.slice(key.lastIndexOf('/') + 1);

/**
 * Q-907 point 3: a file the partner twin received, not its record of the exchange: never a
 * temporary name, an MDN (`.mdn`) or the stand-in stub's manifest. Transfer Family keeps its
 * status files under `processed/` and `failed/`, below the received prefix, which is listed top
 * level only.
 */
const isReceivedFile = (name: string): boolean =>
  !isTempName(name) && !/\.mdn$/i.test(name) && name !== AS2_STUB_MANIFEST;

async function bytesOf(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

/** Runs `work`, and once more when it fails; false when both attempts fail (Q-883). */
async function twice(work: () => Promise<unknown>): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await work();
      return true;
    } catch {
      // Tried again once.
    }
  }
  return false;
}

/** The `as2` twin of one scenario on `--target aws`. */
export function createAwsAs2Driver(
  options: AwsAs2TwinOptions,
  context?: TwinDriverContext,
): TwinDriver {
  const { config, transfer } = options;
  const scenario = context?.scenario ?? '';
  const tenantId = context?.tenantId ?? '';
  let client: S3ChannelClient | undefined;
  /** Made on first use: `check` builds the driver for its tokens only, without a client. */
  const s3 = (): S3ChannelClient =>
    (client ??= options.clientFactory({ region: config.region, forcePathStyle: false }));
  /** CR-065 section 3: the scenario's drops, under a prefix that holds its token. */
  const dropFolder = `${config.dropPrefix}${scenario}/`;
  /** The scenario's agreement by inbound channel code. Never printed. */
  const agreements = new Map<string, string>();
  let unlock: (() => void) | undefined;
  /** Received keys there at `prepare`: another scenario's or older (Q-907 point 1). */
  let before: ReadonlySet<string> | undefined;
  let released: Promise<string[]> | undefined;

  const receivedNow = async (): Promise<string[]> =>
    (await s3().list(config.receivedBucket, config.receivedPrefix))
      .map((o) => o.key)
      .filter((key) => isReceivedFile(baseName(key)));
  const scenarioReceived = async (): Promise<string[]> => {
    const old = before;
    if (old === undefined) return [];
    return (await receivedNow()).filter((key) => !old.has(key)).sort();
  };

  const release = (): Promise<string[]> => {
    released ??= (async () => {
      let left = 0;
      for (const id of agreements.values()) {
        if (!(await twice(() => transfer.deleteAgreement(config.serverId, id)))) left++;
      }
      agreements.clear();
      unlock?.();
      unlock = undefined;
      if (left === 0) return [];
      return [`${left} as2 ${left === 1 ? 'agreement' : 'agreements'} not deleted`];
    })();
    return released;
  };

  const driver: TwinDriver = {
    needsSecret: false,
    claimKey(channel) {
      // Inbound: the tenant's own inbox. Outbound: the partner twin's received prefix is shared
      // by every scenario, so they take turns on it (Q-907 point 1).
      if (channel.direction === 'in') return `as2-agreement://${tenantId}/${channel.id}`;
      return `as2-received://${config.receivedBucket}/${config.receivedPrefix}`;
    },
    async setup(channels) {
      const inbound = channels.filter((c) => c.direction === 'in');
      const [channel, second] = inbound;
      if (channel === undefined) return;
      // Q-907 point 2: one agreement per scenario, so one inbound as2 channel.
      if (second !== undefined) {
        throw twinError(second, 'one inbound as2 channel per scenario on target aws');
      }
      if (scenario === '' || !PATH_SAFE_ID.test(tenantId) || !PATH_SAFE_ID.test(channel.id)) {
        throw twinError(channel, 'the as2 twin has no scenario tenant');
      }
      // Review of #383: on Ctrl-C a wait here fails, so the target's close never waits on it.
      unlock = await options.lock(context?.signal);
      try {
        const id = await transfer.createAgreement({
          serverId: config.serverId,
          localProfileId: config.localProfileId,
          partnerProfileId: config.partnerProfileId,
          // REQ-CH-010, P7 #334: the channel's own inbox of the scenario's tenant, nothing wider.
          baseDirectory: `/${config.inboxBucket}/t/${tenantId}/inbox/${channel.id}`,
          accessRole: config.accessRoleArn,
          // Q-884: named after the scenario token, so a left-over one is recognisable.
          description: `spur-holdout ${scenario}`,
        });
        agreements.set(channel.code, id);
      } catch {
        unlock();
        unlock = undefined;
        throw twinError(channel, 'making the as2 agreement failed');
      }
    },
    tokens(channel) {
      if (channel.direction === 'out') return { connectorId: config.spurConnectorId };
      const agreementId = agreements.get(channel.code);
      return { serverId: config.serverId, ...(agreementId === undefined ? {} : { agreementId }) };
    },
    async prepare(channel) {
      if (channel.direction === 'in') return;
      before ??= new Set(await receivedNow());
    },
    async drop(channel, _secrets, name, bytes) {
      if (channel.direction !== 'in') {
        throw twinError(channel, 'drops go to inbound as2 channels only');
      }
      if (!agreements.has(channel.code)) {
        throw twinError(channel, 'the channel has no as2 agreement on target aws');
      }
      const key = `${dropFolder}${name}`;
      const body = Buffer.from(bytes);
      await s3().put(config.dropBucket, key, Readable.from([body]), body.length);
      // CR-065 section 3: the partner connector sends it to Spur's server.
      await transfer.startTransfer(config.partnerConnectorId, [`/${config.dropBucket}/${key}`]);
    },
    async list(channel): Promise<OutboundFile[]> {
      if (channel.direction === 'in') {
        throw twinError(channel, 'the as2 inbox cannot be read on target aws');
      }
      const files: OutboundFile[] = [];
      for (const key of await scenarioReceived()) {
        files.push({
          name: baseName(key),
          bytes: await bytesOf(await s3().get(config.receivedBucket, key)),
        });
      }
      return files;
    },
    async clean(channel) {
      if (channel.direction === 'in') {
        for (const object of await s3()
          .list(config.dropBucket, dropFolder)
          .catch(() => [])) {
          await s3()
            .delete(config.dropBucket, object.key)
            .catch(() => {});
        }
        return;
      }
      for (const key of await scenarioReceived().catch(() => [])) {
        await s3()
          .delete(config.receivedBucket, key)
          .catch(() => {});
      }
    },
    release,
    async close() {
      await release();
    },
  };
  return guardDriver(driver, options.bounds);
}
