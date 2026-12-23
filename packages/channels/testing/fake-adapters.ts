import { Readable } from 'node:stream';
import { z } from 'zod';
import { inboundSettingsSchema } from '../src/common-settings.ts';
import { tempName } from '../src/filename.ts';
import { openSource, sendStep, throwIfStopped } from '../src/stop.ts';
import type {
  InboundChannelAdapter,
  IncomingFile,
  OutboundChannelAdapter,
  SecretField,
} from '../src/types.ts';
import { basename, type FakeRemote, joinPath, readAll } from './fake-remote.ts';

export const FAKE_SECRET_FIELDS: readonly SecretField[] = [
  { name: 'password', required: true, description: 'Password of the fake remote' },
];

export const fakeInboundSettingsSchema = inboundSettingsSchema({
  folder: z.string().min(1).max(1024),
});
export type FakeInboundSettings = z.infer<typeof fakeInboundSettingsSchema>;

export const fakeOutboundSettingsSchema = z.strictObject({ folder: z.string().min(1).max(1024) });
export type FakeOutboundSettings = z.infer<typeof fakeOutboundSettingsSchema>;

const OK = { ok: true, latencyMs: null, errorCode: null, message: null } as const;

/** Inbound adapter over a FakeRemote: lists a folder, downloads, deletes or moves. */
export function createFakeInboundAdapter(
  remote: FakeRemote,
  options: { type?: string } = {},
): InboundChannelAdapter<FakeInboundSettings> {
  return {
    type: options.type ?? 'fake',
    settings: fakeInboundSettingsSchema,
    secretFields: FAKE_SECRET_FIELDS,
    async *poll(_ctx, s, secrets) {
      await remote.connect(secrets);
      for (const path of remote.list(s.folder)) {
        const file = remote.files.get(path);
        if (file === undefined) continue;
        const incoming: IncomingFile = {
          remoteId: path,
          name: basename(path),
          size: file.bytes.length,
          modifiedAt: file.modifiedAt,
          open: async () => Readable.from([Buffer.from(remote.read(path) ?? new Uint8Array())]),
        };
        yield incoming;
      }
    },
    async afterStore(file, s, secrets) {
      await remote.connect(secrets);
      if (s.postAction === 'delete') remote.remove(file.remoteId);
      else if (s.postAction === 'move' && s.moveTo !== undefined) {
        remote.rename(file.remoteId, joinPath(s.moveTo, file.name));
      }
    },
    async test(s, secrets) {
      await remote.connect(secrets);
      remote.list(s.folder);
      return { ...OK };
    },
  };
}

/** Outbound adapter over a FakeRemote; `supportsRename` picks upload-then-rename. */
export function createFakeOutboundAdapter(
  remote: FakeRemote,
  options: { type?: string; supportsRename?: boolean } = {},
): OutboundChannelAdapter<FakeOutboundSettings> {
  const supportsRename = options.supportsRename ?? true;
  return {
    type: options.type ?? 'fake',
    settings: fakeOutboundSettingsSchema,
    secretFields: FAKE_SECRET_FIELDS,
    supportsRename,
    async send(ctx, file, s, secrets) {
      const { signal } = ctx;
      throwIfStopped(signal);
      const startedAt = ctx.clock.now();
      await sendStep(signal, () => remote.connect(secrets));
      const finalPath = joinPath(s.folder, file.filename);
      const existing = remote.files.get(finalPath);
      if (file.mayHaveSent === true && existing?.bytes.length === file.size) {
        return {
          remoteName: file.filename,
          remoteId: finalPath,
          bytes: 0,
          startedAt,
          completedAt: ctx.clock.now(),
          alreadyPresent: true,
        };
      }
      const source = await openSource(signal, file);
      const bytes = await sendStep(signal, () => readAll(source), {
        stop: () => source.destroy(),
      });
      throwIfStopped(signal);
      if (supportsRename) {
        const temporary = joinPath(s.folder, tempName(file.filename));
        remote.write(temporary, bytes);
        remote.rename(temporary, finalPath);
      } else remote.write(finalPath, bytes);
      return {
        remoteName: file.filename,
        remoteId: finalPath,
        bytes: bytes.length,
        startedAt,
        completedAt: ctx.clock.now(),
      };
    },
    async test(s, secrets) {
      await remote.connect(secrets);
      remote.list(s.folder);
      return { ...OK };
    },
  };
}
