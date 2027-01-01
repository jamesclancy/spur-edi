// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the strings are Compose ${VAR:-default} syntax, not templates
import { createPrivateKey as createKey, X509Certificate } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import type { AddressInfo, Socket } from 'node:net';
import { join } from 'node:path';
import { createServer as createTlsServer, TLSSocket } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  GREENMAIL_MIN_STARTUP_TIMEOUT_MS,
  greenmailStartupProblems,
  MAIL_TLS_MOUNT,
  mailTlsProblems,
  parseComposeDocument,
} from '../src/compose-rules.ts';
import { loadStackConfig } from '../src/config.ts';
import {
  checkSmtpStartTls,
  greenmailProbe,
  mailpitProbe,
  readTlsBanner,
} from '../src/probes/mail-tls.ts';
import { type Fake, fakeTcp } from './fakes.ts';

const repoRoot = join(import.meta.dirname, '../../..');
const dockerDir = join(repoRoot, 'docker');
const tlsDir = join(dockerDir, 'mail-tls');
const readTls = (name: string): string => readFileSync(join(tlsDir, name), 'utf8');
const compose = parseComposeDocument(parse(readFileSync(join(dockerDir, 'compose.yaml'), 'utf8')));
const CA = readTls('dev-only-ca.pem');
const CERT = readTls('dev-only-server.pem');
const KEY = readTls('dev-only-server-key.pem');

const fakes: Fake[] = [];
const track = <T extends Fake>(fake: T): T => {
  fakes.push(fake);
  return fake;
};
afterEach(async () => {
  await Promise.all(fakes.splice(0).map((f) => f.close()));
});
const signal = (): AbortSignal => AbortSignal.timeout(5_000);

describe('mail twins in docker/compose.yaml (WP-406b)', () => {
  it('AC4 REQ-SEC-004 Mailpit requires STARTTLS and GreenMail publishes no plain IMAP or POP3 port', () => {
    expect(mailTlsProblems(compose)).toEqual([]);
  });

  it('AC4 flags plain ports, missing STARTTLS, insecure login and a non dev-only keystore', () => {
    const problems = mailTlsProblems(
      parseComposeDocument({
        services: {
          mailpit: {
            image: 'axllent/mailpit:1',
            environment: ['MP_SMTP_AUTH_ALLOW_INSECURE=true', 'MP_SMTP_TLS_CERT=/certs/a.pem'],
          },
          greenmail: {
            image: 'greenmail/standalone:1',
            environment: {
              GREENMAIL_OPTS:
                '-Dgreenmail.setup.test.imap -Dgreenmail.tls.keystore.file=/certs/store.p12',
            },
            ports: [
              '127.0.0.1:${SPUR_GREENMAIL_IMAP_PORT:-3143}:3143',
              {
                host_ip: '127.0.0.1',
                published: '${SPUR_GREENMAIL_POP3_PORT:-3110}',
                target: 3110,
              },
              '127.0.0.1:${SPUR_X_PORT:-3993}:3993/tcp',
            ],
            volumes: [MAIL_TLS_MOUNT],
          },
        },
      }),
    );
    expect(problems).toEqual([
      'mailpit: MP_SMTP_REQUIRE_STARTTLS is not "true"',
      'mailpit: MP_SMTP_TLS_CERT is not a dev-only file in /spur-mail-tls',
      'mailpit: MP_SMTP_TLS_KEY is not a dev-only file in /spur-mail-tls',
      'mailpit: MP_SMTP_AUTH_ALLOW_INSECURE allows a login without TLS',
      `mailpit: does not mount ${MAIL_TLS_MOUNT}`,
      'greenmail: publishes plain mail port 3143',
      'greenmail: publishes plain mail port 3110',
      'greenmail: does not publish 3993 from SPUR_GREENMAIL_IMAPS_PORT',
      'greenmail: does not publish 3995 from SPUR_GREENMAIL_POP3S_PORT',
      'greenmail: GREENMAIL_OPTS lacks -Dgreenmail.setup.test.imaps',
      'greenmail: GREENMAIL_OPTS lacks -Dgreenmail.setup.test.pop3s',
      'greenmail: keystore is not a dev-only file in /spur-mail-tls',
    ]);
    expect(mailTlsProblems(parseComposeDocument({ services: {} }))).toEqual([
      'mailpit: missing',
      'greenmail: missing',
    ]);
  });
});

