import { readdir, readFile, rm, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { SpurError } from '@spur/domain';
import { z } from 'zod';
import { inboundSettingsSchema } from '../common-settings.ts';
import { isTempName } from '../filename.ts';
import { mailFiles, mailPartStored } from '../mail/inbound.ts';
import { allowedSendersSchema, mailInboundShape } from '../mail/settings.ts';
import type { S3ClientFactory } from '../s3/client.ts';
import { normalizePrefix } from '../s3/settings.ts';
import type { InboundChannelAdapter } from '../types.ts';

// Section 11 row `ses-in` (WP-406): SES receipt rules store each raw message under the tenant
// inbox prefix (WP-602); this channel reads them through the WP-402 S3 client. Locally the
// twin is a folder of raw messages ("GreenMail plus folder").

export const SES_IN_CHANNEL_TYPE = 'ses-in';

export const sesInInboundSettingsSchema = inboundSettingsSchema({
  ...mailInboundShape,
  /** Key prefix the receipt rule writes raw messages under, in the inbox bucket. */
  inboxPrefix: z
    .string()
    .min(1)
    .max(1024)
    .refine((p) => !p.startsWith('/') && !p.split('/').includes('..'), 'Not a valid key prefix')
    .optional()
    .describe(
      'Key prefix in the inbox bucket that the receipt rule writes raw messages under. Set this or folder.',
    ),
  /** Local twin only: an absolute folder of raw messages. */
  folder: z
    .string()
    .min(1)
    .max(4096)
    .refine((p) => isAbsolute(p) && !p.includes('\0'), 'The folder must be an absolute path')
    .optional()
    .describe(
      'Local development only: absolute path of a folder of raw messages, read in place of the inbox bucket. Set this or inboxPrefix.',
    ),
  /** When set, mail from any other sender is skipped and remembered. */
  allowedSenders: allowedSendersSchema.optional(),
  postAction: z
    .enum(['delete', 'leave'])
    .default('leave')
    .describe(
      'What happens to a raw message once all its attachments are stored: delete it, or leave it and remember it. Default leave.',
    ),
}).superRefine((value, ctx) => {
  if ((value.inboxPrefix === undefined) === (value.folder === undefined)) {
    ctx.addIssue({ code: 'custom', path: ['inboxPrefix'], message: 'Set inboxPrefix or folder' });
  }
});
export type SesInInboundSettings = z.infer<typeof sesInInboundSettingsSchema>;

export interface SesInAdapterOptions {
  /** The inbox bucket and its client, in AWS (adapters-aws builds the client). */
  inbox?: { bucket: string; region: string; clientFactory: S3ClientFactory };
  /** Accept the `folder` setting; only the local runner sets it. */
  allowFolder?: boolean;
}

interface RawMessageObject {
  key: string;
  size: number;
  lastModified: Date;
}

interface RawMessageSource {
  list(limit?: number): Promise<RawMessageObject[]>;
  read(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
}

function folderSource(folder: string): RawMessageSource {
  return {
    async list(limit) {
      const found: RawMessageObject[] = [];
      for (const name of (await readdir(folder)).sort()) {
        if (name.startsWith('.') || isTempName(name)) continue;
        const info = await stat(join(folder, name));
        if (info.isFile()) found.push({ key: name, size: info.size, lastModified: info.mtime });
        if (found.length === limit) break;
      }
      return found;
    },
    read: (key) => readFile(join(folder, key)),
    delete: (key) => rm(join(folder, key), { force: true }),
  };
}

function sourceFor(options: SesInAdapterOptions, s: SesInInboundSettings): RawMessageSource {
  if (s.folder !== undefined) {
    if (options.allowFolder !== true) {
      throw new SpurError('CONFIG_INVALID', 'The ses-in folder is only for local runs', {
        details: { setting: 'folder' },
      });
    }
    return folderSource(s.folder);
  }
  const inbox = options.inbox;
  if (inbox === undefined) {
    throw new SpurError('CONFIG_INVALID', 'No inbox bucket is configured for ses-in', {
      details: { setting: 'inboxPrefix' },
    });
  }
  const client = inbox.clientFactory({ region: inbox.region, forcePathStyle: false });
  const prefix = normalizePrefix(s.inboxPrefix ?? '');
  return {
    list: async (limit) =>
      (await client.list(inbox.bucket, prefix, limit)).map((o) => ({
        key: o.key,
        size: o.size,
        lastModified: o.lastModified,
      })),
    read: async (key) => buffer(await client.get(inbox.bucket, key)),
    delete: (key) => client.delete(inbox.bucket, key),
  };
}

/** Inbound `ses-in`: one file per attachment of each stored raw message. */
export function createSesInInboundAdapter(
  options: SesInAdapterOptions = {},
): InboundChannelAdapter<SesInInboundSettings> {
  return {
    type: SES_IN_CHANNEL_TYPE,
    settings: sesInInboundSettingsSchema,
    secretFields: [],
    async *poll(ctx, s) {
      const source = sourceFor(options, s);
      const messages = (await source.list()).map((o) => ({
        key: `ses-in:${o.key}`,
        objectKey: o.key,
        size: o.size,
        receivedAt: o.lastModified,
      }));
      yield* mailFiles(ctx, s, messages, {
        download: (m) => source.read(m.objectKey),
        remoteId: (m, index) => `${m.objectKey}:${index}`,
        complete: async (m) => {
          if (s.postAction === 'delete') await source.delete(m.objectKey);
        },
      });
    },
    afterStore: (file) => mailPartStored(file),
    async test(s) {
      await sourceFor(options, s).list(1);
      return { ok: true, latencyMs: null, errorCode: null, message: null };
    },
  };
}
