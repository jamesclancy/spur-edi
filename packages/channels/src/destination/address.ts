/** An IP address in binary form: 32 bits for IPv4, 128 bits for IPv6. */
export interface IpAddress {
  family: 4 | 6;
  value: bigint;
}

/** A network: an address with its host bits zero and a prefix length. */
export interface IpNetwork {
  family: 4 | 6;
  base: bigint;
  prefix: number;
}

const BITS = { 4: 32, 6: 128 } as const;

/**
 * Canonical host form from the WHATWG URL host parser, the same parser that turns a channel
 * URL into the host undici connects to. It folds other spellings into one: octal, hex and
 * short IPv4 forms (`0177.0.0.1`, `0x7f.1`, `2130706433`) and IPv6 with leading zeros,
 * upper case or an embedded dotted quad. Returns undefined when the input is not a host.
 */
function canonicalHost(host: string): string | undefined {
  if (host === '' || /[\s/?#@\\[\]%]/.test(host.replace(/^\[(.*)\]$/, '$1'))) return undefined;
  try {
    return new URL(`http://${host}/`).hostname;
  } catch {
    return undefined;
  }
}

function parseIpv4(canonical: string): bigint | undefined {
  const parts = canonical.split('.');
  if (parts.length !== 4 || !parts.every((p) => /^(0|[1-9]\d{0,2})$/.test(p))) return undefined;
  let value = 0n;
  for (const part of parts) {
    const octet = Number(part);
    if (octet > 255) return undefined;
    value = (value << 8n) | BigInt(octet);
  }
  return value;
}

/** Parses the WHATWG serialisation of an IPv6 address: hex groups, at most one `::`. */
function parseIpv6(canonical: string): bigint | undefined {
  const halves = canonical.split('::');
  if (halves.length > 2) return undefined;
  const groups = (s: string | undefined) => (s === undefined || s === '' ? [] : s.split(':'));
  const head = groups(halves[0]);
  const tail = groups(halves[1]);
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;
  const all = [...head, ...Array<string>(halves.length === 1 ? 0 : missing).fill('0'), ...tail];
  let value = 0n;
  for (const group of all) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return undefined;
    value = (value << 16n) | BigInt(Number.parseInt(group, 16));
  }
  return value;
}

/**
 * Parses an IP address literal into binary form. Brackets are not accepted here: callers that
 * take a URL host strip them first. Zone ids (`fe80::1%eth0`) and anything that is not an IP
 * address give undefined, which the policy treats as refused.
 */
export function parseIp(input: string): IpAddress | undefined {
  if (input.includes('[') || input.includes(']')) return undefined;
  if (input.includes(':')) {
    const canonical = canonicalHost(`[${input}]`);
    if (canonical === undefined) return undefined;
    const value = parseIpv6(canonical.slice(1, -1));
    return value === undefined ? undefined : { family: 6, value };
  }
  const canonical = canonicalHost(input);
  if (canonical === undefined) return undefined;
  const value = parseIpv4(canonical);
  return value === undefined ? undefined : { family: 4, value };
}

/** Four decimal octets without leading zeros: the only IPv4 spelling a network may use. */
const DOTTED_QUAD = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/**
 * Parses `address/prefix`. Host bits must be zero, so a typo is not silently widened. Unlike
 * `parseIp`, an IPv4 network must be four plain decimal octets and the prefix has no leading
 * zero: `012.0.0.0/8` (octal 10), `0xa.0.0.0/8`, `167772160/8` or `10.20.0/16` would otherwise be
 * read by URL host rules as another network than the operator wrote.
 */
export function parseNetwork(cidr: string): IpNetwork | undefined {
  const match = /^([^/]+)\/(0|[1-9]\d{0,2})$/.exec(cidr);
  if (match === null) return undefined;
  const text = match[1] as string;
  if (!text.includes(':') && !DOTTED_QUAD.test(text)) return undefined;
  const address = parseIp(text);
  if (address === undefined) return undefined;
  const prefix = Number(match[2]);
  const bits = BITS[address.family];
  if (prefix > bits) return undefined;
  const hostBits = BigInt(bits - prefix);
  if ((address.value & ((1n << hostBits) - 1n)) !== 0n) return undefined;
  return { family: address.family, base: address.value, prefix };
}

/** Whether the network contains the address (same family only). */
export function contains(network: IpNetwork, address: IpAddress): boolean {
  if (network.family !== address.family) return false;
  const shift = BigInt(BITS[network.family] - network.prefix);
  return address.value >> shift === network.base >> shift;
}

/** The IPv4 address in the low 32 bits of an IPv6 address. */
export const embeddedIpv4 = (address: IpAddress): IpAddress => ({
  family: 4,
  value: address.value & 0xffff_ffffn,
});
