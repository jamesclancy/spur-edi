import { createHash, timingSafeEqual } from 'node:crypto';
import { SpurError } from '@spur/domain';

// REQ-CH-006: the server host key is checked against the pinned fingerprints during the key
// exchange, before any authentication request (and so before any credential) is sent.

const DIGEST_BYTES = 32;

/** OpenSSH form of a host key's fingerprint: `SHA256:` and unpadded base64 of the key blob. */
export function hostKeyFingerprint(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

/** The 32 digest bytes of a pinned fingerprint, with or without `SHA256:` and padding. */
export function fingerprintDigest(fingerprint: string): Buffer {
  const digest = Buffer.from(fingerprint.replace(/^SHA256:/, ''), 'base64');
  if (digest.length !== DIGEST_BYTES) {
    throw new SpurError('CONFIG_INVALID', 'Invalid host key fingerprint', {
      details: { field: 'hostKeys' },
    });
  }
  return digest;
}

/**
 * True when the key's SHA-256 digest equals one of the pinned digests. Every pin is compared
 * in constant time and the loop never stops early, so timing does not reveal which pin, or how
 * much of one, matched.
 */
export function matchesPinnedHostKey(key: Buffer, pinned: readonly Buffer[]): boolean {
  const offered = createHash('sha256').update(key).digest();
  let match = false;
  for (const pin of pinned) {
    if (pin.length === DIGEST_BYTES && timingSafeEqual(offered, pin)) match = true;
  }
  return match;
}

/** A host verifier for one connection that remembers a refused key's fingerprint. */
export interface HostKeyVerifier {
  /** For ssh2's `hostVerifier` option: the raw host key blob, true to continue. */
  verify(key: Buffer): boolean;
  /** Fingerprint of the key that was refused, if any. */
  readonly refused: string | undefined;
}

export function createHostKeyVerifier(hostKeys: readonly string[]): HostKeyVerifier {
  const pinned = hostKeys.map(fingerprintDigest);
  let refused: string | undefined;
  return {
    verify(key) {
      if (matchesPinnedHostKey(key, pinned)) return true;
      refused = hostKeyFingerprint(key);
      return false;
    },
    get refused() {
      return refused;
    },
  };
}

/** CHANNEL_AUTH for an unknown host key; the offered fingerprint is public, so it is shown. */
export function hostKeyMismatchError(offeredFingerprint: string): SpurError {
  return new SpurError(
    'CHANNEL_AUTH',
    'The remote host key is unknown or does not match the pinned key',
    { details: { failure: 'host-key', offeredFingerprint } },
  );
}
