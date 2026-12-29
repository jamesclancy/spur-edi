import { SpurError } from '@spur/domain';
import { z } from 'zod';
import { ChannelFailure } from '../errors.ts';
import {
  contains,
  embeddedIpv4,
  type IpAddress,
  type IpNetwork,
  parseIp,
  parseNetwork,
} from './address.ts';
import { DESTINATION_RANGES, NAT64_PREFIX } from './ranges.ts';

/**
 * Where channels may connect (REQ-SEC-012, CR-038). `enforce` is on under runtime `aws` and
 * off under `local` and `memory`; `allowedNetworks` lists operator CIDRs (one list per
 * environment) that pass even though they are special-purpose, for partners on a private link.
 */
export interface DestinationPolicy {
  readonly enforce: boolean;
  readonly allowedNetworks: readonly string[];
}

// Strict CIDR syntax first (no octal, hex, short or integer IPv4 forms, no zero-padded prefix),
// then `parseNetwork`, which also requires the host bits to be zero.
const cidrSchema = z
  .string()
  .max(64)
  .pipe(z.union([z.cidrv4(), z.cidrv6()], 'Expected a CIDR such as 10.0.0.0/8 or fd00::/8'))
  .refine((s) => parseNetwork(s) !== undefined, 'Expected a CIDR such as 10.0.0.0/8 or fd00::/8');

export const destinationPolicySchema = z.strictObject({
  enforce: z.boolean(),
  allowedNetworks: z.array(cidrSchema).max(1000),
});

/** The reason codes a refusal carries: a range of the table, or an unparsable address. */
export type DestinationRefusalReason = string;

export type AddressCheck = { allowed: true } | { allowed: false; reason: DestinationRefusalReason };

/** The one message every refusal carries, whatever the address (REQ-CH-005 as amended). */
export const DESTINATION_REFUSED_MESSAGE = 'The remote host is not an allowed destination';

/**
 * A connection refused by the destination policy. `toChannelError` maps it to
 * CHANNEL_UNREACHABLE with one fixed message. It carries the reason code only, never the
 * host name or address (REQ-CON-004, REQ-CON-008).
 */
export class DestinationRefused extends ChannelFailure {
  readonly reason: DestinationRefusalReason;

  constructor(reason: DestinationRefusalReason) {
    super('destination', DESTINATION_REFUSED_MESSAGE);
    this.reason = reason;
  }
}

interface Compiled {
  enforce: boolean;
  allowed: readonly IpNetwork[];
}

const TABLE: readonly { network: IpNetwork; reason: string }[] = DESTINATION_RANGES.map((r) => ({
  network: parseNetwork(r.cidr) as IpNetwork,
  reason: r.reason,
}));
const NAT64 = parseNetwork(NAT64_PREFIX) as IpNetwork;
const IPV4_MAPPED = parseNetwork('::ffff:0:0/96') as IpNetwork;

const compiled = new WeakMap<DestinationPolicy, Compiled>();

function invalid(issues: readonly z.core.$ZodIssue[]): SpurError {
  return new SpurError('CONFIG_INVALID', 'The destination policy is invalid', {
    details: { issues: issues.map((i) => ({ path: i.path.join('.'), message: i.message })) },
  });
}

function compile(policy: DestinationPolicy): Compiled {
  const hit = compiled.get(policy);
  if (hit !== undefined) return hit;
  const parsed = destinationPolicySchema.safeParse(policy);
  if (!parsed.success) throw invalid(parsed.error.issues);
  const result: Compiled = {
    enforce: parsed.data.enforce,
    allowed: parsed.data.allowedNetworks.map((c) => parseNetwork(c) as IpNetwork),
  };
  compiled.set(policy, result);
  return result;
}

/**
 * Validates a policy from configuration and returns it. A malformed allowed network is
 * CONFIG_INVALID here, when the policy is built, never at connect (CR-038 open point 2).
 */
export function buildDestinationPolicy(input: unknown): DestinationPolicy {
  const parsed = destinationPolicySchema.safeParse(input);
  if (!parsed.success) throw invalid(parsed.error.issues);
  const policy: DestinationPolicy = Object.freeze({
    enforce: parsed.data.enforce,
    allowedNetworks: Object.freeze([...parsed.data.allowedNetworks]),
  });
  compile(policy);
  return policy;
}

/** Validates a policy passed in code; same check as `buildDestinationPolicy`, cached. */
export function assertDestinationPolicy(policy: DestinationPolicy): void {
  compile(policy);
}

function isAllowedNetwork(policy: Compiled, address: IpAddress): boolean {
  if (policy.allowed.some((n) => contains(n, address))) return true;
  // An IPv4-mapped address is the IPv4 address in another spelling.
  if (contains(IPV4_MAPPED, address)) {
    const v4 = embeddedIpv4(address);
    return policy.allowed.some((n) => contains(n, v4));
  }
  return false;
}

function rangeOf(address: IpAddress): string | undefined {
  const entry = TABLE.find((r) => contains(r.network, address));
  if (entry !== undefined) return entry.reason;
  if (contains(NAT64, address)) return rangeOf(embeddedIpv4(address));
  return undefined;
}

/**
 * Allows or refuses the IP address a connection is about to use (REQ-SEC-012). With
 * `enforce` off every address is allowed. With it on, an address in a range of
 * `DESTINATION_RANGES` (or one that does not parse) is refused unless an allowed network
 * contains it. Addresses are compared in binary form, so every spelling of one address gets
 * the same answer.
 */
export function checkAddress(policy: DestinationPolicy, address: string): AddressCheck {
  const p = compile(policy);
  if (!p.enforce) return { allowed: true };
  const ip = parseIp(address);
  if (ip === undefined) return { allowed: false, reason: 'invalid-address' };
  if (isAllowedNetwork(p, ip)) return { allowed: true };
  const reason = rangeOf(ip);
  return reason === undefined ? { allowed: true } : { allowed: false, reason };
}

/** What a checked address is for; it names the refusal (WP-813 deliverable 10). */
export type DestinationPurpose = 'channel' | 'webhook';

/**
 * For settings schemas (CR-038 section 3): a field error for a literal IP address the policy
 * refuses, undefined otherwise. Host names pass; the connect-time check is the control. A
 * bracketed IPv6 host as in a URL is accepted. The message names what is checked: a channel
 * destination unless `purpose` says webhook.
 */
export function literalAddressIssue(
  policy: DestinationPolicy,
  host: string,
  purpose: DestinationPurpose = 'channel',
): string | undefined {
  const bare = host.replace(/^\[(.*)\]$/, '$1');
  if (parseIp(bare) === undefined) return undefined;
  const result = checkAddress(policy, bare);
  return result.allowed ? undefined : `This address is not allowed as a ${purpose} destination`;
}
