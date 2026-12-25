import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AS2_STUB_MANIFEST,
  type ChannelLogger,
  type HandleAs2EventDeps,
  handleAs2Event,
  LocalAs2Transport,
  type StubMdnMode,
  syntheticMdnEvent,
} from '@spur/channels';
import { z } from 'zod';
import { tempNameOf } from './twins/driver.ts';

// `mdn` channel faults (CR-037 section 11, WP-314n): the MDN the AS2 folder stub (WP-407) reports
// for the next sends of one connector, in one scenario's worker child process only.
//
// SPEC-Q-590: the local worker builds its `LocalAs2Transport` without a way to pass an MDN mode,
// and the runner may change only tools/holdout-runner. So the worker child, a process of this one
// scenario, wraps the stub's `startSend`: a send whose connector has a mode is made with no MDN
// expected (so the stub records none), and the runner's code then records the synthetic MDN of
// that mode through the same `handleAs2Event` the stub uses, and writes it into the manifest.

/** The modes by connector id, as `AS2_MDN_VARIABLE` and the `mdn` message carry them. */
export const mdnModesSchema = z.record(
  z.string(),
  z.enum(['positive', 'negative', 'failed', 'none']),
);

/** What the override records MDNs with: the worker's tracking store and clock. */
export type MdnDeps = Pick<HandleAs2EventDeps, 'tracking' | 'clock'>;

/**
 * Wraps `LocalAs2Transport.prototype.startSend` in this process so that `modes()` decides the MDN
 * of each send whose connector it names; other sends are left to the stub. `deps` resolves to the
 * worker's stores once it has started; a send that comes before waits for them. Returns the
 * function that puts the stub's own `startSend` back (tests).
 */
export function installMdnOverride(
  modes: () => Readonly<Record<string, StubMdnMode>>,
  deps: Promise<MdnDeps>,
  logger: ChannelLogger,
): () => void {
  const original = LocalAs2Transport.prototype.startSend;
  LocalAs2Transport.prototype.startSend = async function (
    this: LocalAs2Transport,
    connectorId,
    objectKey,
    hints,
    signal,
  ) {
    const mode = modes()[connectorId];
    if (mode === undefined || !hints.mdnExpected) {
      // The channel asks for no MDN (`mdnExpected: false`), so the fault cannot change this send.
      if (mode !== undefined) logger.warn('holdout.as2_mdn_fault_unused', { connectorId });
      return original.call(this, connectorId, objectKey, hints, signal);
    }
    const stores = await deps;
    const transferId = await original.call(
      this,
      connectorId,
      objectKey,
      { ...hints, mdnExpected: false },
      signal,
    );
    // The stub's record of the send names the MDN it reported; written aside and renamed.
    const manifest = join(this.outboxOf(connectorId), transferId, AS2_STUB_MANIFEST);
    try {
      const record = JSON.parse(await readFile(manifest, 'utf8')) as Record<string, unknown>;
      const temp = join(this.outboxOf(connectorId), transferId, tempNameOf(AS2_STUB_MANIFEST));
      await writeFile(temp, `${JSON.stringify({ ...record, mdn: mode }, null, 2)}\n`);
      await rename(temp, manifest);
    } catch {
      logger.warn('holdout.as2_manifest_failed', { transferId });
    }
    if (mode !== 'none') {
      const event = syntheticMdnEvent({
        mode,
        connectorId,
        transferId,
        objectKey,
        bucket: 'local',
        at: stores.clock.now(),
      });
      // As the stub does: the send succeeded, so an MDN that cannot be recorded is only logged.
      await handleAs2Event(event, { ...stores, logger }).catch((error: unknown) => {
        logger.warn('channel.as2.stub_mdn_failed', {
          transferId,
          errorName: error instanceof Error ? error.name : typeof error,
        });
      });
    }
    return transferId;
  };
  return () => {
    LocalAs2Transport.prototype.startSend = original;
  };
}
