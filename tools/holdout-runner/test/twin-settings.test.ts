import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildBundleArchive } from '@spur/domain';
import { describe, expect, it, onTestFinished } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { parseTargetConfig } from '../src/aws/config.ts';
import { secretFrom } from '../src/aws/secrets.ts';
import { awsTwinValues } from '../src/aws/target.ts';
import { replaceTokens } from '../src/bindings.ts';
import { localTwinValues } from '../src/local/twin-defaults.ts';
import { hostKeyFingerprint } from '../src/local/twins/sftp.ts';
import { loadScenario, UsageError } from '../src/manifest.ts';
import { checkoutRoot } from '../src/paths.ts';
import { createScrubber } from '../src/report.ts';
import { SetupError } from '../src/target.ts';
import { tempRoot, v2, writeScenario } from './helpers.ts';

// WP-608f: twin settings in the target config, secret references, the CR-065 section 1 tokens
// and their load rules, the report scrubber and the local twin values (Q-886).

const BASE = {
  apiUrl: 'https://api.staging.example.test/graphql',
  migrate: { functionName: 'spur-staging-migrate', region: 'eu-west-1' },
  runnerEmail: 'holdout-runner@example.test',
};
const config = (twins: Record<string, unknown>) => JSON.stringify({ ...BASE, twins });
const usage = (text: string): string => {
  try {
    parseTargetConfig(text);
  } catch (error) {
    expect(error).toBeInstanceOf(UsageError);
    return (error as Error).message;
  }
  throw new Error('accepted');
};

