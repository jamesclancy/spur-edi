import { isSpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import {
  buildDestinationPolicy,
  checkAddress,
  destinationPolicyFor,
} from '../src/destination/index.ts';

describe('destinationPolicyFor (WP-531 deliverable 1)', () => {
  it('CR-038 REQ-SEC-012 REQ-ARC-002 enforces under aws and not under local or memory', () => {
    expect(destinationPolicyFor('aws', [])).toEqual({ enforce: true, allowedNetworks: [] });
    expect(destinationPolicyFor('local', [])).toEqual({ enforce: false, allowedNetworks: [] });
    expect(destinationPolicyFor('memory', [])).toEqual({ enforce: false, allowedNetworks: [] });
    expect(checkAddress(destinationPolicyFor('aws', []), '127.0.0.1').allowed).toBe(false);
    expect(checkAddress(destinationPolicyFor('local', []), '127.0.0.1').allowed).toBe(true);
  });

  it('CR-038 open point 2 carries the operator allowed networks', () => {
    const policy = destinationPolicyFor('aws', ['10.20.0.0/16', 'fd00:1::/32']);
    expect(policy.allowedNetworks).toEqual(['10.20.0.0/16', 'fd00:1::/32']);
    expect(checkAddress(policy, '10.20.1.2').allowed).toBe(true);
    expect(checkAddress(policy, '10.21.1.2').allowed).toBe(false);
    expect(Object.isFrozen(policy)).toBe(true);
  });

  it('CR-038 a malformed allowed network is CONFIG_INVALID without the value', () => {
    let caught: unknown;
    try {
      destinationPolicyFor('aws', ['10.0.0.1/99']);
    } catch (error) {
      caught = error;
    }
    expect(isSpurError(caught) && caught.code).toBe('CONFIG_INVALID');
    expect(JSON.stringify((caught as { toJSON(): unknown }).toJSON())).not.toContain('10.0.0.1');
  });

  it.each([
    '012.0.0.0/8',
    '0xa.0.0.0/8',
    '167772160/8',
    '10.20.0/16',
    '10.20.0.0/016',
    'fd00::/08',
  ])(
    'CR-038 an allowed network in a non-standard form (%s) is refused, not reinterpreted',
    (cidr) => {
      expect(() => buildDestinationPolicy({ enforce: true, allowedNetworks: [cidr] })).toThrow(
        expect.objectContaining({ code: 'CONFIG_INVALID' }),
      );
      expect(() => destinationPolicyFor('aws', [cidr])).toThrow();
    },
  );

  it('CR-038 standard IPv4 and IPv6 CIDRs are accepted', () => {
    const policy = buildDestinationPolicy({
      enforce: true,
      allowedNetworks: ['10.20.0.0/16', '0.0.0.0/0', 'fd00:1::/32', '::ffff:10.0.0.0/104'],
    });
    expect(policy.allowedNetworks).toHaveLength(4);
  });
});
