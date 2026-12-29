import type { AddressInfo } from 'node:net';
import { createServer, type Server, connect as tcpConnect } from 'node:net';
import { isSpurError } from '@spur/domain';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildDestinationPolicy,
  checkAddress,
  createCheckedLookup,
  DESTINATION_RANGES,
  DESTINATION_REFUSED_MESSAGE,
  type DestinationPolicy,
  DestinationRefused,
  type DestinationResolver,
  literalAddressIssue,
  resolveChecked,
} from '../src/destination/index.ts';
import { toChannelError } from '../src/errors.ts';
import { httpOutDestinationIssues } from '../src/http-out/settings.ts';

const ON: DestinationPolicy = { enforce: true, allowedNetworks: [] };
const OFF: DestinationPolicy = { enforce: false, allowedNetworks: [] };

/** One address per RFC 6890 entry whose Global flag is not True, plus the REQ-SEC-012 extras. */
const REFUSED: readonly [range: string, address: string][] = [
  ['0.0.0.0/8', '0.1.2.3'],
  ['0.0.0.0/8 unspecified', '0.0.0.0'],
  ['10.0.0.0/8', '10.0.0.5'],
  ['100.64.0.0/10', '100.100.1.1'],
  ['127.0.0.0/8', '127.0.0.1'],
  ['169.254.0.0/16 (metadata)', '169.254.169.254'],
  ['172.16.0.0/12', '172.31.255.254'],
  ['192.0.0.0/24', '192.0.0.170'],
  ['192.0.0.0/29', '192.0.0.1'],
  ['192.0.2.0/24', '192.0.2.10'],
  ['192.168.0.0/16', '192.168.1.1'],
  ['198.18.0.0/15', '198.19.0.1'],
  ['198.51.100.0/24', '198.51.100.7'],
  ['203.0.113.0/24', '203.0.113.9'],
  ['224.0.0.0/4 multicast', '239.255.255.250'],
  ['240.0.0.0/4', '240.0.0.1'],
  ['255.255.255.255/32', '255.255.255.255'],
  ['::/128', '::'],
  ['::1/128', '::1'],
  ['::ffff:0:0/96 private', '::ffff:10.0.0.5'],
  ['::ffff:0:0/96 public', '::ffff:8.8.8.8'],
  ['::ffff:0:0/96 hex form', '::ffff:7f00:1'],
  ['100::/64', '100::1'],
  ['2001::/23', '2001:1ff::1'],
  ['2001::/32 Teredo', '2001:0:4136:e378::1'],
  ['2001:2::/48', '2001:2::1'],
  ['2001:db8::/32', '2001:db8::1'],
  ['2001:10::/28', '2001:10::1'],
  ['2002::/16 6to4', '2002:c000:0204::1'],
  ['fc00::/7', 'fd12:3456::1'],
  ['fe80::/10', 'fe80::1'],
  ['ff00::/8 multicast', 'ff02::1'],
  ['::/96 IPv4-compatible loopback', '::7f00:1'],
  ['::/96 IPv4-compatible private', '::a00:5'],
  ['::ffff:0:0:0/96 IPv4-translated', '::ffff:0:7f00:1'],
  ['64:ff9b:1::/48 local-use NAT64', '64:ff9b:1::a00:5'],
  ['fec0::/10 site-local', 'fec0::1'],
  ['3fff::/20', '3fff::1'],
  ['5f00::/16', '5f00::1'],
  ['64:ff9b::/96 embedding loopback', '64:ff9b::127.0.0.1'],
];

const PUBLIC = ['93.184.216.34', '8.8.8.8', '2606:4700:4700::1111', '64:ff9b::8.8.8.8'];

const resolverOf =
  (table: Record<string, readonly string[]>): DestinationResolver =>
  async (hostname) => {
    const addresses = table[hostname];
    if (addresses === undefined) {
      throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND' });
    }
    return addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  };