describe('greenmail start-up in docker/compose.yaml (WP-853)', () => {
  const withOpts = (opts: string | undefined) =>
    parseComposeDocument({
      services: {
        greenmail: {
          image: 'greenmail/standalone:2.1.18',
          environment: opts === undefined ? {} : { GREENMAIL_OPTS: opts },
        },
      },
    });

  it('AC1 NFR-13 G0 greenmail waits at least 30 s for its servers to start', () => {
    expect(GREENMAIL_MIN_STARTUP_TIMEOUT_MS).toBe(30_000);
    expect(greenmailStartupProblems(compose)).toEqual([]);
  });

  it('AC2 flags a missing, a short and a non-numeric startup timeout', () => {
    const missing =
      'greenmail: GREENMAIL_OPTS lacks -Dgreenmail.startup.timeout (GreenMail waits 2 s)';
    expect(greenmailStartupProblems(withOpts(undefined))).toEqual([missing]);
    expect(greenmailStartupProblems(withOpts('-Dgreenmail.setup.test.imaps'))).toEqual([missing]);
    expect(greenmailStartupProblems(withOpts('-Dgreenmail.startup.timeout=2000'))).toEqual([
      'greenmail: -Dgreenmail.startup.timeout=2000 is under 30000 ms',
    ]);
    expect(greenmailStartupProblems(withOpts('-Dgreenmail.startup.timeout=30s'))).toEqual([
      'greenmail: -Dgreenmail.startup.timeout=30s is under 30000 ms',
    ]);
    expect(
      greenmailStartupProblems(
        withOpts('-Dgreenmail.setup.test.imaps\n-Dgreenmail.startup.timeout=45000'),
      ),
    ).toEqual([]);
    expect(greenmailStartupProblems(parseComposeDocument({ services: {} }))).toEqual([
      'greenmail: missing',
    ]);
  });
});

describe('docker/mail-tls dev-only material (WP-406b)', () => {
  it('AC5 every certificate, key and keystore carries dev-only in its path; the README says so', () => {
    const material = readdirSync(tlsDir).filter((n) => /\.(pem|p12|key|crt)$/.test(n));
    expect(material.sort()).toEqual([
      'dev-only-ca.pem',
      'dev-only-server-key.pem',
      'dev-only-server.p12',
      'dev-only-server.pem',
    ]);
    const readme = readTls('README.md');
    expect(readme).toMatch(/dev-only/);
    expect(readme).toMatch(/local twins only/i);
    expect(readme).toContain('generate-dev-only-certs.sh');
    for (const n of material) expect(readme).toContain(n);
  });

  it('AC5 the repository has no secret scanning configuration that would need an allowance', () => {
    // If one is added, it must allow exactly docker/mail-tls/dev-only-* (and the SFTP host keys).
    const github = readdirSync(join(repoRoot, '.github'));
    const root = readdirSync(repoRoot);
    expect(github.filter((n) => /secret[_-]?scanning/i.test(n))).toEqual([]);
    expect(root.filter((n) => /gitleaks|trufflehog|secretlint/i.test(n))).toEqual([]);
  });

  it('AC2 AC3 the server pair is signed by the dev-only CA for the twins, valid about 10 years', () => {
    const ca = new X509Certificate(CA);
    const server = new X509Certificate(CERT);
    expect(ca.ca).toBe(true);
    expect(server.ca).toBe(false);
    expect(server.verify(ca.publicKey)).toBe(true);
    expect(server.checkIssued(ca)).toBe(true);
    expect(server.subjectAltName?.split(', ').sort()).toEqual([
      'DNS:greenmail',
      'DNS:localhost',
      'DNS:mailpit',
      'IP Address:127.0.0.1',
    ]);
    for (const cert of [ca, server]) {
      expect(cert.subject).toContain('dev-only');
      const years = (Date.parse(cert.validTo) - Date.parse(cert.validFrom)) / (365 * 86_400_000);
      expect(years).toBeGreaterThan(9.9);
    }
    expect(server.checkPrivateKey(createKey(KEY))).toBe(true);
  });

  it('AC1 stack:health reads the new ports and the dev-only CA', () => {
    const config = loadStackConfig({ dockerDir, env: {} });
    expect(config.ports.smtp).toBe(1025);
    expect(config.ports.imaps).toBe(3993);
    expect(config.ports.pop3s).toBe(3995);
    expect(config.mailTlsCa).toBe(CA);
  });
});

