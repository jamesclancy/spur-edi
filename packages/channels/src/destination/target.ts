import { isIP } from 'node:net';
import type { z } from 'zod';
import { toChannelError } from '../errors.ts';
import { type DestinationResolver, resolveChecked } from './lookup.ts';
import {
  assertDestinationPolicy,
  checkAddress,
  type DestinationPolicy,
  DestinationRefused,
  literalAddressIssue,
} from './policy.ts';

/**
 * What every adapter with a free `host` setting takes (REQ-SEC-012, CR-038): the policy is
 * required, so no such adapter is built without a decision. Local runtimes pass
 * `{ enforce: false, allowedNetworks: [] }`.
 */
export interface DestinationOptions {
  destinations: DestinationPolicy;
  /** Name resolution for the connect-time check; default the system resolver. Tests fake it. */
  resolve?: DestinationResolver;
}

/** Where a client connects, and the name it checks the remote's certificate against. */
export interface ConnectTarget {
  /**
   * The host the socket connects to. Under an enforced policy, an IP address that passed the
   * check, so the client does no lookup of its own (no DNS rebinding between check and connect).
   * Under a policy that is off, the configured host as it is.
   */
  host: string;
  /** The configured host name for TLS SNI and verification; undefined for an IP literal. */
  servername: string | undefined;
}

/** The configured host without URL brackets. */
const bare = (host: string): string => host.replace(/^\[(.*)\]$/, '$1');

/** The TLS name of a configured host: the host itself unless it is an IP literal. */
export const tlsServername = (host: string): string | undefined =>
  isIP(bare(host)) === 0 ? host : undefined;

/**
 * Resolves the configured host and checks every address against the policy (REQ-SEC-012),
 * at connect time, for every connection. A name with any refused address is refused. Fails
 * with a catalogue error: a refusal is CHANNEL_UNREACHABLE with one fixed message whatever the
 * address (REQ-CH-005 as amended), and carries neither the host nor the address (REQ-CON-008).
 */
export async function connectTarget(
  options: DestinationOptions,
  host: string,
): Promise<ConnectTarget> {
  const servername = tlsServername(host);
  if (!options.destinations.enforce) return { host, servername };
  try {
    const addresses = await resolveChecked(
      options.destinations,
      host,
      options.resolve === undefined ? {} : { resolve: options.resolve },
    );
    // resolveChecked never returns an empty list; the first address is the system's preference.
    return { host: (addresses[0] as { address: string }).address, servername };
  } catch (error) {
    throw toChannelError(error);
  }
}

/**
 * Checks an address a client is about to connect to without a lookup, such as the address of
 * an FTP data connection. Throws `DestinationRefused`, which `toChannelError` maps to
 * CHANNEL_UNREACHABLE.
 */
export function assertAddressAllowed(policy: DestinationPolicy, address: string): void {
  const result = checkAddress(policy, address);
  if (!result.allowed) throw new DestinationRefused(result.reason);
}

/**
 * A settings schema with the save-time check of CR-038 section 3: a literal IP address in
 * `host` that the policy refuses is a field error on `host`. Host names pass; the connect-time
 * check is the control. The schema stays the strict object the registry needs.
 */
export function withDestinationHost<T extends z.ZodType<{ host: string }>>(
  schema: T,
  policy: DestinationPolicy,
): T {
  // A malformed policy fails when the adapter is built, never at save or connect.
  assertDestinationPolicy(policy);
  return schema.superRefine((settings, ctx) => {
    const message = literalAddressIssue(policy, settings.host);
    if (message !== undefined) ctx.addIssue({ code: 'custom', path: ['host'], message });
  }) as T;
}
