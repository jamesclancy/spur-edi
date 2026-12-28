import type { StubMdnMode } from '@spur/channels';
import { z } from 'zod';

// `mdn` channel faults (CR-037 section 11, WP-314n): the MDN the AS2 folder stub (WP-407) reports
// for the next sends of one connector, in one scenario's worker child process only. Q-590: the
// modes reach the stub through the local worker's `as2MdnMode` option (WP-717); the runner no
// longer patches the stub.

/** The modes by connector id, as `AS2_MDN_VARIABLE` and the `mdn` message carry them. */
export const mdnModesSchema = z.record(
  z.string(),
  z.enum(['positive', 'negative', 'failed', 'none']),
);

/**
 * The worker's `as2MdnMode` over the scenario's current modes: the mode `modes()` names for the
 * connector, else the stub's default positive MDN. Read at each send, so a mode set while the
 * worker runs applies to its next send.
 */
export function mdnModeOf(
  modes: () => Readonly<Record<string, StubMdnMode>>,
): (connectorId: string) => StubMdnMode {
  return (connectorId) => modes()[connectorId] ?? 'positive';
}
