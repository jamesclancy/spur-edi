import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Principal, TokenVerifier } from '../src/index.ts';
import { type AdapterCleanup, type AdapterFactory, expectSpurError } from './helpers.ts';

export interface TokenVerifierHarness {
  verifier: TokenVerifier;
  /** A bearer token the adapter accepts, and the principal it maps to. */
  validToken: string;
  expected: Principal;
}

/** REQ-ARC-003 shared TokenVerifier suite (REQ-SEC-001). */
export function describeTokenVerifier(
  name: string,
  makeAdapter: AdapterFactory<TokenVerifierHarness>,
  cleanup: AdapterCleanup<TokenVerifierHarness> = async () => {},
): void {
  describe(`REQ-ARC-003 TokenVerifier contract: ${name}`, () => {
    let h: TokenVerifierHarness;
    beforeEach(async () => {
      h = await makeAdapter();
    });
    afterEach(async () => {
      await cleanup(h);
    });

    it('REQ-SEC-001 a valid token yields its principal', async () => {
      expect(await h.verifier.verify(h.validToken)).toEqual(h.expected);
    });

    it('REQ-SEC-001 an unknown, empty or altered token is rejected with SpurError', async () => {
      await expectSpurError(h.verifier.verify('unknown-token'));
      await expectSpurError(h.verifier.verify(''));
      await expectSpurError(h.verifier.verify(`${h.validToken}x`));
    });
  });
}
