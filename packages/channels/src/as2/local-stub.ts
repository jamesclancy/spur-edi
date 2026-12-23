import { createHash } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { access, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { newId, SpurError } from '@spur/domain';
import type { BlobStore, Clock, CompiledChannel } from '@spur/ports';
import {
  listCandidates,
  localFile,
  localPostAction,
  toLocaldirFailure,
} from '../localdir/adapter.ts';
import type { LocaldirInboundSettings } from '../localdir/settings.ts';
import { type LocaldirWatchDeps, type LocaldirWatcher, watchLocaldir } from '../localdir/watch.ts';
import type { ReceiveSink } from '../sink.ts';
import type { ChannelLogger, IncomingFile } from '../types.ts';
import { type As2InboxSource, type As2Metadata, withAs2Metadata } from './inbound.ts';
import {
  AS2_MDN_RECEIVE_COMPLETED,
  AS2_MDN_RECEIVE_FAILED,
  type HandleAs2EventDeps,
  handleAs2Event,
} from './mdn.ts';
import {
  AS2_CHANNEL_TYPE,
  type As2InboundSettings,
  as2ConnectorIdSchema,
  as2InboundSettingsSchema,
} from './settings.ts';
import type { As2ConnectorInfo, As2SendHints, As2Transport } from './transport.ts';

// Section 11 `as2` local twin: a folder stub stands in for Transfer Family, so the BigBox persona
// (WP-408) runs offline through the same code paths.
//   <stubRoot>/outbox/<connectorId>/<transferId>/<filename>      the bytes sent
//   <stubRoot>/outbox/<connectorId>/<transferId>/manifest.json   what was sent, and the MDN
//   <stubRoot>/inbox/<channelId>/                                files "received" from partners

/** The MDN the stub reports for a send. `failed` reports a failed MDN receipt. */
export type StubMdnMode = 'positive' | 'negative' | 'failed' | 'none';

/** One sent file, as `manifest.json` records it. */
export interface As2StubManifest {
  transferId: string;
  connectorId: string;
  objectKey: string;
  tenantId: string;
  artifactId: string;
  filename: string;
  size: number;
  sha256: string;
  sentAt: string;
  mdn: StubMdnMode;
}

export const AS2_STUB_MANIFEST = 'manifest.json';

export interface LocalAs2TransportOptions {
  stubRoot: string;
  /** The local payload store the outbound object is read from. */
  blobs: Pick<BlobStore, 'get'>;
  clock: Clock;
  logger: ChannelLogger;
  /** Where synthetic MDN events go; without it no MDN is reported. */
  mdnEvents?: HandleAs2EventDeps;
  /** MDN per send: a mode, or a function of the connector (the Chaos Partner). Default positive. */
  mdn?: StubMdnMode | ((connectorId: string) => StubMdnMode);
  /** Connectors `describeConnector` knows; absent means every well-formed id. */
  connectors?: readonly string[];
  /** Bucket name put in synthetic events. Default `local`. */
  bucket?: string;
}

const DISPOSITION = {
  positive: 'automatic-action/MDN-sent-automatically; processed',
  negative: 'automatic-action/MDN-sent-automatically; processed/error: decryption-failed',
} as const;

/** A Transfer Family style MDN event for one stub send, written for this repo (Q-053). */
export function syntheticMdnEvent(input: {
  mode: Exclude<StubMdnMode, 'none'>;
  connectorId: string;
  transferId: string;
  objectKey: string;
  bucket: string;
  at: Date;
}): Record<string, unknown> {
  const failed = input.mode === 'failed';
  return {
    version: '0',
    id: input.transferId,
    'detail-type': failed ? AS2_MDN_RECEIVE_FAILED : AS2_MDN_RECEIVE_COMPLETED,
    source: 'aws.transfer',
    account: '000000000000',
    time: input.at.toISOString(),
    region: 'local',
    resources: [],
    detail: {
      's3-attributes': { 'file-bucket': input.bucket, 'file-key': `/${input.objectKey}` },
      'connector-id': input.connectorId,
      'transfer-id': input.transferId,
      'as2-message-id': `${input.transferId}@spur-as2-stub`,
      'status-code': failed ? 'FAILED' : 'COMPLETED',
      ...(failed
        ? { 'failure-code': 'STUB_FAILURE' }
        : {
            'mdn-message-id': `mdn-${input.transferId}@spur-as2-stub`,
            disposition: DISPOSITION[input.mode === 'positive' ? 'positive' : 'negative'],
          }),
    },
  };
}

/** A plain file name: no folder part, not hidden, not `.` or `..`. */
function checkFilename(name: string): void {
  if (name === '' || basename(name) !== name || name.startsWith('.') || name.includes('\0')) {
    throw new SpurError('CONFIG_INVALID', 'Outbound filename must be a plain file name');
  }
}

/** The folder stub for Transfer Family's AS2 connectors. */
export class LocalAs2Transport implements As2Transport {
  readonly #o: LocalAs2TransportOptions;

  constructor(options: LocalAs2TransportOptions) {
    this.#o = options;
  }

  /** `<stubRoot>/outbox/<connectorId>`. */
  outboxOf(connectorId: string): string {
    return join(this.#o.stubRoot, 'outbox', as2ConnectorIdSchema.parse(connectorId));
  }

  async startSend(
    connectorId: string,
    objectKey: string,
    hints: As2SendHints,
    signal?: AbortSignal,
  ): Promise<string> {
    if (!as2ConnectorIdSchema.safeParse(connectorId).success) {
      throw new SpurError('CONFIG_INVALID', 'Not a Transfer Family connector id');
    }
    checkFilename(hints.filename);
    const transferId = newId(this.#o.clock);
    const folder = join(this.outboxOf(connectorId), transferId);
    const hash = createHash('sha256');
    let size = 0;
    const tap = new Transform({
      transform(chunk: Buffer, _enc, done) {
        hash.update(chunk);
        size += chunk.length;
        done(null, chunk);
      },
    });
    try {
      await mkdir(folder, { recursive: true });
      await pipeline(
        await this.#o.blobs.get(objectKey),
        tap,
        createWriteStream(join(folder, hints.filename)),
        { signal },
      );
    } catch (error) {
      await rm(folder, { recursive: true, force: true }).catch(() => undefined);
      throw toLocaldirFailure(error);
    }
    const mode = !hints.mdnExpected
      ? 'none'
      : typeof this.#o.mdn === 'function'
        ? this.#o.mdn(connectorId)
        : (this.#o.mdn ?? 'positive');
    const manifest: As2StubManifest = {
      transferId,
      connectorId,
      objectKey,
      tenantId: hints.tenantId,
      artifactId: hints.artifactId,
      filename: hints.filename,
      size,
      sha256: hash.digest('hex'),
      sentAt: this.#o.clock.now().toISOString(),
      mdn: mode,
    };
    await writeFile(join(folder, AS2_STUB_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
    if (mode !== 'none' && this.#o.mdnEvents !== undefined) {
      const event = syntheticMdnEvent({
        mode,
        connectorId,
        transferId,
        objectKey,
        bucket: this.#o.bucket ?? 'local',
        at: this.#o.clock.now(),
      });
      // The send already succeeded; an MDN that cannot be recorded is logged, as in AWS.
      await handleAs2Event(event, this.#o.mdnEvents).catch((error: unknown) => {
        this.#o.logger.warn('channel.as2.stub_mdn_failed', {
          transferId,
          errorName: error instanceof Error ? error.name : typeof error,
        });
      });
    }
    return transferId;
  }

  async describeConnector(connectorId: string): Promise<As2ConnectorInfo> {
    const known = this.#o.connectors;
    if (known !== undefined && !known.includes(connectorId)) {
      throw new SpurError('CONFIG_INVALID', 'The AS2 connector does not exist', {
        details: { connectorId },
      });
    }
    try {
      await mkdir(join(this.#o.stubRoot, 'outbox'), { recursive: true });
      await access(join(this.#o.stubRoot, 'outbox'), constants.W_OK);
    } catch (error) {
      throw toLocaldirFailure(error);
    }
    return { connectorId, isAs2: true, url: 'file://as2-stub' };
  }
}

/** The stub has no AS2 ids, so the profile ids stand in for them in `meta`. */
export const stubAs2Metadata = (s: As2InboundSettings): As2Metadata => ({
  as2From: s.partnerProfileId,
  as2To: s.localProfileId,
});

const localdirSettings = (folder: string, s: As2InboundSettings): LocaldirInboundSettings => ({
  folder,
  include: s.include,
  minAgeSeconds: s.minAgeSeconds,
  postAction: s.postAction,
  moveTo: s.moveTo,
  maxFilesPerPoll: s.maxFilesPerPoll,
  maxConcurrency: s.maxConcurrency,
  duplicatePolicy: s.duplicatePolicy,
  duplicateWindowDays: s.duplicateWindowDays,
});

/** `<stubRoot>/inbox/<channelId>`, the stub's stand-in for the channel's inbox prefix. */
export const stubInboxFolder = (stubRoot: string, channelId: string): string =>
  join(stubRoot, 'inbox', channelId);

/** The stub inbox as the inbound adapter's poll source. */
export function createLocalAs2Inbox(stubRoot: string): As2InboxSource {
  return {
    async list(_tenantId, channelId, s) {
      const folder = stubInboxFolder(stubRoot, channelId);
      await mkdir(folder, { recursive: true }).catch((error: unknown) => {
        throw toLocaldirFailure(error);
      });
      const files: IncomingFile[] = [];
      const meta = stubAs2Metadata(s) as Record<string, string>;
      for (const name of await listCandidates(folder)) {
        const file = await localFile(folder, name);
        if (file !== undefined) files.push({ ...file, meta });
      }
      return files;
    },
    afterStore(file, s) {
      return localPostAction(file, localdirSettings(dirname(file.remoteId), s), { rename });
    },
    async check() {
      try {
        await mkdir(join(stubRoot, 'inbox'), { recursive: true });
        await access(join(stubRoot, 'inbox'), constants.R_OK | constants.W_OK);
      } catch (error) {
        throw toLocaldirFailure(error);
      }
    },
  };
}

export interface As2StubInboxWatchDeps extends Omit<LocaldirWatchDeps, 'channel' | 'sink' | 'fs'> {
  stubRoot: string;
  /** An inbound `as2` channel. */
  channel: CompiledChannel;
  sink: ReceiveSink;
}

/**
 * Watches `<stubRoot>/inbox/<channelId>/` with the WP-402 folder watcher; each settled file is
 * received once on the `as2` channel with the stub's AS2 metadata.
 */
export async function watchAs2StubInbox(deps: As2StubInboxWatchDeps): Promise<LocaldirWatcher> {
  const parsed = as2InboundSettingsSchema.safeParse(deps.channel.settings);
  if (
    deps.channel.type !== AS2_CHANNEL_TYPE ||
    deps.channel.direction !== 'in' ||
    !parsed.success
  ) {
    throw new SpurError('CONFIG_INVALID', 'Not a valid inbound as2 channel', {
      details: { channelId: deps.channel.id },
    });
  }
  const folder = stubInboxFolder(deps.stubRoot, deps.channel.id);
  await mkdir(folder, { recursive: true });
  const { stubRoot: _root, channel, sink, ...rest } = deps;
  return watchLocaldir({
    ...rest,
    channel: {
      ...channel,
      type: 'localdir',
      settings: localdirSettings(folder, parsed.data) as unknown as CompiledChannel['settings'],
    },
    sink: withAs2Metadata(sink, stubAs2Metadata(parsed.data), channel),
  });
}
