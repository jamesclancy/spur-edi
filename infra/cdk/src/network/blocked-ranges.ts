/**
 * Destinations the channel subnets' network ACL denies (REQ-SEC-012, CR-038 option 3, Q-701):
 * the private and special-purpose ranges of RFC 6890, as the application destination policy
 * in packages/channels/src/destination/ranges.ts refuses them. A network ACL allows 20 rules
 * per direction and address family, so ranges inside a listed range are folded into it
 * (192.0.0.0/29 into 192.0.0.0/24, 255.255.255.255/32 into 240.0.0.0/4, the 2001:: entries
 * into 2001::/23, ::/128 and ::1/128 into ::/96). The VPC CIDR is denied separately.
 *
 * 64:ff9b::/96 (NAT64) stays allowed, as in the application policy; the VPC has no IPv6 CIDR
 * and no DNS64, so nothing reaches it.
 */
export const BLOCKED_IPV4: readonly string[] = [
  '0.0.0.0/8', // this network
  '10.0.0.0/8', // private use
  '100.64.0.0/10', // shared address space (carrier-grade NAT)
  '127.0.0.0/8', // loopback
  '169.254.0.0/16', // link local
  '172.16.0.0/12', // private use
  '192.0.0.0/24', // IETF protocol assignments, DS-Lite
  '192.0.2.0/24', // documentation
  '192.168.0.0/16', // private use
  '198.18.0.0/15', // benchmarking
  '198.51.100.0/24', // documentation
  '203.0.113.0/24', // documentation
  '224.0.0.0/4', // multicast
  '240.0.0.0/4', // reserved, limited broadcast
];

export const BLOCKED_IPV6: readonly string[] = [
  '::/96', // unspecified, loopback, IPv4-compatible
  '::ffff:0:0/96', // IPv4-mapped
  '::ffff:0:0:0/96', // IPv4-translated
  '64:ff9b:1::/48', // local-use NAT64
  '100::/64', // discard only
  '2001::/23', // IETF protocol assignments, Teredo, benchmarking, ORCHID
  '2001:db8::/32', // documentation
  '2002::/16', // 6to4
  '3fff::/20', // documentation
  '5f00::/16', // segment routing
  'fc00::/7', // unique local
  'fe80::/10', // link local
  'fec0::/10', // site local (deprecated)
  'ff00::/8', // multicast
];

/** The VPC resolver: the network address plus two (an IPv4 /32). */
export function vpcResolverAddress(vpcCidr: string): string {
  const [address = ''] = vpcCidr.split('/');
  const value = address.split('.').reduce((acc, octet) => acc * 256 + Number(octet), 0) + 2;
  const octets = [24, 16, 8, 0].map((shift) => Math.floor(value / 2 ** shift) % 256);
  return `${octets.join('.')}/32`;
}
