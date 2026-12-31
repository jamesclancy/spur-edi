import { z } from 'zod';
import { inboundSettingsSchema } from '../common-settings.ts';
import {
  type DestinationOptions,
  logPollRefusals,
  withDestinationHost,
} from '../destination/index.ts';
import { type ListedMessage, mailFiles, mailPartStored } from '../mail/inbound.ts';
import { MAIL_SECRET_FIELDS, mailConnectionShape, mailInboundShape } from '../mail/settings.ts';
import type { InboundChannelAdapter, Secrets } from '../types.ts';
import { checkedImapConnect, connectImap, type ImapConnect } from './client.ts';

// Section 11 row `imap` (WP-406): read attachments from a mailbox over IMAP with TLS.

export const IMAP_CHANNEL_TYPE = 'imap';

const mailboxName = z.string().min(1).max(512);

export const imapInboundSettingsSchema = inboundSettingsSchema({
  ...mailConnectionShape,
  ...mailInboundShape,
  mailbox: mailboxName.default('INBOX').describe('Mailbox folder read. Default INBOX.'),
  /** Server-side search on the sender and subject (IMAP SEARCH FROM and SUBJECT). */
  search: z
    .strictObject({
      from: z
        .string()
        .min(1)
        .max(320)
        .optional()
        .describe('Read only messages whose sender contains this text.'),
      subject: z
        .string()
        .min(1)
        .max(500)
        .optional()
        .describe('Read only messages whose subject contains this text.'),
    })
    .optional()
    .describe('A search the mail server runs on sender and subject. Unset reads every message.'),
  /**
   * After every attachment of a message is stored: delete it, move it to `moveTo`, set
   * `\Seen` (only unseen messages are searched then), or leave it and remember it.
   */
  postAction: z
    .enum(['delete', 'move', 'markSeen', 'leave'])
    .default('leave')
    .describe(
      'What happens to a message once all its attachments are stored: delete it, move it to the moveTo mailbox, mark it seen (only unseen messages are then read), or leave it and remember it. Default leave.',
    ),
  moveTo: mailboxName
    .optional()
    .describe(
      'Mailbox a read message is moved to. Required with post-action move, refused otherwise.',
    ),
});
export type ImapInboundSettings = z.infer<typeof imapInboundSettingsSchema>;

export interface ImapAdapterOptions extends DestinationOptions {
  /** Replaces imapflow, for tests. It is given the checked address as `host`. */
  connect?: ImapConnect;
}

interface ImapMessage extends ListedMessage {
  uid: number;
  uidValidity: string;
}

/** Inbound `imap`: one file per attachment; the post-action runs once all are stored. */
export function createImapInboundAdapter(
  options: ImapAdapterOptions,
): InboundChannelAdapter<ImapInboundSettings> {
  const connect = checkedImapConnect(options, options.connect ?? connectImap);

  const finish = async (s: ImapInboundSettings, secrets: Secrets, m: ImapMessage) => {
    if (s.postAction === 'leave') return;
    const session = await connect(s, secrets);
    try {
      // A new UIDVALIDITY means the UID may name another message now: touch nothing.
      if (session.uidValidity !== m.uidValidity) return;
      if (s.postAction === 'delete') await session.delete(m.uid);
      else if (s.postAction === 'move') await session.move(m.uid, s.moveTo ?? '');
      else await session.markSeen(m.uid);
    } finally {
      await session.close();
    }
  };

  return {
    type: IMAP_CHANNEL_TYPE,
    settings: withDestinationHost(imapInboundSettingsSchema, options.destinations),
    secretFields: MAIL_SECRET_FIELDS,
    poll: logPollRefusals(async function* (ctx, s, secrets) {
      const session = await connect(s, secrets);
      try {
        const found = await session.search({
          unseen: s.postAction === 'markSeen',
          from: s.search?.from,
          subject: s.search?.subject,
        });
        const messages = found.map(
          (m): ImapMessage => ({
            key: `imap:${s.mailbox}:${session.uidValidity}:${m.uid}`,
            uid: m.uid,
            uidValidity: session.uidValidity,
            size: m.size,
            receivedAt: m.internalDate,
          }),
        );
        yield* mailFiles(ctx, s, messages, {
          download: (m) => session.download(m.uid),
          remoteId: (m, index) => `${m.key}:${index}`,
          complete: (m) => finish(s, secrets, m),
        });
      } finally {
        await session.close();
      }
    }),
    afterStore: (file) => mailPartStored(file),
    async test(s, secrets) {
      const session = await connect(s, secrets);
      await session.close();
      return { ok: true, latencyMs: null, errorCode: null, message: null };
    },
  };
}
