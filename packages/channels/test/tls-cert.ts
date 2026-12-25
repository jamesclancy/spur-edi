import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface TestCertificate {
  /** PEM certificate, self-signed. */
  cert: string;
  /** PEM private key. Generated per test run, never committed. */
  key: string;
}

const cache = new Map<string, TestCertificate>();

/** A throwaway self-signed certificate made with the openssl command line tool. */
export function testCertificate(): TestCertificate {
  return certificateFor('localhost', 'DNS:localhost,IP:127.0.0.1');
}

/**
 * A throwaway self-signed certificate for the given subject alternative names, such as
 * `DNS:partner.test` or `IP:127.0.0.1` only (WP-414: certificate checked against the name).
 */
export function certificateFor(commonName: string, subjectAltName: string): TestCertificate {
  const key = `${commonName}|${subjectAltName}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const dir = mkdtempSync(join(tmpdir(), 'spur-mail-cert-'));
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-days',
        '2',
        '-subj',
        `/CN=${commonName}`,
        '-addext',
        `subjectAltName=${subjectAltName}`,
        '-keyout',
        join(dir, 'key.pem'),
        '-out',
        join(dir, 'cert.pem'),
      ],
      { stdio: 'ignore' },
    );
    const made = {
      cert: readFileSync(join(dir, 'cert.pem'), 'utf8'),
      key: readFileSync(join(dir, 'key.pem'), 'utf8'),
    };
    cache.set(key, made);
    return made;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