/** A folder outside the checkout and outside any scenario root, removed after the test. */
async function outside(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'spur-holdout-secret-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe('WP-608f target config twin section (CR-065 section 5)', () => {
  it('WP-608f deliverable 1 twin entries take host, port, runner address, user, a secret reference, host keys and a CA', () => {
    const parsed = parseTargetConfig(
      config({
        sftp: {
          host: 'sftp.twins.internal',
          port: 22,
          runnerHost: 'localhost',
          runnerPort: 2222,
          username: 'runner',
          password: { env: 'SPUR_TWIN_SFTP_PASSWORD' },
          hostKeys: ['SHA256:9PuOhIvr5IGXbGYxY9E8XP/VutZtzGFLqYZA6Qk92aM'],
        },
        ftps: { host: 'ftp.twins.internal', password: { file: '/run/secrets/ftp' } },
        mailbox: { imaps: 'localhost:3993', host: 'mail.twins.internal', pop3Port: 995 },
      }),
    );
    expect(parsed.twins.sftp).toMatchObject({
      runnerPort: 2222,
      password: { env: 'SPUR_TWIN_SFTP_PASSWORD' },
    });
    expect(parsed.twins.ftps?.password).toEqual({ file: '/run/secrets/ftp' });
  });

  it('WP-608f AC2 REQ-SEC-001 REQ-CH-004 a literal password, an unknown secret-named key, a relative secret file and a production host exit 2 naming the field only', () => {
    const literal = usage(config({ sftp: { password: 'Hunter2-literal' } }));
    expect(literal).toContain('twins.sftp.password');
    expect(literal).not.toContain('Hunter2-literal');
    const named = usage(config({ ftp: { privateKey: 'KEY-VALUE-123' } }));
    expect(named).toContain('twins.ftp: privateKey not allowed');
    expect(named).not.toContain('KEY-VALUE-123');
    const relative = usage(config({ ftp: { password: { file: 'secrets/ftp.txt' } } }));
    expect(relative).toContain('twins.ftp.password');
    expect(relative).not.toContain('secrets/ftp.txt');
    expect(usage(config({ sftp: { host: 'sftp.spur-prod.example.com' } }))).toContain(
      'twins.sftp.host: names a production host',
    );
    expect(
      usage(
        config({
          smtp: { apiUrl: 'https://mail.example.test', runnerHost: 'spur-production-mail' },
        }),
      ),
    ).toContain('twins.smtp.runnerHost: names a production host');
  });

  it('WP-608f deliverable 2 an env reference and a file reference resolve; a trailing newline is dropped', async () => {
    const dir = await outside();
    await writeFile(join(dir, 'pw'), 'file-secret-value\n');
    const root = await tempRoot();
    const fromEnv = secretFrom(
      'twins.sftp.password',
      { env: 'B608F_PW' },
      { B608F_PW: 'env-secret-value' },
    );
    expect(fromEnv.problem(root)).toBeUndefined();
    expect(await fromEnv.resolve(root)).toBe('env-secret-value');
    const fromFile = secretFrom('twins.ftp.password', { file: join(dir, 'pw') }, {});
    expect(fromFile.problem(root)).toBeUndefined();
    expect(await fromFile.resolve(root)).toBe('file-secret-value');
  });

  it('WP-608f AC2 an unset variable, a file inside the checkout or the scenario root, a folder and a file over 64 KiB fail naming the field, never the value', async () => {
    const root = await tempRoot();
    const failure = async (field: string, ref: { env: string } | { file: string }, env = {}) => {
      const secret = secretFrom(field, ref, env);
      const problem = secret.problem(root);
      const error = await secret.resolve(root).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(SetupError);
      expect((error as Error).message).toBe(problem);
      return problem ?? '';
    };
    expect(await failure('twins.sftp.password', { env: 'B608F_UNSET' })).toBe(
      'twins.sftp.password: the variable B608F_UNSET is not set',
    );
    expect(await failure('twins.sftp.password', { env: 'B608F_EMPTY' }, { B608F_EMPTY: '' })).toBe(
      'twins.sftp.password: the variable B608F_EMPTY is not set',
    );
    const inCheckout = join(checkoutRoot(), 'package.json');
    expect(await failure('twins.ftp.password', { file: inCheckout })).toBe(
      "twins.ftp.password: the file is inside the runner's checkout",
    );
    await mkdir(join(root, 'sets'), { recursive: true });
    await writeFile(join(root, 'sets', 'pw'), 'root-secret-value');
    const inRoot = await failure('twins.ftp.password', { file: join(root, 'sets', 'pw') });
    expect(inRoot).toBe('twins.ftp.password: the file is inside the scenario root');
    const dir = await outside();
    expect(await failure('twins.ftp.password', { file: dir })).toBe(
      'twins.ftp.password: the file is not a regular file',
    );
    await writeFile(join(dir, 'big'), 'x'.repeat(64 * 1024 + 1));
    expect(await failure('twins.ftp.password', { file: join(dir, 'big') })).toBe(
      'twins.ftp.password: the file is larger than 64 KiB',
    );
    expect(await failure('twins.ftp.password', { file: join(dir, 'missing') })).toBe(
      'twins.ftp.password: the file cannot be read',
    );
  });

  it('WP-608f deliverable 6 the scrubber replaces every registered value with (secret)', () => {
    const scrubber = createScrubber();
    scrubber.add('Sup3r-secret');
    scrubber.add('spur_abcdef0123');
    scrubber.add('');
    expect(scrubber.scrub('a Sup3r-secret b spur_abcdef0123 c Sup3r-secret')).toBe(
      'a (secret) b (secret) c (secret)',
    );
  });
});

/** A WP-522 bundle archive with these channels. */
function bundleWith(channels: { code: string; type: string }[]): Uint8Array {
  const none = { partners: [], partnerGroups: [], envelopeProfiles: [], routes: [], rules: [] };
  return buildBundleArchive(
    {
      ...none,
      grammars: [],
      mappings: [],
      codeLists: [],
      channels: channels.map((c) => ({ ...c, name: c.code, direction: 'in', settings: {} })),
    },
    {
      bundleId: '0190a8f0-0000-7000-8000-000000000002',
      sourceTenant: 't',
      sourceEnv: 'dev',
      exportedAt: '2026-12-27T00:00:00.000Z',
      scope: 'all',
    },
  ).bytes;
}

async function loadError(over: Record<string, unknown>, type = 'sftp'): Promise<string> {
  const root = await tempRoot();
  const folder = await writeScenario(root, 'tok', over);
  await writeFile(join(folder, 'bundle.zip'), bundleWith([{ code: 'in', type }]));
  const error = await loadScenario(folder, 'A').then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(UsageError);
  return (error as Error).message;
}

