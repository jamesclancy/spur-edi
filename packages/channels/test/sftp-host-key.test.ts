import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { entryType } from '../src/sftp/client.ts';
import {
  createHostKeyVerifier,
  fingerprintDigest,
  hostKeyFingerprint,
  matchesPinnedHostKey,
} from '../src/sftp/host-key.ts';

// The committed dev-only host key of the local stack (WP-002) and its fingerprint as
// `ssh-keygen -lf docker/sftp/dev-only-host-keys/ssh_host_ed25519_key.pub` prints it.
const pub = readFileSync(
  join(import.meta.dirname, '../../../docker/sftp/dev-only-host-keys/ssh_host_ed25519_key.pub'),
  'utf8',
);
const blob = Buffer.from(pub.split(' ')[1] ?? '', 'base64');
const OPENSSH_PRINTS = 'SHA256:9PuOhIvr5IGXbGYxY9E8XP/VutZtzGFLqYZA6Qk92aM';

describe('sftp host key pinning', () => {
  it('REQ-CH-006 fingerprints a host key as OpenSSH prints it', () => {
    expect(hostKeyFingerprint(blob)).toBe(OPENSSH_PRINTS);
  });

  it('REQ-CH-006 accepts a pin with or without the SHA256 prefix and padding', () => {
    for (const pin of [OPENSSH_PRINTS, OPENSSH_PRINTS.slice(7), `${OPENSSH_PRINTS.slice(7)}=`]) {
      expect(matchesPinnedHostKey(blob, [fingerprintDigest(pin)])).toBe(true);
    }
  });

  it('REQ-CH-006 compares against every pin and refuses an unknown key', () => {
    const other = fingerprintDigest(`SHA256:${Buffer.alloc(32, 1).toString('base64')}`);
    expect(matchesPinnedHostKey(blob, [other, fingerprintDigest(OPENSSH_PRINTS)])).toBe(true);
    expect(matchesPinnedHostKey(blob, [other])).toBe(false);
    expect(matchesPinnedHostKey(blob, [Buffer.alloc(3)])).toBe(false);
    expect(matchesPinnedHostKey(blob, [])).toBe(false);
  });

  it('REQ-CH-006 the verifier remembers the refused fingerprint only', () => {
    const verifier = createHostKeyVerifier([OPENSSH_PRINTS]);
    expect(verifier.verify(blob)).toBe(true);
    expect(verifier.refused).toBeUndefined();
    const stranger = Buffer.from('another key');
    expect(verifier.verify(stranger)).toBe(false);
    expect(verifier.refused).toBe(hostKeyFingerprint(stranger));
  });

  it('REQ-CH-006 a fingerprint of the wrong length fails with CONFIG_INVALID', () => {
    expect(() => fingerprintDigest('SHA256:AAAA')).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
  });
});

describe('sftp listing entry types', () => {
  it('REQ-CH-002 takes regular files from the mode bits, else from the ls letter', () => {
    expect(entryType(0o100644, 'drwx')).toBe('file');
    expect(entryType(0o040755, '-rw-')).toBe('directory');
    expect(entryType(0o120777, '-rw-')).toBe('other');
    expect(entryType(undefined, '-rw-r--r--')).toBe('file');
    expect(entryType(undefined, 'drwxr-xr-x')).toBe('directory');
    expect(entryType(undefined, 'lrwxrwxrwx')).toBe('other');
  });
});