/** A TLS server on a random port with the dev-only pair that greets with `banner`. */
async function fakeTlsGreeting(banner: string): Promise<Fake> {
  const sockets = new Set<Socket>();
  const server = createTlsServer({ key: KEY, cert: CERT }, (socket) => socket.end(banner));
  server.on('connection', (s: Socket) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  server.on('tlsClientError', () => undefined);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

/** A minimal SMTP server that offers STARTTLS (unless told not to) and upgrades with the pair. */
const fakeSmtp = (offerStartTls = true) =>
  fakeTcp((socket) => {
    socket.write('220 fake ESMTP ready\r\n');
    let buffer = '';
    const onData = (chunk: Buffer): void => {
      buffer += chunk.toString('latin1');
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (line.startsWith('EHLO')) {
          socket.write(
            offerStartTls
              ? '250-fake greets you\r\n250-STARTTLS\r\n250 SIZE 1000\r\n'
              : '250 fake\r\n',
          );
        } else if (line === 'STARTTLS') {
          socket.off('data', onData);
          socket.write('220 go ahead\r\n', () => {
            const tls = new TLSSocket(socket, { isServer: true, key: KEY, cert: CERT });
            tls.on('error', () => undefined);
          });
        }
      }
    };
    socket.on('data', onData);
  });

describe('mail twin probes (WP-406b)', () => {
  it('AC1 REQ-SEC-004 the mailpit probe completes STARTTLS and verifies the dev-only CA', async () => {
    const fake = track(await fakeSmtp());
    await expect(mailpitProbe('127.0.0.1', fake.port, CA).check(signal())).resolves.toBeUndefined();
  });

  it('AC1 the mailpit probe fails when STARTTLS is not offered', async () => {
    const fake = track(await fakeSmtp(false));
    await expect(checkSmtpStartTls('127.0.0.1', fake.port, CA, signal())).rejects.toThrow(
      'SMTP server does not offer STARTTLS',
    );
  });

  it('AC1 the mailpit probe fails when the certificate is not signed by the given CA', async () => {
    const fake = track(await fakeSmtp());
    await expect(checkSmtpStartTls('127.0.0.1', fake.port, CERT, signal())).rejects.toThrow();
  });

  it('AC1 the greenmail probe reads IMAPS and POP3S greetings over verified TLS', async () => {
    const imaps = track(await fakeTlsGreeting('* OK IMAP4rev1 GreenMail ready\r\n'));
    const pop3s = track(await fakeTlsGreeting('+OK POP3 GreenMail ready\r\n'));
    const probe = greenmailProbe('127.0.0.1', { imaps: imaps.port, pop3s: pop3s.port }, CA);
    expect(probe.name).toBe('greenmail');
    await expect(probe.check(signal())).resolves.toBeUndefined();
  });

  it('AC1 the greenmail probe fails on a wrong greeting, an untrusted CA and a plain server', async () => {
    const imaps = track(await fakeTlsGreeting('* OK ready\r\n'));
    const wrong = track(await fakeTlsGreeting('-ERR no\r\n'));
    await expect(
      greenmailProbe('127.0.0.1', { imaps: imaps.port, pop3s: wrong.port }, CA).check(signal()),
    ).rejects.toThrow('unexpected POP3S banner: "-ERR no"');
    await expect(readTlsBanner('127.0.0.1', imaps.port, CERT, signal())).rejects.toThrow();
    const plain = track(await fakeTcp((s) => s.write('* OK plain\r\n')));
    await expect(readTlsBanner('127.0.0.1', plain.port, CA, signal())).rejects.toThrow();
  });

  it('AC1 a silent TLS server is abandoned when the signal fires', async () => {
    const silent = track(await fakeTcp(() => undefined));
    await expect(
      readTlsBanner('127.0.0.1', silent.port, CA, AbortSignal.timeout(50)),
    ).rejects.toThrow('aborted');
  });
});
