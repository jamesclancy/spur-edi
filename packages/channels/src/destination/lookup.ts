import { promises as dns, type LookupAddress } from 'node:dns';
import { isIP, type LookupFunction } from 'node:net';
import type { ConnectionOptions } from 'node:tls';
import { buildConnector } from 'undici';
import { checkAddress, type DestinationPolicy, DestinationRefused } from './policy.ts';

/** Resolves a host name to every address it has. Tests inject a fake one. */
export type DestinationResolver = (hostname: string) => Promise<readonly LookupAddress[]>;

/** The system resolver (getaddrinfo), every address in the order it returns them. */
export const systemResolver: DestinationResolver = (hostname) =>
  dns.lookup(hostname, { all: true, order: 'verbatim' });

export interface CheckedLookupOptions {
  resolve?: DestinationResolver;
  /** Told the reason code of each refusal, for a structured log line. Never the host. */
  onRefused?: (reason: string) => void;
}

/**
 * A name that does not resolve. Under an enforced policy it is refused like a refused address,
 * with the same code and message, so a tenant cannot tell an internal name that exists from one
 * that does not (REQ-CH-005 as amended, Q-573). With the policy off it keeps its DNS class, so a
 * developer sees the typo.
 */
function unresolved(policy: DestinationPolicy, error: unknown): unknown {
  return policy.enforce ? new DestinationRefused('unresolved') : error;
}

/**
 * Resolves a host name and checks every address against the policy (REQ-SEC-012). If any
 * address is refused the whole name is refused, so a name with one public and one private
 * address fails and DNS rebinding between addresses cannot pick the private one.
 */
export async function resolveChecked(
  policy: DestinationPolicy,
  hostname: string,
  options: CheckedLookupOptions = {},
): Promise<LookupAddress[]> {
  const bare = hostname.replace(/^\[(.*)\]$/, '$1');
  let addresses: LookupAddress[];
  try {
    addresses =
      isIP(bare) !== 0
        ? [{ address: bare, family: isIP(bare) }]
        : [...(await (options.resolve ?? systemResolver)(bare))];
  } catch (error) {
    if (policy.enforce) options.onRefused?.('unresolved');
    throw unresolved(policy, error);
  }
  if (addresses.length === 0) {
    if (policy.enforce) options.onRefused?.('unresolved');
    throw unresolved(
      policy,
      Object.assign(new Error('The host name has no address'), { code: 'ENOTFOUND' }),
    );
  }
  for (const { address } of addresses) {
    const result = checkAddress(policy, address);
    if (!result.allowed) {
      options.onRefused?.(result.reason);
      throw new DestinationRefused(result.reason);
    }
  }
  return addresses.map(({ address, family }) => ({ address, family }));
}

/**
 * A `lookup` for Node `net.connect` and `tls.connect` that applies the policy at connect
 * time. It hands the socket only addresses that passed the check, in both lookup forms
 * (`all: true` for family auto-selection, or one address).
 */
export function createCheckedLookup(
  policy: DestinationPolicy,
  options: CheckedLookupOptions = {},
): LookupFunction {
  return (hostname, lookupOptions, callback) => {
    resolveChecked(policy, hostname, options).then(
      (addresses) => {
        const family = lookupOptions.family;
        const wanted =
          family === 4 || family === 6 || family === 'IPv4' || family === 'IPv6'
            ? addresses.filter((a) => a.family === (family === 'IPv4' || family === 4 ? 4 : 6))
            : addresses;
        const first = wanted[0];
        if (first === undefined) {
          const error = Object.assign(new Error('The host name has no address of that family'), {
            code: 'ENOTFOUND',
          });
          if (policy.enforce) options.onRefused?.('unresolved');
          callback(unresolved(policy, error) as NodeJS.ErrnoException, '', 0);
          return;
        }
        if (lookupOptions.all === true) {
          // Node's LookupFunction type names the single form only; `all` takes the array.
          (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, wanted);
        } else {
          callback(null, first.address, first.family);
        }
      },
      (error: NodeJS.ErrnoException) => callback(error, '', 0),
    );
  };
}

/** undici's connector function type, as `Agent({ connect })` takes it. */
export type CheckedConnector = buildConnector.connector;

/**
 * TLS trust and the connect timeout for the connector. Deliberately narrow: no `lookup`,
 * `host` or `socketPath`, so options can never route a connection around the check.
 */
export type CheckedConnectorOptions = Pick<ConnectionOptions, 'ca' | 'cert' | 'key'> & {
  timeout?: number;
};

/**
 * An undici connector that applies the policy to every connection of an Agent: a host name
 * goes through the checked lookup, and an IP literal (which Node connects to without a lookup)
 * is checked before the socket is created.
 */
export function createCheckedConnector(
  policy: DestinationPolicy,
  options: CheckedLookupOptions & { connect?: CheckedConnectorOptions } = {},
): CheckedConnector {
  // `lookup` goes last, so connector options can never replace the checked lookup.
  const { ca, cert, key, timeout } = options.connect ?? {};
  const connect = buildConnector({
    ...(ca === undefined ? {} : { ca }),
    ...(cert === undefined ? {} : { cert }),
    ...(key === undefined ? {} : { key }),
    ...(timeout === undefined ? {} : { timeout }),
    lookup: createCheckedLookup(policy, options),
  });
  return (opts, callback) => {
    if (isIP(opts.hostname) !== 0) {
      const result = checkAddress(policy, opts.hostname);
      if (!result.allowed) {
        options.onRefused?.(result.reason);
        // undici's callback type demands a socket argument alongside the error.
        (callback as unknown as (error: Error) => void)(new DestinationRefused(result.reason));
        return;
      }
    }
    connect(opts, callback);
  };
}
