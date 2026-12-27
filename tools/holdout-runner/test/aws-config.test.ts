import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadTargetConfig, parseTargetConfig } from '../src/aws/config.ts';
import { awsTwinDrivers } from '../src/aws/target.ts';
import { UsageError } from '../src/manifest.ts';
import { tempRoot } from './helpers.ts';

// WP-608d deliverable 1: the `--target-config` file of the `aws` target, YAML or JSON, checked
// with Zod. It names endpoints only; keys come from the environment and create-tenant.

const YAML = `# staging, for the G6 run
apiUrl: https://api.staging.example.test/graphql
migrate:
  functionName: spur-staging-migrate
  region: eu-west-1
runnerEmail: holdout-runner@example.test
twins:
  sftp: {}
  ftp: {}
  http:
    url: https://twins.staging.example.test
  smtp:
    apiUrl: https://mailpit.staging.example.test
  mailbox:
    imaps: mail.staging.example.test:993
`;

const valid = {
  apiUrl: 'http://127.0.0.1:4000/graphql',
  migrate: { functionName: 'spur-staging-migrate', region: 'eu-west-1' },
  runnerEmail: 'runner@example.test',
  twins: { ftp: {} },
};

/** The usage error a config gives, or undefined when it parses. */
function problem(config: unknown): string | undefined {
  try {
    parseTargetConfig(JSON.stringify(config));
    return undefined;
  } catch (error) {
    expect(error).toBeInstanceOf(UsageError);
    return (error as Error).message;
  }
}

describe('WP-608d target config', () => {
  it('WP-608d deliverable 1 a YAML file and a JSON file give the same checked config', async () => {
    const root = await tempRoot();
    await writeFile(join(root, 'staging.yaml'), YAML);
    const yaml = await loadTargetConfig(join(root, 'staging.yaml'));
    expect(yaml).toMatchObject({
      apiUrl: 'https://api.staging.example.test/graphql',
      migrate: { functionName: 'spur-staging-migrate', region: 'eu-west-1' },
      runnerEmail: 'holdout-runner@example.test',
    });
    await writeFile(join(root, 'staging.json'), JSON.stringify(yaml));
    expect(await loadTargetConfig(join(root, 'staging.json'))).toEqual(yaml);
    // The twin kinds the config names, and those only, get drivers.
    expect(Object.keys(awsTwinDrivers(yaml)).sort()).toEqual([
      'ftp',
      'http-in',
      'http-out',
      'imap',
      'pop3',
      'sftp',
      'smtp',
    ]);
    expect(Object.keys(awsTwinDrivers(parseTargetConfig(JSON.stringify(valid))))).toEqual(['ftp']);
  });

  it('WP-608d AC4 REQ-SEC-001 a missing file, bad syntax, missing fields and any secret field are refused, naming fields, never values', async () => {
    const root = await tempRoot();
    await expect(loadTargetConfig(join(root, 'none.yaml'))).rejects.toThrow(
      'The target config file cannot be read',
    );
    await writeFile(join(root, 'bad.yaml'), 'apiUrl: [unclosed');
    await expect(loadTargetConfig(join(root, 'bad.yaml'))).rejects.toThrow(
      'The target config is not valid YAML or JSON',
    );
    expect(problem(valid)).toBeUndefined();
    expect(problem({ ...valid, runnerEmail: undefined })).toContain('runnerEmail');
    expect(problem({ ...valid, migrate: { functionName: 'x y', region: 'eu-west-1' } })).toContain(
      'migrate.functionName',
    );
    expect(problem({ ...valid, migrate: { ...valid.migrate, region: 'Europe' } })).toContain(
      'migrate.region',
    );
    // Keys come from the environment and from create-tenant, never from the file.
    const leaked = problem({ ...valid, apiKey: 'spur_not-a-real-key' });
    expect(leaked).toContain('apiKey');
    expect(leaked).not.toContain('spur_not-a-real-key');
    expect(problem({ ...valid, twins: { ftp: { password: 'hunter2' } } })).toContain('twins.ftp');
    // Twins the aws target cannot reach on staging: s3 and the AS2 stub are local only.
    expect(problem({ ...valid, twins: { localdir: {} } })).toContain('twins');
    // https, or http only to a local endpoint (the offline stand-in); no credentials in URLs.
    expect(problem({ ...valid, apiUrl: 'http://api.example.test/graphql' })).toContain('apiUrl');
    expect(problem({ ...valid, apiUrl: 'https://u:p@api.example.test/graphql' })).toContain(
      'apiUrl',
    );
    expect(problem({ ...valid, twins: { http: { url: 'http://twins.example.test' } } })).toContain(
      'twins.http.url',
    );
    expect(problem({ ...valid, apiUrl: 'https://api.example.test/graphql' })).toBeUndefined();
  });

  it('WP-608d Q-690 production is refused: a production function, a production host anywhere, a function of another env and a SPUR_ENV that differs', () => {
    expect(parseTargetConfig(JSON.stringify(valid)).env).toBe('staging');
    for (const functionName of ['spur-prod-migrate-MigrateFn-ABC', 'SPUR-PRODUCTION-migrate']) {
      const message = problem({ ...valid, migrate: { ...valid.migrate, functionName } });
      expect(message).toContain('migrate.functionName: names a production function');
      expect(message).not.toContain(functionName);
    }
    // Bound to the env, as WP-608's --env binds the resources it names.
    expect(
      problem({ ...valid, migrate: { ...valid.migrate, functionName: 'spur-test-migrate' } }),
    ).toContain('migrate.functionName: is not a spur-staging-');
    expect(
      problem({
        ...valid,
        env: 'test',
        migrate: { ...valid.migrate, functionName: 'spur-test-migrate-Fn' },
      }),
    ).toBeUndefined();
    expect(problem({ ...valid, env: 'prod' })).toContain('env');
    const hosts: [string, Record<string, unknown>][] = [
      ['apiUrl', { apiUrl: 'https://api.spur-prod.example.test/graphql' }],
      ['inboundUrl', { inboundUrl: 'https://spur-production-in.example.test' }],
      ['twins.http.url', { twins: { http: { url: 'https://twins.spur-prod.example.test' } } }],
      ['twins.smtp.apiUrl', { twins: { smtp: { apiUrl: 'https://spur-prod-mail.example.test' } } }],
      ['twins.mailbox.imaps', { twins: { mailbox: { imaps: 'mail.spur-prod.example.test:993' } } }],
    ];
    for (const [field, over] of hosts) {
      expect(problem({ ...valid, ...over })).toContain(`${field}: names a production host`);
    }
    // A host that only contains the letters is not production.
    expect(problem({ ...valid, apiUrl: 'https://spur-products.example.test/graphql' })).toBe(
      undefined,
    );
    const text = JSON.stringify(valid);
    expect(() => parseTargetConfig(text, { SPUR_ENV: 'production' })).toThrow(
      'Refused: SPUR_ENV is production, the target config is env staging',
    );
    expect(() => parseTargetConfig(text, { SPUR_ENV: 'test' })).toThrow(
      'SPUR_ENV is another environment',
    );
    expect(parseTargetConfig(text, { SPUR_ENV: 'staging' }).env).toBe('staging');
    expect(parseTargetConfig(text, { SPUR_ENV: '' }).env).toBe('staging');
  });
});
