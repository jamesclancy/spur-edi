import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadStackConfig, parseEnvFile } from '../src/config.ts';

const dockerDir = join(import.meta.dirname, '../../../docker');

describe('config', () => {
  it('AC3 reads ports and dev-only credentials from docker/.env.example', () => {
    const config = loadStackConfig({ dockerDir, env: {} });
    expect(config.host).toBe('127.0.0.1');
    expect(config.ports.postgres).toBe(5432);
    expect(config.ports.ftp).toBe(2121);
    expect(config.postgres).toEqual({
      user: 'spur_app',
      password: 'dev-only-spur-app',
      database: 'spur',
    });
    expect(config.aws.accessKeyId).toBe('devonlyaccesskey');
  });

  it('G0 an env file and then the process environment override the defaults', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stack-health-'));
    const envFile = join(dir, 'test.env');
    writeFileSync(envFile, 'SPUR_POSTGRES_PORT=40001\nSPUR_S3_PORT="40002"\n');
    const config = loadStackConfig({
      dockerDir,
      envFile,
      env: { SPUR_S3_PORT: '40003', HOME: '/x', SPUR_SFTP_PORT: undefined },
    });
    expect(config.ports.postgres).toBe(40001);
    expect(config.ports.s3).toBe(40003);
    expect(config.ports.sftp).toBe(2222);
  });

  it('G0 rejects an invalid port', () => {
    expect(() => loadStackConfig({ dockerDir, env: { SPUR_SFTP_PORT: 'seventy' } })).toThrow();
    expect(() => loadStackConfig({ dockerDir: '/nonexistent', env: {} })).toThrow();
  });

  it('parses dotenv lines, comments and quotes', () => {
    expect(parseEnvFile('# c\n\nA=1\nB = \'two words\'\nC="x"\nnoequals\n=bad\n')).toEqual({
      A: '1',
      B: 'two words',
      C: 'x',
    });
  });
});
