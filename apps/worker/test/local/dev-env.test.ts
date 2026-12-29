import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { devEnvironment, parseEnvFile } from '../../src/local/dev-env.ts';

async function checkout(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'spur-dev-env-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'docker'));
  for (const [name, text] of Object.entries(files))
    await writeFile(join(root, 'docker', name), text);
  return root;
}

describe('devEnvironment (WP-310, REQ-CON-010)', () => {
  it('REQ-CON-010 pnpm dev runs on the local set with the compose ports and credentials', async () => {
    const root = await checkout({
      '.env.example': 'SPUR_POSTGRES_PORT=5432\nSPUR_DB_APP_PASSWORD=dev-only\nSPUR_S3_PORT=7070\n',
      '.env': '# override\nSPUR_S3_PORT="7171"\n',
    });
    const env = devEnvironment('full', root, { PATH: '/bin', SPUR_RUNTIME: 'aws' });
    expect(env).toMatchObject({
      PATH: '/bin',
      SPUR_RUNTIME: 'local',
      SPUR_DATABASE_URL: 'postgres://spur_app:dev-only@127.0.0.1:5432/spur',
      SPUR_S3_ENDPOINT: 'http://127.0.0.1:7171',
      SPUR_SQS_ENDPOINT: 'http://127.0.0.1:9324',
      SPUR_DEMO_DIR: join(root, '.data', 'demo'),
      SPUR_BLOB_DIR: join(root, '.data', 'blobs'),
      SPUR_SMTP_HOST: 'localhost',
      SPUR_SMTP_PORT: '1025',
      SPUR_SMTP_CA_FILE: join(root, 'docker', 'mail-tls', 'dev-only-ca.pem'),
    });
  });

  it('section 4 pnpm dev:lite runs on memory adapters, and the shell overrides derived values', async () => {
    const root = await checkout({});
    const env = devEnvironment('lite', root, { SPUR_DATABASE_URL: 'postgres://x@y/z' });
    expect(env.SPUR_RUNTIME).toBe('memory');
    expect(env.SPUR_DATABASE_URL).toBe('postgres://x@y/z');
    expect(env.SPUR_SMTP_HOST).toBeUndefined();
  });

  it('WP-310b the AS2 stub root is the checkout docker/as2-stub, read against docker/ as Compose does', async () => {
    const root = await checkout({});
    expect(devEnvironment('full', root, {}).SPUR_AS2_STUB_DIR).toBe(
      join(root, 'docker', 'as2-stub'),
    );
    expect(devEnvironment('lite', root, { SPUR_AS2_STUB_DIR: './stub' }).SPUR_AS2_STUB_DIR).toBe(
      join(root, 'docker', 'stub'),
    );
    expect(devEnvironment('lite', root, { SPUR_AS2_STUB_DIR: '/srv/stub' }).SPUR_AS2_STUB_DIR).toBe(
      '/srv/stub',
    );
  });

  it('WP-310 env files read as Compose reads them', () => {
    expect(parseEnvFile("A=1\n# B=2\n\nC='three'\n=x\nD = 4 \n")).toEqual({
      A: '1',
      C: 'three',
      D: '4',
    });
  });
});
