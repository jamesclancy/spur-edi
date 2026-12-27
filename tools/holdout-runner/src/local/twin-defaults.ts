import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pem } from '../aws/config.ts';
import type { TwinSecret, TwinValues } from '../bindings.ts';
import { checkoutRoot } from '../paths.ts';

// The values of the CR-065 twin tokens on `--target local` (Q-886): the compose stack's, from the
// same variables with the same dev-only defaults as docker/compose.yaml, the fingerprints of
// docker/sftp/dev-only-host-keys and the CA of docker/mail-tls. A test compares them with the
// compose file. Host and port stay the bundle's (Q-520), as they were before CR-065. The values
// are dev-only and public, but they are never printed either.

/** SHA-256 fingerprints of docker/sftp/dev-only-host-keys (ed25519, rsa). */
const SFTP_HOST_KEYS = [
  'SHA256:9PuOhIvr5IGXbGYxY9E8XP/VutZtzGFLqYZA6Qk92aM',
  'SHA256:8+7qk74VP1xHloyv4L2VCT/01PQarlqr8Ye0PKAl3Hw',
];

const literal = (value: string): TwinSecret => ({
  problem: () => undefined,
  resolve: async () => value,
});

const readText = (path: string): string | undefined => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
};

/** A PEM certificate of at most 64 KiB, or no value (the token then has none on local). */
const readPem = (path: string): string | undefined => {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > 65_536) return undefined;
  } catch {
    return undefined;
  }
  const parsed = pem.safeParse(readText(path));
  return parsed.success ? parsed.data : undefined;
};

/** The twin values per channel type of the compose stack, with `env` over the defaults. */
export function localTwinValues(
  env: Readonly<Record<string, string | undefined>>,
  checkout?: string,
): Record<string, TwinValues> {
  const v = (name: string, fallback: string) => env[name] || fallback;
  const mailCa = readText(
    join(checkout ?? checkoutRoot(), 'docker', 'mail-tls', 'dev-only-ca.pem'),
  );
  // Q-892 point 2: the compose FTP twin makes its own certificate at start, so `{twin.ca}` of
  // an ftps channel has a value only when SPUR_HOLDOUT_FTPS_CA_FILE names its PEM file.
  const ftpsCa = env.SPUR_HOLDOUT_FTPS_CA_FILE ? readPem(env.SPUR_HOLDOUT_FTPS_CA_FILE) : undefined;
  const ftp: TwinValues = {
    user: v('SPUR_FTP_USER', 'spur'),
    password: literal(v('SPUR_FTP_PASSWORD', 'dev-only-ftp')),
  };
  const mailbox: TwinValues = {
    user: v('SPUR_GREENMAIL_USER', 'spur'),
    password: literal(v('SPUR_GREENMAIL_PASSWORD', 'dev-only-greenmail')),
    ca: mailCa,
  };
  return {
    sftp: {
      user: v('SPUR_SFTP_USER', 'spur'),
      password: literal(v('SPUR_SFTP_PASSWORD', 'dev-only-sftp')),
      hostKeys: SFTP_HOST_KEYS,
    },
    ftp,
    ftps: { ...ftp, ca: ftpsCa },
    // Mailpit takes any login, so the compose stack has no smtp account.
    smtp: { ca: mailCa },
    imap: mailbox,
    pop3: mailbox,
    // CR-065 Amendment 1: the local S3 server's test credentials, which every local `s3` channel
    // reaches; bucket and region stay the bundle's (WP-608g).
    s3: {
      accessKeyId: literal(v('SPUR_AWS_ACCESS_KEY_ID', 'devonlyaccesskey')),
      secretAccessKey: literal(v('SPUR_AWS_SECRET_ACCESS_KEY', 'dev-only-secret-key')),
    },
  };
}
