import { describe, expect, it } from 'vitest';
import {
  type ComposeRunner,
  DIAGNOSTIC_TIMEOUT_MS,
  redactSecrets,
  stackState,
} from './diagnostics.ts';

describe('redactSecrets', () => {
  it.each([
    [
      'sftp-1  | [/entrypoint] Parsing user data: "spur:dev-only-sftp:1001::upload"',
      'sftp-1  | [/entrypoint] Parsing user data: "spur:***"',
    ],
    ['sftp  "spur:dev-only-sftp:…"  running', 'sftp  "spur:***"  running'],
    ['ftp-1  | user spur:dev-only-ftp', 'ftp-1  | user spur:***'],
    [
      'greenmail-1  | -Dgreenmail.tls.keystore.password=dev-only-greenmail-keystore',
      'greenmail-1  | -Dgreenmail.tls.keystore.password=***',
    ],
    ['ftp-1  | Password: hunter2', 'ftp-1  | Password: ***'],
    ['FTP_USER_PASS=dev-only-ftp POSTGRES_PASSWORD=x', 'FTP_USER_PASS=*** POSTGRES_PASSWORD=***'],
    ['AWS_SECRET_ACCESS_KEY=abc api_key: k', 'AWS_SECRET_ACCESS_KEY=*** api_key: ***'],
    ['{"password":"hunter2","token":"t"}', '{"password":"***","token":"***"}'],
    [
      'postgres://spur_app:dev-only-spur-app@127.0.0.1:5432/spur',
      'postgres://spur_app:***@127.0.0.1:5432/spur',
    ],
  ])('redacts %j', (line, redacted) => {
    expect(redactSecrets(line)).toBe(redacted);
  });

  it.each([
    'ftp-1  | Password: ',
    'greenmail-1  | users ***:***@spur.local, keystore password=***',
    'FATAL:  password authentication failed for user "spur_app"',
    'listening on 127.0.0.1:3143 and localhost:993 at 13:33:00.123',
    '\tat com.icegreen.greenmail.Managers.start(Managers.java:123)',
    'java.net.ConnectException: Connection refused',
    '[2026-12-29T13:33:00,123][INFO ][o.o.n.Node] started on http://localhost:9200',
    'greenmail\texited\t\t137',
  ])('keeps %j', (line) => {
    expect(redactSecrets(line)).toBe(line);
  });

  it('never carries an empty value over to the next line', () => {
    expect(redactSecrets('Password:\nnext line')).toBe('Password:\nnext line');
  });
});

describe('stackState', () => {
  const unhealthy = 'unhealthy: greenmail, sftp\n';

  it('runs nothing when stack:health named no unhealthy service', async () => {
    const calls: string[][] = [];
    const out = await stackState('', async (args) => {
      calls.push(args);
      return { stdout: '', stderr: '' };
    });
    expect(out).toBe('');
    expect(calls).toEqual([]);
  });

  it('bounds every compose call, leaves out the Command column and redacts the logs', async () => {
    const calls: { args: string[]; timeout: number; killSignal: string }[] = [];
    const compose: ComposeRunner = async (args, options) => {
      calls.push({ args, ...options });
      return args[0] === 'ps'
        ? { stdout: 'greenmail\texited\t\t137\nsftp\trunning\thealthy\t0\n', stderr: '' }
        : {
            stdout: 'sftp-1  | Parsing user data: "spur:dev-only-sftp:1001::upload"\n',
            stderr: '',
          };
    };
    const out = await stackState(unhealthy, compose);
    expect(calls).toEqual([
      {
        args: ['ps', '--all', '--format', '{{.Service}}\t{{.State}}\t{{.Health}}\t{{.ExitCode}}'],
        timeout: DIAGNOSTIC_TIMEOUT_MS,
        killSignal: 'SIGKILL',
      },
      {
        args: ['logs', '--no-color', '--tail', '50', 'greenmail', 'sftp'],
        timeout: DIAGNOSTIC_TIMEOUT_MS,
        killSignal: 'SIGKILL',
      },
    ]);
    expect(DIAGNOSTIC_TIMEOUT_MS).toBeLessThanOrEqual(30_000);
    expect(out).toContain('greenmail\texited\t\t137');
    expect(out).toContain('Parsing user data: "spur:***"');
    expect(out).not.toContain('dev-only-sftp');
  });

  it('reports a timed out or failed call as unavailable instead of throwing', async () => {
    const compose: ComposeRunner = async (args) => {
      if (args[0] === 'ps') {
        throw Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGKILL' });
      }
      throw new Error('Command failed: docker compose logs\nPassword: hunter2');
    };
    const out = await stackState(unhealthy, compose);
    expect(out).toContain(
      `diagnostics unavailable: timed out after ${DIAGNOSTIC_TIMEOUT_MS / 1000}s (SIGKILL)`,
    );
    expect(out).toContain('diagnostics unavailable: Command failed: docker compose logs');
    expect(out).not.toContain('hunter2');
  });
});
