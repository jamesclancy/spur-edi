/**
 * Address ranges a channel never connects to (REQ-SEC-012, CR-038 open point 1): every entry
 * of the RFC 6890 special-purpose registries (section 2.2.2 for IPv4, section 2.2.3 for IPv6)
 * whose "Global" flag is not True ("False" or "N/A"), plus the multicast ranges, which
 * REQ-SEC-012 names and RFC 6890 leaves to the multicast registries. The `reason` is the code
 * logged on a refusal; it never carries the address.
 *
 * Later registry entries and deprecated ranges that can embed or reach an internal address
 * are refused too: IPv4-compatible `::/96`, IPv4-translated `::ffff:0:0:0/96`, local-use
 * NAT64 `64:ff9b:1::/48`, site-local `fec0::/10`, `3fff::/20` and `5f00::/16`.
 *
 * Entries with Global True stay allowed: 192.88.99.0/24 (6to4 relay anycast) and
 * 64:ff9b::/96 (IPv4/IPv6 translation). The policy judges a 64:ff9b::/96 address by the IPv4
 * address it embeds, so a translation prefix cannot reach a refused IPv4 range.
 */
export interface DestinationRange {
  readonly cidr: string;
  readonly reason: string;
}

export const DESTINATION_RANGES: readonly DestinationRange[] = [
  // RFC 6890 section 2.2.2, IPv4.
  { cidr: '0.0.0.0/8', reason: 'this-network' }, // "This host on this network", RFC 1122
  { cidr: '10.0.0.0/8', reason: 'private-use' }, // Private-Use, RFC 1918
  { cidr: '100.64.0.0/10', reason: 'shared-address-space' }, // Shared Address Space (CGN), RFC 6598
  { cidr: '127.0.0.0/8', reason: 'loopback' }, // Loopback, RFC 1122
  { cidr: '169.254.0.0/16', reason: 'link-local' }, // Link Local, RFC 3927 (cloud metadata)
  { cidr: '172.16.0.0/12', reason: 'private-use' }, // Private-Use, RFC 1918
  { cidr: '192.0.0.0/24', reason: 'ietf-protocol-assignments' }, // IETF Protocol Assignments, RFC 6890
  { cidr: '192.0.0.0/29', reason: 'ds-lite' }, // DS-Lite, RFC 6333 (inside 192.0.0.0/24)
  { cidr: '192.0.2.0/24', reason: 'documentation' }, // TEST-NET-1, RFC 5737
  { cidr: '192.168.0.0/16', reason: 'private-use' }, // Private-Use, RFC 1918
  { cidr: '198.18.0.0/15', reason: 'benchmarking' }, // Benchmarking, RFC 2544
  { cidr: '198.51.100.0/24', reason: 'documentation' }, // TEST-NET-2, RFC 5737
  { cidr: '203.0.113.0/24', reason: 'documentation' }, // TEST-NET-3, RFC 5737
  { cidr: '240.0.0.0/4', reason: 'reserved' }, // Reserved for Future Use, RFC 1112
  { cidr: '255.255.255.255/32', reason: 'limited-broadcast' }, // Limited Broadcast, RFC 919
  // Named by REQ-SEC-012; not in the RFC 6890 table.
  { cidr: '224.0.0.0/4', reason: 'multicast' }, // IPv4 multicast, RFC 5771

  // RFC 6890 section 2.2.3, IPv6.
  { cidr: '::1/128', reason: 'loopback' }, // Loopback Address, RFC 4291
  { cidr: '::/128', reason: 'unspecified' }, // Unspecified Address, RFC 4291
  { cidr: '::ffff:0:0/96', reason: 'ipv4-mapped' }, // IPv4-mapped Address, RFC 4291
  { cidr: '100::/64', reason: 'discard-only' }, // Discard-Only Address Block, RFC 6666
  { cidr: '2001::/23', reason: 'ietf-protocol-assignments' }, // IETF Protocol Assignments, RFC 2928
  { cidr: '2001::/32', reason: 'teredo' }, // TEREDO, RFC 4380 (Global N/A)
  { cidr: '2001:2::/48', reason: 'benchmarking' }, // Benchmarking, RFC 5180
  { cidr: '2001:db8::/32', reason: 'documentation' }, // Documentation, RFC 3849
  { cidr: '2001:10::/28', reason: 'orchid' }, // ORCHID, RFC 4843
  { cidr: '2002::/16', reason: '6to4' }, // 6to4, RFC 3056 (Global N/A)
  { cidr: 'fc00::/7', reason: 'unique-local' }, // Unique-Local, RFC 4193
  { cidr: 'fe80::/10', reason: 'link-local' }, // Linked-Scoped Unicast, RFC 4291
  // Not in RFC 6890: deprecated forms and later special-purpose registry entries.
  { cidr: '::/96', reason: 'ipv4-compatible' }, // IPv4-Compatible (deprecated), RFC 4291 2.5.5.1
  { cidr: '::ffff:0:0:0/96', reason: 'ipv4-translated' }, // IPv4-translated, RFC 2765
  { cidr: '64:ff9b:1::/48', reason: 'nat64-local-use' }, // Local-use IPv4/IPv6 translation, RFC 8215
  { cidr: 'fec0::/10', reason: 'site-local' }, // Site-local (deprecated), RFC 3879
  { cidr: '3fff::/20', reason: 'documentation' }, // Documentation, RFC 9637
  { cidr: '5f00::/16', reason: 'segment-routing' }, // SRv6 SIDs, RFC 9602
  // Named by REQ-SEC-012; not in the RFC 6890 table.
  { cidr: 'ff00::/8', reason: 'multicast' }, // IPv6 multicast, RFC 4291
];

/** The IPv4/IPv6 translation prefix (RFC 6052), judged by its embedded IPv4 address. */
export const NAT64_PREFIX = '64:ff9b::/96';
