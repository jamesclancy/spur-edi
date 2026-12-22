import ssh2 from 'ssh2';
import { describe, expect, it } from 'vitest';
import { ed25519KeyPair, type SshKeyPair } from './ssh-keys.ts';

const { utils } = ssh2;

/** The pair as ssh2 emits it when the public key starts with 0x00: one byte short. */
function truncated(pair: SshKeyPair): SshKeyPair {
  const [type = '', body = ''] = pair.public.split(' ');
  const blob = Buffer.from(body, 'base64').subarray(0, -1);
  blob.writeUInt32BE(31, 4 + type.length);
  return { private: pair.private, public: `${type} ${blob.toString('base64')}` };
}

describe('ed25519 test keys', () => {
  it('skips a pair that ssh2 cannot read back', () => {
    const good = utils.generateKeyPairSync('ed25519');
    const queue = [truncated(good), good];
    expect(ed25519KeyPair(() => queue.shift() ?? good)).toBe(good);
  });

  it('gives up when no pair can be read back', () => {
    const bad = truncated(utils.generateKeyPairSync('ed25519'));
    expect(() => ed25519KeyPair(() => bad)).toThrow(/no readable ed25519 key pair/);
  });

  // ssh2 gets about 1 pair in 256 wrong, so 2000 raw pairs all but surely hold a bad one.
  it('returns only readable pairs from the real generator', () => {
    let unreadable = 0;
    for (let i = 0; i < 2000; i += 1) {
      const pair = ed25519KeyPair();
      if (utils.parseKey(pair.public) instanceof Error) unreadable += 1;
      else if (utils.parseKey(pair.private) instanceof Error) unreadable += 1;
    }
    expect(unreadable).toBe(0);
  }, 30_000);
});