describe('destination policy: checkAddress', () => {
  it.each(REFUSED)('CR-038 REQ-SEC-012 refuses %s (%s) when enforced', (_range, address) => {
    const result = checkAddress(ON, address);
    expect(result.allowed).toBe(false);
  });

  it.each(REFUSED)('CR-038 REQ-SEC-012 allows %s (%s) when not enforced', (_range, address) => {
    expect(checkAddress(OFF, address)).toEqual({ allowed: true });
  });

  it.each(PUBLIC)('CR-038 REQ-SEC-012 allows the public address %s', (address) => {
    expect(checkAddress(ON, address)).toEqual({ allowed: true });
  });

  it('CR-038 REQ-SEC-012 the range table names an RFC 6890 entry for every row', () => {
    for (const range of DESTINATION_RANGES) {
      expect(range.cidr).toMatch(/\//);
      expect(range.reason).toMatch(/^[a-z0-9-]+$/);
    }
    const cidrs = DESTINATION_RANGES.map((r) => r.cidr);
    for (const required of [
      '0.0.0.0/8',
      '10.0.0.0/8',
      '224.0.0.0/4',
      'ff00::/8',
      '::ffff:0:0/96',
    ]) {
      expect(cidrs).toContain(required);
    }
  });

  it('CR-038 REQ-SEC-012 other spellings of the same address are judged the same way', () => {
    for (const spelling of [
      '0:0:0:0:0:0:0:1',
      '0000:0000:0000:0000:0000:0000:0000:0001',
      '::0:1',
      '::FFFF:127.0.0.1',
      '::ffff:7f00:0001',
      'FE80::1',
      '0177.0.0.1',
      '0x7f.0.0.1',
      '2130706433',
      '127.1',
    ]) {
      expect(checkAddress(ON, spelling).allowed, spelling).toBe(false);
    }
  });

  it('CR-038 REQ-SEC-012 an input that is not an IP address is refused when enforced', () => {
    for (const bad of ['', 'partner.example', 'fe80::1%eth0', '1.2.3.4.5', '::g', '[::1]']) {
      expect(checkAddress(ON, bad)).toEqual({ allowed: false, reason: 'invalid-address' });
    }
  });

  it('CR-038 REQ-SEC-012 a refusal reports a reason code and never the address', () => {
    const result = checkAddress(ON, '169.254.169.254');
    expect(result).toEqual({ allowed: false, reason: 'link-local' });
  });
});

describe('destination policy: allowed networks', () => {
  it('CR-038 REQ-SEC-012 an address inside an operator allowed network passes when enforced (AC3)', () => {
    const policy = buildDestinationPolicy({
      enforce: true,
      allowedNetworks: ['10.20.0.0/16', 'fd00:1234::/32', '127.0.0.1/32'],
    });
    expect(checkAddress(policy, '10.20.3.4')).toEqual({ allowed: true });
    expect(checkAddress(policy, 'fd00:1234::99')).toEqual({ allowed: true });
    expect(checkAddress(policy, '127.0.0.1')).toEqual({ allowed: true });
    expect(checkAddress(policy, '::ffff:10.20.3.4')).toEqual({ allowed: true });
    expect(checkAddress(policy, '10.21.0.1').allowed).toBe(false);
    expect(checkAddress(policy, '127.0.0.2').allowed).toBe(false);
  });

  it.each([
    ['not a cidr', 'partner.example'],
    ['missing prefix', '10.0.0.0'],
    ['prefix too long', '10.0.0.0/33'],
    ['ipv6 prefix too long', 'fd00::/129'],
    ['host bits set', '10.0.0.1/8'],
    ['bad address', '10.0.0.300/32'],
    ['negative prefix', '10.0.0.0/-1'],
  ])(
    'CR-038 REQ-SEC-012 a malformed allowed network (%s) is CONFIG_INVALID when the policy is built (AC3)',
    (_label, cidr) => {
      let thrown: unknown;
      try {
        buildDestinationPolicy({ enforce: true, allowedNetworks: [cidr] });
      } catch (error) {
        thrown = error;
      }
      expect(isSpurError(thrown) && thrown.code).toBe('CONFIG_INVALID');
    },
  );

  it('CR-038 REQ-SEC-012 a policy that was never built is validated on first use, not trusted', () => {
    expect(() => checkAddress({ enforce: true, allowedNetworks: ['nope'] }, '8.8.8.8')).toThrow(
      /destination policy/i,
    );
  });
});

describe('destination policy: literalAddressIssue', () => {
  it('CR-038 REQ-SEC-012 a refused literal address is a field issue; host names pass', () => {
    expect(literalAddressIssue(ON, '10.0.0.1')).toMatch(/not allowed/);
    expect(literalAddressIssue(ON, '[::1]')).toMatch(/not allowed/);
    expect(literalAddressIssue(ON, '::ffff:127.0.0.1')).toMatch(/not allowed/);
    expect(literalAddressIssue(ON, '0177.0.0.1')).toMatch(/not allowed/);
    expect(literalAddressIssue(ON, 'partner.example')).toBeUndefined();
    expect(literalAddressIssue(ON, 'localhost')).toBeUndefined();
    expect(literalAddressIssue(ON, '8.8.8.8')).toBeUndefined();
    expect(literalAddressIssue(OFF, '10.0.0.1')).toBeUndefined();
  });

  it('WP-813 AC14 the refusal names what it checks: webhook or channel destination', () => {
    expect(literalAddressIssue(ON, '10.0.0.1', 'webhook')).toBe(
      'This address is not allowed as a webhook destination',
    );
    expect(literalAddressIssue(ON, '10.0.0.1')).toBe(
      'This address is not allowed as a channel destination',
    );
    expect(
      httpOutDestinationIssues(
        ON,
        { url: 'https://10.0.0.1/x', auth: { kind: 'none' } },
        'webhook',
      ),
    ).toMatchObject([
      { path: ['url'], message: 'This address is not allowed as a webhook destination' },
    ]);
  });
});

describe('destination policy: checked lookup', () => {
  let server: Server;
  let port: number;
  let connections: number;

  beforeEach(async () => {
    connections = 0;
    server = createServer((socket) => {
      connections += 1;
      socket.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const attempt = (lookup: ReturnType<typeof createCheckedLookup>, host: string) =>
    new Promise<unknown>((resolve) => {
      const socket = tcpConnect({ host, port, lookup });
      socket.once('connect', () => {
        socket.destroy();
        resolve('connected');
      });
      socket.once('error', (error) => resolve(error));
    });

  const resolve = resolverOf({
    'internal.partner.test': ['10.0.0.5'],
    'loop.partner.test': ['127.0.0.1'],
    'mixed.partner.test': ['93.184.216.34', '127.0.0.1'],
    'mixed6.partner.test': ['2606:4700:4700::1111', '::1'],
  });

  it('CR-038 REQ-SEC-012 a name that resolves only to a private address is refused at connect (AC4)', async () => {
    const lookup = createCheckedLookup(ON, { resolve });
    for (const host of ['internal.partner.test', 'loop.partner.test']) {
      const error = await attempt(lookup, host);
      expect(error).toBeInstanceOf(DestinationRefused);
      expect(toChannelError(error).code).toBe('CHANNEL_UNREACHABLE');
    }
    expect(connections).toBe(0);
  });

  it('CR-038 REQ-SEC-012 a name with one public and one private address is refused at connect (AC4)', async () => {
    const lookup = createCheckedLookup(ON, { resolve });
    for (const host of ['mixed.partner.test', 'mixed6.partner.test']) {
      const error = await attempt(lookup, host);
      expect(error).toBeInstanceOf(DestinationRefused);
      expect(toChannelError(error).code).toBe('CHANNEL_UNREACHABLE');
    }
    expect(connections).toBe(0);
  });

  it('CR-038 REQ-SEC-012 every refusal has the same code and message (REQ-CH-005)', async () => {
    const lookup = createCheckedLookup(ON, { resolve });
    const errors = [
      await attempt(lookup, 'internal.partner.test'),
      await attempt(lookup, 'mixed.partner.test'),
    ].map((e) => toChannelError(e));
    expect(new Set(errors.map((e) => `${e.code}|${e.message}`)).size).toBe(1);
    for (const error of errors) {
      expect(JSON.stringify(error.toJSON())).not.toMatch(/partner\.test|10\.0\.0\.5|127\.0\.0\.1/);
    }
  });

  it('CR-038 REQ-SEC-012 a name inside an allowed network connects; the policy off connects', async () => {
    const allowed = buildDestinationPolicy({ enforce: true, allowedNetworks: ['127.0.0.0/8'] });
    expect(await attempt(createCheckedLookup(allowed, { resolve }), 'loop.partner.test')).toBe(
      'connected',
    );
    expect(await attempt(createCheckedLookup(OFF, { resolve }), 'loop.partner.test')).toBe(
      'connected',
    );
    expect(connections).toBe(2);
  });

  it('CR-038 REQ-SEC-012 returns only checked addresses, in both lookup forms', async () => {
    const lookup = createCheckedLookup(ON, {
      resolve: resolverOf({ 'pub.partner.test': ['93.184.216.34', '2606:4700:4700::1111'] }),
    });
    const all = await new Promise<unknown>((done) =>
      lookup('pub.partner.test', { all: true }, (error, addresses) => done(error ?? addresses)),
    );
    expect(all).toEqual([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:4700:4700::1111', family: 6 },
    ]);
    const one = await new Promise<unknown>((done) =>
      lookup('pub.partner.test', { family: 6 }, (error, address, family) =>
        done(error ?? { address, family }),
      ),
    );
    expect(one).toEqual({ address: '2606:4700:4700::1111', family: 6 });
  });

  it('Q-573 REQ-CH-005 WP-531 AC9 an enforced policy answers a name that does not resolve as a refusal', async () => {
    const lookup = createCheckedLookup(ON, { resolve });
    const missing = toChannelError(await attempt(lookup, 'missing.partner.test'));
    const refused = toChannelError(await attempt(lookup, 'internal.partner.test'));
    expect(missing.toJSON()).toEqual(refused.toJSON());
    expect(missing.message).toBe(DESTINATION_REFUSED_MESSAGE);
    expect(JSON.stringify(missing.toJSON())).not.toMatch(/partner\.test/);
    const empty = await resolveChecked(ON, 'empty.partner.test', { resolve: async () => [] }).catch(
      (e: unknown) => e,
    );
    expect(toChannelError(empty).toJSON()).toEqual(refused.toJSON());
  });

  it('CR-038 REQ-SEC-012 with the policy off a resolution failure keeps its DNS class', async () => {
    const error = await attempt(createCheckedLookup(OFF, { resolve }), 'missing.partner.test');
    expect(toChannelError(error).code).toBe('CHANNEL_UNREACHABLE');
    expect(toChannelError(error).details).toEqual({ failure: 'dns' });
  });

  it('CR-038 REQ-SEC-012 reports the refusal reason to onRefused, never the host', async () => {
    const reasons: unknown[] = [];
    const lookup = createCheckedLookup(ON, {
      resolve,
      onRefused: (...args) => reasons.push(args),
    });
    await attempt(lookup, 'internal.partner.test');
    expect(reasons).toEqual([['private-use']]);
  });

  it('Q-573 WP-531 every unresolved path reports unresolved to onRefused when enforced', async () => {
    const reasons: unknown[] = [];
    const lookup = createCheckedLookup(ON, {
      resolve: resolverOf({ 'v4only.partner.test': ['93.184.216.34'] }),
      onRefused: (...args) => reasons.push(args),
    });
    const noFamily = await new Promise<unknown>((done) =>
      lookup('v4only.partner.test', { family: 6 }, (error) => done(error)),
    );
    expect(toChannelError(noFamily).message).toBe(DESTINATION_REFUSED_MESSAGE);
    await attempt(lookup, 'missing.partner.test');
    expect(reasons).toEqual([['unresolved'], ['unresolved']]);
  });
});
