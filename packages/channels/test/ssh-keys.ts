import ssh2 from 'ssh2';

const { utils } = ssh2;

export type SshKeyPair = ReturnType<typeof utils.generateKeyPairSync>;

const ATTEMPTS = 10;

/**
 * An ed25519 pair that ssh2 can read back. ssh2 1.17.0 strips every leading zero byte from
 * the public key, not only the DER padding byte, so about 1 generated pair in 256 is a byte
 * short and fails to parse. Use this instead of `utils.generateKeyPairSync('ed25519')`.
 */
export function ed25519KeyPair(
  generate: () => SshKeyPair = () => utils.generateKeyPairSync('ed25519'),
): SshKeyPair {
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const pair = generate();
    const unreadable = [pair.public, pair.private].some((k) => utils.parseKey(k) instanceof Error);
    if (!unreadable) return pair;
  }
  throw new Error(`ssh2 produced no readable ed25519 key pair in ${ATTEMPTS} attempts`);
}
