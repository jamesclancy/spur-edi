import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import SftpClient from 'ssh2-sftp-client';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { parseLoadOptions } from '../src/config.ts';
import { runLoad } from '../src/run.ts';
import { folderTarget } from '../src/targets/folder.ts';
import { sftpTarget } from '../src/targets/sftp.ts';

const deps = { now: () => performance.now(), sleep: (ms: number) => sleep(ms) };
const dirs: string[] = [];
let container: StartedTestContainer | undefined;

afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
  await container?.stop();
});

describe('load generator against the twins (AC8, NFR-02 local)', () => {
  it('AC8 sends 50 files per second for 60 seconds to the folder twin within 10% of target', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'spur-load-int-'));
    dirs.push(dir);
    const o = parseLoadOptions({
      channel: 'folder',
      folder: dir,
      rate: 50,
      duration: 60,
      partners: 25,
    });
    const report = await runLoad(o, { ...deps, target: await folderTarget(dir) });
    expect(report).toMatchObject({ filesPlanned: 3000, filesSent: 3000, errors: 0 });
    expect(Math.abs(report.achievedRate - 50) / 50).toBeLessThanOrEqual(0.1);
    expect(report.latencyMs.p99).toBeGreaterThan(0);
    const files = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isFile());
    expect(files).toHaveLength(3000);
  });

  it('AC8 sends through the SFTP twin from docker/compose.yaml with pinned host keys', async () => {
    const compose = parse(
      readFileSync(join(import.meta.dirname, '../../../docker/compose.yaml'), 'utf8'),
    ) as {
      services: { sftp: { image: string } };
    };
    container = await new GenericContainer(compose.services.sftp.image)
      .withCommand(['spur:test-only-sftp-password:1001::upload'])
      .withExposedPorts(22)
      .withWaitStrategy(Wait.forLogMessage(/Server listening on/))
      .start();
    const port = container.getMappedPort(22);
    const host = container.getHost();
    const prints = await container.exec([
      'sh',
      '-c',
      'for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$f"; done',
    ]);
    const hostKeys = [...prints.output.matchAll(/SHA256:[A-Za-z0-9+/]{43}/g)].map((m) => m[0]);
    expect(hostKeys.length).toBeGreaterThan(0);
    const o = parseLoadOptions({
      channel: 'sftp',
      sftpHost: host,
      sftpPort: String(port),
      sftpPassword: 'test-only-sftp-password',
      sftpDir: 'upload/load',
      sftpSessions: '2',
      sftpHostKeys: hostKeys.join(','),
      rate: 10,
      duration: 2,
    });
    const options = {
      host: o.sftpHost,
      port: o.sftpPort,
      username: o.sftpUser,
      password: o.sftpPassword,
      dir: o.sftpDir,
      sessions: o.sftpSessions,
    };
    // A fingerprint that is not the twin's is refused; the twin's own fingerprints connect.
    const wrong = createHash('sha256').update('not the twin key').digest('base64');
    await expect(sftpTarget({ ...options, hostKeys: [wrong] })).rejects.toThrow(
      /^SFTP connection failed$/,
    );
    const target = await sftpTarget({ ...options, hostKeys: o.sftpHostKeys });
    const report = await runLoad(o, { ...deps, target });
    await target.close();
    expect(report).toMatchObject({ filesSent: 20, errors: 0 });
    const client = new SftpClient();
    await client.connect({ host, port, username: 'spur', password: 'test-only-sftp-password' });
    const names = (await client.list('upload/load')).map((e) => e.name);
    await client.end();
    expect(names.filter((n) => n.endsWith('.edi') && !n.startsWith('.'))).toHaveLength(20);
  });
});
