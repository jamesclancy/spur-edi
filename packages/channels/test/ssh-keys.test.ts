import { createHash } from 'node:crypto';
import ssh2 from 'ssh2';
import { describe, expect, it } from 'vitest';
import { ed25519KeyPair, ed25519PublicKey, type SshKeyPair } from './ssh-keys.ts';

const { utils } = ssh2;

/** The first derived seed whose public key starts with `0x00`: the case ssh2's generator broke. */
function zeroLeadingSeed(): Buffer {
  for (let i = 0; ; i += 1) {
    const seed = createHash('sha256')
      .update(`spur-ed25519-test-${String(i)}`)
      .digest();
    if (ed25519PublicKey(seed)[0] === 0) return seed;
  }
}

/** Both halves parse in ssh2, as ed25519, and the private half signs what the public half checks. */
function readable(pair: SshKeyPair): boolean {
  const priv = utils.parseKey(pair.private);
  const pub = utils.parseKey(pair.public);
  if (priv instanceof Error || pub instanceof Error) return false;
  if (Array.isArray(priv) || Array.isArray(pub)) return false;
  if (priv.type !== 'ssh-ed25519' || pub.type !== 'ssh-ed25519') return false;
  if (!priv.getPublicSSH().equals(pub.getPublicSSH())) return false;
  const data = Buffer.from('spur');
  const signature = priv.sign(data);
  return !(signature instanceof Error) && pub.verify(data, signature) === true;
}

describe('ed25519 test keys', () => {
  it('encodes a public key that starts with a zero byte at its full 32 bytes', () => {
    const seed = zeroLeadingSeed();
    const pair = ed25519KeyPair(seed);
    const [type, body = ''] = pair.public.split(' ');
    expect(type).toBe('ssh-ed25519');
    // uint32 11, "ssh-ed25519", uint32 32, then the 32 key bytes
    const blob = Buffer.from(body, 'base64');
    expect(blob.length).toBe(4 + 11 + 4 + 32);
    expect(blob.readUInt32BE(15)).toBe(32);
    expect(blob.subarray(19)).toEqual(ed25519PublicKey(seed));
    expect(readable(pair)).toBe(true);
  });

  it('gives the same pair for the same seed and different pairs for different seeds', () => {
    const seed = zeroLeadingSeed();
    expect(ed25519KeyPair(seed)).toEqual(ed25519KeyPair(Buffer.from(seed)));
    expect(ed25519KeyPair(Buffer.alloc(32, 1)).public).not.toBe(ed25519KeyPair(seed).public);
  });

  it('rejects a seed that is not 32 bytes', () => {
    expect(() => ed25519KeyPair(Buffer.alloc(31))).toThrow(/32 bytes/);
  });

  // A broken encoder fails about 1 pair in 256, so 2000 random pairs all but surely hold that case.
  it('returns only pairs ssh2 reads back from the random generator', () => {
    let unreadable = 0;
    for (let i = 0; i < 2000; i += 1) if (!readable(ed25519KeyPair())) unreadable += 1;
    expect(unreadable).toBe(0);
  }, 30_000);
});
