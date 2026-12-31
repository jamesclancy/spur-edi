import { z } from 'zod';
import { inboundSettingsSchema } from '../common-settings.ts';
import {
  connectEach,
  connectTargets,
  type DestinationOptions,
  logPollRefusals,
  withDestinationHost,
} from '../destination/index.ts';
import { mailFiles, mailPartStored } from '../mail/inbound.ts';
import {
  MAIL_SECRET_FIELDS,
  mailConnectionShape,
  mailInboundShape,
  mailPort,
  mailTlsOptions,
} from '../mail/settings.ts';
import type { InboundChannelAdapter, Secrets } from '../types.ts';
import { connectPop3, type Pop3Session } from './client.ts';

// Section 11 row `pop3` (WP-406): read attachments from a mailbox over POP3 with TLS.

export const POP3_CHANNEL_TYPE = 'pop3';
export const POP3_DEFAULT_PORTS = { tls: 995, starttls: 110 } as const;

export const pop3InboundSettingsSchema = inboundSettingsSchema({
  ...mailConnectionShape,
  ...mailInboundShape,
  /** POP3 can only delete a message or leave it and remember its UIDL. */
  postAction: z
    .enum(['delete', 'leave'])
    .default('leave')
    .describe(
      'What happens to a message once all its attachments are stored: delete it, or leave it and remember it. Default leave.',
    ),
});
export type Pop3InboundSettings = z.infer<typeof pop3InboundSettingsSchema>;

export interface Pop3AdapterOptions extends DestinationOptions {
  /** Replaces the client, for tests. It is given the checked address as `host`. */
  connect?: typeof connectPop3;
}

interface Pop3Message {
  key: string;
  uid: string;
  number: number;
  size: number | undefined;
}

/** Inbound `pop3`: one file per attachment; `delete` runs DELE and QUIT after the store. */
export function createPop3InboundAdapter(
  options: Pop3AdapterOptions,
): InboundChannelAdapter<Pop3InboundSettings> {
  const connect = options.connect ?? connectPop3;
  // Every connection (poll, delete, test) resolves the host and checks each address first,
  // then connects to the checked addresses in order, the next one only when one refuses the
  // connection or cannot be reached, within the timeout in all (WP-414); TLS verifies the
  // configured name (REQ-SEC-012).
  const open = async (s: Pop3InboundSettings, secrets: Secrets): Promise<Pop3Session> => {
    const targets = await connectTargets(options, s.host);
    return connectEach(targets, s.timeoutMs, (target, remainingMs) =>
      connect(
        {
          host: target.host,
          port: mailPort(s, POP3_DEFAULT_PORTS),
          security: s.security,
          tls: mailTlsOptions(s, target),
          timeoutMs: s.timeoutMs,
          ...(remainingMs < s.timeoutMs ? { connectTimeoutMs: remainingMs } : {}),
          maxReplyBytes: s.maxMessageBytes,
        },
        secrets.username ?? '',
        secrets.password ?? '',
      ),
    );
  };

  const remove = async (s: Pop3InboundSettings, secrets: Secrets, uid: string) => {
    const session = await open(s, secrets);
    try {
      const found = (await session.uidl()).find((m) => m.uid === uid);
      if (found !== undefined) await session.dele(found.number);
      await session.quit();
    } finally {
      session.close();
    }
  };

  return {
    type: POP3_CHANNEL_TYPE,
    settings: withDestinationHost(pop3InboundSettingsSchema, options.destinations),
    secretFields: MAIL_SECRET_FIELDS,
    poll: logPollRefusals(async function* (ctx, s, secrets) {
      const session = await open(s, secrets);
      try {
        const sizes = new Map((await session.list()).map((m) => [m.number, m.size]));
        const messages: Pop3Message[] = (await session.uidl()).map((m) => ({
          key: `pop3:${m.uid}`,
          uid: m.uid,
          number: m.number,
          size: sizes.get(m.number),
        }));
        yield* mailFiles(ctx, s, messages, {
          download: (m) => session.retr(m.number),
          remoteId: (m, index) => `${m.uid}/${index}`,
          complete: async (m) => {
            if (s.postAction === 'delete') await remove(s, secrets, m.uid);
          },
        });
        await session.quit();
      } finally {
        session.close();
      }
    }),
    afterStore: (file) => mailPartStored(file),
    async test(s, secrets) {
      const session = await open(s, secrets);
      try {
        await session.stat();
        await session.quit();
      } finally {
        session.close();
      }
      return { ok: true, latencyMs: null, errorCode: null, message: null };
    },
  };
}
