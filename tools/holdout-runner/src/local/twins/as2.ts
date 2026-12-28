import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { AS2_STUB_MANIFEST, as2ConnectorIdSchema, stubInboxFolder } from '@spur/channels';
import { z } from 'zod';
import type { OutboundFile } from '../../target.ts';
import {
  guardDriver,
  notEmpty,
  type TwinCallBounds,
  type TwinChannel,
  type TwinDriver,
  tempNameOf,
  twinSettings,
  visibleFiles,
} from './driver.ts';

export interface As2TwinOptions {
  /** The WP-407 stub root, the worker's `SPUR_AS2_STUB_DIR`. */
  stubRoot: string;
  /** WP-608j: the operation and close bounds of the driver's calls. */
  bounds?: TwinCallBounds;
}

const outboundSchema = z.looseObject({ connectorId: as2ConnectorIdSchema });

/** Regular files of a folder without temporary names; a missing folder has none. */
async function filesIn(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true }).catch((error: unknown) => {
    if ((error as { code?: unknown }).code === 'ENOENT') return [];
    throw error;
  });
  return visibleFiles(entries.map((e) => ({ name: e.name, isFile: e.isFile() })));
}

/** The transfer folders of a connector's outbox; a missing outbox has none. */
async function transfersIn(outbox: string): Promise<string[]> {
  const entries = await readdir(outbox, { withFileTypes: true }).catch((error: unknown) => {
    if ((error as { code?: unknown }).code === 'ENOENT') return [];
    throw error;
  });
  return entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
}

/**
 * The `as2` twin (WP-314c) on the WP-407 folder stub. An inbound channel's twin is the stub inbox
 * `<stubRoot>/inbox/<channelId>/`, unique to the scenario's tenant; an outbound channel's twin is
 * `<stubRoot>/outbox/<connectorId>/`, where each send is a `<transferId>/` folder holding the sent
 * file under its own name beside the stub's `manifest.json`, which is never an outbound file.
 * The connector id comes from the bundle, so scenarios that apply it share the outbox: they hold
 * it alone through the claim, and a scenario reads and removes only the transfers made after its
 * `prepare` (the partner simulator shares the stub root and may keep its own).
 */
export function createAs2Driver(options: As2TwinOptions): TwinDriver {
  const root = resolve(options.stubRoot);
  /** Transfer folders present at `prepare`, by channel code: not the scenario's. */
  const before = new Map<string, ReadonlySet<string>>();

  const inboxOf = (channel: TwinChannel): string => stubInboxFolder(root, channel.id);
  const outboxOf = (channel: TwinChannel): string =>
    join(root, 'outbox', twinSettings(channel, outboundSchema).connectorId);
  const scenarioTransfers = async (channel: TwinChannel): Promise<string[]> => {
    const old = before.get(channel.code) ?? new Set();
    return (await transfersIn(outboxOf(channel))).filter((t) => !old.has(t));
  };

  const driver: TwinDriver = {
    needsSecret: false,
    claimKey(channel) {
      if (channel.direction === 'in') return `as2-inbox://${channel.id}`;
      return `as2://${twinSettings(channel, outboundSchema).connectorId}`;
    },
    async prepare(channel) {
      if (channel.direction === 'in') {
        const inbox = inboxOf(channel);
        await mkdir(inbox, { recursive: true });
        if ((await filesIn(inbox)).length > 0) throw notEmpty(channel);
        return;
      }
      const outbox = outboxOf(channel);
      await mkdir(outbox, { recursive: true });
      before.set(channel.code, new Set(await transfersIn(outbox)));
    },
    async drop(channel, _secrets, name, bytes) {
      const inbox = inboxOf(channel);
      await mkdir(inbox, { recursive: true });
      // Written aside and renamed in, as a partner's upload lands (the watcher skips temp names).
      const temp = join(inbox, tempNameOf(name));
      await writeFile(temp, bytes);
      await rename(temp, join(inbox, name));
    },
    async list(channel): Promise<OutboundFile[]> {
      if (channel.direction === 'in') {
        const inbox = inboxOf(channel);
        const names = await filesIn(inbox);
        return Promise.all(
          names.map(async (name) => ({ name, bytes: await readFile(join(inbox, name)) })),
        );
      }
      const outbox = outboxOf(channel);
      const files: OutboundFile[] = [];
      for (const transfer of await scenarioTransfers(channel)) {
        const folder = join(outbox, transfer);
        const names = await filesIn(folder);
        // The stub writes its manifest once the sent file is complete: until then the send is in
        // progress and its file may be partial, as a temporary name is elsewhere.
        if (!names.includes(AS2_STUB_MANIFEST)) continue;
        for (const name of names) {
          // The stub's record of the send, not a sent file (AC3).
          if (name === AS2_STUB_MANIFEST) continue;
          files.push({ name, bytes: await readFile(join(folder, name)) });
        }
      }
      return files;
    },
    async clean(channel) {
      if (channel.direction === 'in') {
        await rm(inboxOf(channel), { recursive: true, force: true }).catch(() => {});
        return;
      }
      const outbox = outboxOf(channel);
      for (const transfer of await scenarioTransfers(channel).catch(() => [])) {
        await rm(join(outbox, transfer), { recursive: true, force: true }).catch(() => {});
      }
      before.delete(channel.code);
    },
    // WP-608h: the as2 ids of CR-065 section 1 are the bundle's own on the local stub (Q-520).
    tokens(channel) {
      const own = (key: string) =>
        typeof channel.settings[key] === 'string' ? { [key]: channel.settings[key] as string } : {};
      return channel.direction === 'out'
        ? own('connectorId')
        : { ...own('serverId'), ...own('agreementId') };
    },
    async close() {},
  };
  return guardDriver(driver, options.bounds);
}
