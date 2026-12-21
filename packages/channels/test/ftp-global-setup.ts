import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import type { TestProject } from 'vitest/node';
import { parse } from 'yaml';

declare module 'vitest' {
  export interface ProvidedContext {
    ftpTwin: {
      containerId: string;
      host: string;
      port: number;
      username: string;
      password: string;
      /** The twin's dev-only self-signed certificate, PEM. */
      certificatePem: string;
      home: string;
    };
  }
}

const composeFile = fileURLToPath(new URL('../../../docker/compose.yaml', import.meta.url));
const PASSIVE_PORT_COUNT = 10;
const HOME = '/home/ftpusers/spur';

/** The pure-ftpd image pinned in docker/compose.yaml (WP-002). */
export function composeFtpImage(): string {
  const compose = parse(readFileSync(composeFile, 'utf8')) as {
    services?: Record<string, { image?: unknown } | undefined>;
  };
  const image = compose.services?.ftp?.image;
  if (typeof image !== 'string') throw new Error('docker/compose.yaml has no ftp image');
  return image;
}

const isFree = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '0.0.0.0', () => server.close(() => resolve(true)));
  });

/**
 * A random run of free host ports for passive mode. pure-ftpd announces its own port numbers
 * in EPSV and PASV replies, so the passive ports map one to one; the range is picked at random
 * on every run, never fixed, because other builders run at the same time.
 */
async function freePortRange(count: number): Promise<number> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const base = 20_000 + Math.floor(Math.random() * 40_000);
    let free = true;
    for (let p = base; p < base + count && free; p++) free = await isFree(p);
    if (free) return base;
  }
  throw new Error('No free passive port range');
}

/** Waits until the control port answers with a 220 greeting. */
async function waitForGreeting(host: string, port: number): Promise<void> {
  for (let attempt = 0; attempt < 120; attempt++) {
    const ok = await new Promise<boolean>((resolve) => {
      const socket = connect(port, host);
      socket.setTimeout(2_000);
      socket.once('data', (data) => {
        socket.destroy();
        resolve(data.toString().startsWith('220'));
      });
      socket.once('error', () => resolve(false));
      socket.once('timeout', () => {
        socket.destroy();
        resolve(false);
      });
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('pure-ftpd did not greet');
}

let container: StartedTestContainer | undefined;

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const base = await freePortRange(PASSIVE_PORT_COUNT);
  const passive = Array.from({ length: PASSIVE_PORT_COUNT }, (_, i) => base + i);
  const password = randomBytes(12).toString('hex');
  container = await new GenericContainer(composeFtpImage())
    // pure-ftpd exits at start without AUDIT_WRITE; Podman does not grant it by default (Q-017).
    .withAddedCapabilities('AUDIT_WRITE')
    .withEnvironment({
      PUBLICHOST: '127.0.0.1',
      FTP_USER_NAME: 'spur',
      FTP_USER_PASS: password,
      FTP_USER_HOME: HOME,
      FTP_PASSIVE_PORTS: `${base}:${base + PASSIVE_PORT_COUNT - 1}`,
      FTP_MAX_CLIENTS: '50',
      FTP_MAX_CONNECTIONS: '50',
      // As in docker/compose.yaml: plain FTP and explicit FTPS, dev-only self-signed cert.
      // -H skips the reverse DNS lookup of each client, which costs seconds per connection.
      ADDED_FLAGS: '--tls=1 -H',
      TLS_CN: 'localhost',
      TLS_ORG: 'spur-local-dev-only',
      TLS_C: 'US',
      TLS_USE_DSAPRAM: 'true',
    })
    .withExposedPorts(21, ...passive.map((p) => ({ container: p, host: p })))
    .withWaitStrategy(Wait.forLogMessage(/Starting Pure-FTPd/))
    .withStartupTimeout(180_000)
    .start();
  const host = container.getHost();
  const port = container.getMappedPort(21);
  await waitForGreeting(host, port);
  const pem = await container.exec(['cat', '/etc/ssl/private/pure-ftpd.pem']);
  const certificatePem = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----\n?/.exec(
    pem.output,
  )?.[0];
  if (certificatePem === undefined) throw new Error('pure-ftpd certificate not found');
  project.provide('ftpTwin', {
    containerId: container.getId(),
    host,
    port,
    username: 'spur',
    password,
    certificatePem,
    home: HOME,
  });
  return async () => {
    await container?.stop();
  };
}