describe('WP-608f twin tokens (CR-065 section 1)', () => {
  it('WP-608f AC4 {twin.password} in settings, a secrets value mixing text and a token, {twin.hostKeys} in a longer string, a token on an excluded type and a token in format 1 secrets exit 2 naming the path and rule', async () => {
    expect(
      await loadError(v2({ channels: { in: { settings: { inboundPath: '/{twin.password}' } } } })),
    ).toBe(
      'Scenario tok: invalid manifest (channels.in.settings.inboundPath: {twin.password} is allowed in secrets only)',
    );
    expect(await loadError(v2({ secrets: { in: { password: 'x-{twin.password}' } } }))).toBe(
      // WP-608i deliverable 3: the rule names the forms CR-065 Amendment 1 allows.
      'Scenario tok: invalid manifest (secrets.in.password: a secrets value may be exactly {twin.password}, {twin.user} as username, or {twin.accessKeyId} or {twin.secretAccessKey} as the field of the same name, and nothing else)',
    );
    expect(
      await loadError(
        v2({ channels: { in: { settings: { hostKeys: 'SHA256:{twin.hostKeys}' } } } }),
      ),
    ).toBe(
      'Scenario tok: invalid manifest (channels.in.settings.hostKeys: {twin.hostKeys} must be the whole value of hostKeys)',
    );
    expect(
      await loadError(v2({ channels: { in: { settings: { host: '{twin.host}' } } } }), 'localdir'),
    ).toBe(
      'Scenario tok: invalid manifest (channels.in: {twin.host} not available for type localdir)',
    );
    expect(
      await loadError(v2({ secrets: { in: { password: '{twin.password}' } } }), 'localdir'),
    ).toBe(
      'Scenario tok: invalid manifest (secrets.in: {twin.password} not available for type localdir)',
    );
    expect(await loadError({ secrets: { in: { password: '{twin.password}' } } })).toBe(
      'Scenario tok: invalid manifest (secrets.in.password: unknown token)',
    );
  });

  it('WP-608f deliverable 3 the new tokens load on their types; {twin.hostKeys} becomes a list and a secret token is replaced whole', async () => {
    const root = await tempRoot();
    const folder = await writeScenario(
      root,
      'tok',
      v2({
        secrets: { in: { password: '{twin.password}' } },
        channels: {
          in: {
            settings: {
              host: '{twin.host}',
              port: '{twin.port}',
              username: '{twin.user}',
              hostKeys: '{twin.hostKeys}',
              inboundPath: '/upload/{scenario}',
            },
          },
        },
      }),
    );
    await writeFile(join(folder, 'bundle.zip'), bundleWith([{ code: 'in', type: 'sftp' }]));
    await expect(loadScenario(folder, 'A')).resolves.toMatchObject({ name: 'tok' });
    const values = {
      '{twin.hostKeys}': ['SHA256:a', 'SHA256:b'],
      '{twin.port}': 22,
      '{twin.password}': 'pw',
    };
    expect(replaceTokens({ hostKeys: '{twin.hostKeys}', port: '{twin.port}' }, values)).toEqual({
      hostKeys: ['SHA256:a', 'SHA256:b'],
      port: 22,
    });
    expect(replaceTokens({ password: '{twin.password}' }, values)).toEqual({ password: 'pw' });
  });

  it('WP-608f Q-886 the local twin values are those of docker/compose.yaml, its dev-only host keys and mail CA', () => {
    const repo = checkoutRoot();
    const compose = readFileSync(join(repo, 'docker', 'compose.yaml'), 'utf8');
    const services = (parseYaml(compose) as { services: Record<string, unknown> }).services;
    const text = JSON.stringify(services);
    const def = (name: string) => new RegExp(`\\$\\{${name}:-([^}]+)\\}`).exec(text)?.[1];
    const values = localTwinValues({});
    expect(values.sftp?.user).toBe(def('SPUR_SFTP_USER'));
    expect(values.ftp?.user).toBe(def('SPUR_FTP_USER'));
    expect(values.ftps?.user).toBe(def('SPUR_FTP_USER'));
    expect(values.imap?.user).toBe(def('SPUR_GREENMAIL_USER'));
    expect(values.pop3?.user).toBe(def('SPUR_GREENMAIL_USER'));
    const prints = ['ssh_host_ed25519_key.pub', 'ssh_host_rsa_key.pub'].map((f) => {
      const line = readFileSync(join(repo, 'docker', 'sftp', 'dev-only-host-keys', f), 'utf8');
      return `SHA256:${hostKeyFingerprint(Buffer.from(line.split(' ')[1] ?? '', 'base64'))}`;
    });
    expect([...(values.sftp?.hostKeys ?? [])].sort()).toEqual(prints.sort());
    const ca = readFileSync(join(repo, 'docker', 'mail-tls', 'dev-only-ca.pem'), 'utf8');
    for (const type of ['smtp', 'imap', 'pop3'] as const) expect(values[type]?.ca).toBe(ca);
    expect(values.ftps?.ca).toBeUndefined();
    // The passwords: the compose defaults, and the same variables override them.
    const root = '/nonexistent-root';
    return Promise.all([
      expect(values.sftp?.password?.resolve(root)).resolves.toBe(def('SPUR_SFTP_PASSWORD')),
      expect(values.ftp?.password?.resolve(root)).resolves.toBe(def('SPUR_FTP_PASSWORD')),
      expect(values.imap?.password?.resolve(root)).resolves.toBe(def('SPUR_GREENMAIL_PASSWORD')),
      // WP-608i deliverable 6: the s3 twin's keys, CR-065 Amendment 1.
      expect(values.s3?.accessKeyId?.resolve(root)).resolves.toBe(def('SPUR_AWS_ACCESS_KEY_ID')),
      expect(values.s3?.secretAccessKey?.resolve(root)).resolves.toBe(
        def('SPUR_AWS_SECRET_ACCESS_KEY'),
      ),
      expect(
        localTwinValues({ SPUR_SFTP_PASSWORD: 'other' }).sftp?.password?.resolve(root),
      ).resolves.toBe('other'),
    ]);
  });

  it('WP-608f Q-892 point 2 SPUR_HOLDOUT_FTPS_CA_FILE gives {twin.ca} of ftps only for a PEM certificate of at most 64 KiB', async () => {
    const dir = await outside();
    const ca = readFileSync(join(checkoutRoot(), 'docker', 'mail-tls', 'dev-only-ca.pem'), 'utf8');
    const good = join(dir, 'ftps-ca.pem');
    await writeFile(good, ca);
    expect(localTwinValues({ SPUR_HOLDOUT_FTPS_CA_FILE: good }).ftps?.ca).toBe(ca);
    const notPem = join(dir, 'not-pem.txt');
    await writeFile(notPem, 'not a certificate\n');
    expect(localTwinValues({ SPUR_HOLDOUT_FTPS_CA_FILE: notPem }).ftps?.ca).toBeUndefined();
    const big = join(dir, 'big.pem');
    const body = `${'A'.repeat(64)}\n`.repeat(1100);
    await writeFile(big, `-----BEGIN CERTIFICATE-----\n${body}-----END CERTIFICATE-----\n`);
    expect(localTwinValues({ SPUR_HOLDOUT_FTPS_CA_FILE: big }).ftps?.ca).toBeUndefined();
    expect(localTwinValues({ SPUR_HOLDOUT_FTPS_CA_FILE: dir }).ftps?.ca).toBeUndefined();
  });
});

