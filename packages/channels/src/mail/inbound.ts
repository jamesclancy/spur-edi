import { Readable } from 'node:stream';
import { isSpurError } from '@spur/domain';
import { type CommonInboundSettings, createNameFilter } from '../common-settings.ts';
import type { ChannelCtx, IncomingFile } from '../types.ts';
import { mailMessageRejected, parseMailMessage } from './mime.ts';
import { senderAllowed } from './settings.ts';

// Shared inbound flow of `imap`, `pop3` and `ses-in` (WP-406): each message is downloaded and
// decoded once per poll, and each attachment becomes one IncomingFile. The message's
// post-action runs only after every attachment yielded for it is stored (REQ-CH-002).

/** Most raw bytes held by one poll; later messages wait for the next poll. */
export const MAX_POLL_MESSAGE_BYTES = 200 * 1024 * 1024;

/** One listed message, before download. */
export interface ListedMessage {
  /** Unique per channel and stable across polls: the poll memory key (Q-049). */
  key: string;
  /** Raw size when the listing gives it; checked against the cap before download. */
  size?: number | undefined;
  /** Arrival time when the listing gives it; else the `Date` header is used. */
  receivedAt?: Date | undefined;
}

export interface MailInboundSettings
  extends Pick<CommonInboundSettings, 'include' | 'postAction' | 'maxFilesPerPoll'> {
  maxMessageBytes: number;
  allowedSenders?: string[] | undefined;
}

export interface MailInboundSource<M extends ListedMessage> {
  download(message: M): Promise<Buffer>;
  /** The remote id of one attachment of a message. */
  remoteId(message: M, index: number): string;
  /** Runs the post-action on a message once all its yielded attachments are stored. */
  complete(message: M): Promise<void>;
}

const pending = new WeakMap<IncomingFile, { remaining: number; complete(): Promise<void> }>();

const EPOCH = new Date(0);

/**
 * Downloads, decodes and yields the attachments of `messages`. Messages remembered by an
 * earlier poll are not downloaded. A message without attachments, or from a sender outside
 * `allowedSenders`, is remembered and counted, never received. A message too large or not
 * readable yields one file whose `open` fails with CHANNEL_REJECTED, so the poll records the
 * failure and the message stays where it is. Content is never logged.
 */
export async function* mailFiles<M extends ListedMessage>(
  ctx: ChannelCtx,
  s: MailInboundSettings,
  messages: AsyncIterable<M> | Iterable<M>,
  source: MailInboundSource<M>,
): AsyncGenerator<IncomingFile> {
  const accept = createNameFilter(s.include);
  const memory = ctx.poll;
  let files = 0;
  let bytes = 0;
  for await (const message of messages) {
    if (files >= s.maxFilesPerPoll || bytes >= MAX_POLL_MESSAGE_BYTES) break;
    const { key, size, receivedAt } = message;
    if (await memory?.isRemembered(key, size, receivedAt)) {
      memory?.skipped('remembered');
      continue;
    }
    const forget = async (reason: 'empty' | 'sender' | 'filtered' | 'remembered') => {
      await memory?.remember(key, size, receivedAt);
      memory?.skipped(reason);
    };
    let parsed: Awaited<ReturnType<typeof parseMailMessage>>;
    try {
      if (size !== undefined && size > s.maxMessageBytes) throw mailMessageRejected('too-large');
      const raw = await source.download(message);
      bytes += raw.length;
      parsed = await parseMailMessage(raw, s.maxMessageBytes);
    } catch (error) {
      if (!isSpurError(error) || error.code !== 'CHANNEL_REJECTED') throw error;
      files++;
      yield {
        remoteId: source.remoteId(message, -1),
        name: 'message.eml',
        modifiedAt: receivedAt ?? EPOCH,
        open: () => Promise.reject(error),
      };
      continue;
    }
    if (!senderAllowed(s.allowedSenders, parsed.from)) {
      await forget('sender');
      continue;
    }
    if (parsed.attachments.length === 0) {
      await forget('empty');
      continue;
    }
    const modifiedAt = receivedAt ?? parsed.date ?? EPOCH;
    const parts: IncomingFile[] = [];
    let filtered = 0;
    for (const attachment of parsed.attachments) {
      const remoteId = source.remoteId(message, attachment.index);
      const length = attachment.content.length;
      if (!accept(attachment.filename)) {
        filtered++;
        continue;
      }
      if (s.postAction === 'leave' && (await memory?.isRemembered(remoteId, length, modifiedAt))) {
        continue;
      }
      const content = attachment.content;
      parts.push({
        remoteId,
        name: attachment.filename,
        size: length,
        modifiedAt,
        open: async () => Readable.from([content]),
        meta: { contentType: attachment.contentType },
      });
    }
    if (parts.length === 0) {
      await forget(filtered > 0 ? 'filtered' : 'remembered');
      continue;
    }
    // SPEC-Q-156: `maxFilesPerPoll` counts whole messages, so a started message always
    // finishes in its poll and its post-action can run. A message with more attachments than
    // one poll may take can never finish: it is refused with CHANNEL_REJECTED, stays where it
    // is with nothing stored, and later messages are still received. The stand-in carries the
    // first attachment's name so an `include` filter does not hide the failure.
    if (parts.length > s.maxFilesPerPoll) {
      const error = mailMessageRejected('too-many-attachments');
      ctx.logger.warn('channel.mail.message_rejected', {
        channelId: ctx.channel.id,
        reason: 'too-many-attachments',
        attachments: parts.length,
        maxFilesPerPoll: s.maxFilesPerPoll,
      });
      files++;
      yield {
        remoteId: source.remoteId(message, -1),
        name: (parts[0] as IncomingFile).name,
        modifiedAt,
        open: () => Promise.reject(error),
      };
      continue;
    }
    if (files + parts.length > s.maxFilesPerPoll) {
      for (const _ of parts) memory?.skipped('limit');
      break;
    }
    const state = {
      remaining: parts.length,
      complete: async () => {
        await source.complete(message);
        if (s.postAction === 'leave') await memory?.remember(key, size, receivedAt);
      },
    };
    for (const part of parts) {
      pending.set(part, state);
      files++;
      yield part;
    }
  }
}

/**
 * The adapters' `afterStore`: counts the attachment as stored and runs the message's
 * post-action when it was the last one. A file `mailFiles` did not yield is ignored.
 */
export async function mailPartStored(file: IncomingFile): Promise<void> {
  const state = pending.get(file);
  if (state === undefined) return;
  pending.delete(file);
  state.remaining--;
  if (state.remaining === 0) await state.complete();
}