describe('WP-608f twin values of the aws target config (Q-881, Q-892 point 1)', () => {
  it('WP-608f Q-892 point 1 imap takes the mailbox port and pop3 takes pop3Port; runnerHost and runnerPort stay apart from host and port', () => {
    const parsed = parseTargetConfig(
      config({
        sftp: { host: 'sftp.twin.example', port: 2222, runnerHost: '127.0.0.1', runnerPort: 3333 },
        mailbox: {
          imaps: 'greenmail.twin.example:8443',
          host: 'mail.twin.example',
          port: 3993,
          pop3Port: 3995,
        },
      }),
    );
    const values = awsTwinValues(parsed, {});
    expect(values.sftp).toMatchObject({
      host: 'sftp.twin.example',
      port: 2222,
      runnerHost: '127.0.0.1',
      runnerPort: 3333,
    });
    expect(values.imap).toMatchObject({ host: 'mail.twin.example', port: 3993 });
    expect(values.pop3).toMatchObject({ host: 'mail.twin.example', port: 3995 });
    // Without pop3Port, pop3 keeps the bundle's port (Q-520).
    const noPop3 = awsTwinValues(
      parseTargetConfig(config({ mailbox: { imaps: 'greenmail.twin.example:8443', port: 3993 } })),
      {},
    );
    expect(noPop3.pop3?.port).toBeUndefined();
    expect(noPop3.imap?.port).toBe(3993);
  });
});
