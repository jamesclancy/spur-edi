import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildBundleArchive } from '@spur/domain';
import { describe, expect, it, onTestFinished } from 'vitest';
import { parseTargetConfig } from '../src/aws/config.ts';
import { awsTwinValues, s3KeyIdGuard } from '../src/aws/target.ts';
import {
  mergeTwinTokens,
  replaceTokens,
  type TwinSecret,
  type TwinValues,
  tokenValues,
} from '../src/bindings.ts';
import { createLocalTarget } from '../src/local/target.ts';
import { localTwinValues } from '../src/local/twin-defaults.ts';
import { createS3Driver } from '../src/local/twins/s3.ts';
import { loadScenario, UsageError } from '../src/manifest.ts';
import { tempRoot, v2, writeScenario } from './helpers.ts';

// WP-608i: the CR-065 Amendment 1 tokens `{twin.accessKeyId}` and `{twin.secretAccessKey}` of
// `s3` channels: their target config fields, load rules, resolution and local source.

const BASE = {
  apiUrl: 'https://api.staging.example.test/graphql',
  migrate: { functionName: 'spur-staging-migrate', region: 'eu-west-1' },
  runnerEmail: 'holdout-runner@example.test',
};
const TWIN = { bucket: 'spur-staging-holdout-twin', region: 'eu-west-1' };
const config = (s3: Record<string, unknown>) => JSON.stringify({ ...BASE, twins: { s3 } });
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
  const dir = await mkdtemp(join(tmpdir(), 'spur-holdout-b608i-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const KEYS = { accessKeyId: '{twin.accessKeyId}', secretAccessKey: '{twin.secretAccessKey}' };

describe('WP-608i twins.s3 credential references (CR-065 Amendment 1)', () => {
  it('WP-608i AC3 REQ-SEC-001 a literal key, a relative file or only one of the two exits 2 naming the field(s), never the value; a production bucket is still refused (Q-690)', () => {
    const literal = usage(
      config({ ...TWIN, accessKeyId: 'AKIALITERAL0001', secretAccessKey: { env: 'B608I_S' } }),
    );
    expect(literal).toContain('twins.s3.accessKeyId');
    expect(literal).not.toContain('AKIALITERAL0001');
    const secret = usage(
      config({ ...TWIN, accessKeyId: { env: 'B608I_ID' }, secretAccessKey: 'Literal/Secret+1' }),
    );
    expect(secret).toContain('twins.s3.secretAccessKey');
    expect(secret).not.toContain('Literal/Secret+1');
    const relative = usage(
      config({ ...TWIN, accessKeyId: { env: 'B608I_ID' }, secretAccessKey: { file: 'k/s.txt' } }),
    );
    expect(relative).toContain('twins.s3.secretAccessKey');
    expect(relative).not.toContain('k/s.txt');
    for (const half of [{ accessKeyId: { env: 'B608I_ID' } }, { secretAccessKey: { env: 'B' } }]) {
      expect(usage(config({ ...TWIN, ...half }))).toBe(
        'Invalid target config: twins.s3: accessKeyId and secretAccessKey are given together or not at all',
      );
    }
    expect(
      usage(
        config({
          bucket: 'spur-prod-twin',
          region: 'eu-west-1',
          accessKeyId: { env: 'B608I_ID' },
          secretAccessKey: { env: 'B608I_S' },
        }),
      ),
    ).toContain('twins.s3.bucket: names a production bucket');
    // The archive bucket keeps its plain shape.
    expect(
      usage(
        JSON.stringify({
          ...BASE,
          archives: { ...TWIN, accessKeyId: { env: 'B608I_ID' } },
          twins: {},
        }),
      ),
    ).toContain('archives: accessKeyId not allowed');
    const both = parseTargetConfig(
      config({
        ...TWIN,
        accessKeyId: { env: 'B608I_ID' },
        secretAccessKey: { file: '/run/secrets/s3' },
      }),
    );
    expect(both.twins.s3).toMatchObject({
      accessKeyId: { env: 'B608I_ID' },
      secretAccessKey: { file: '/run/secrets/s3' },
    });
  });

  it('WP-608i AC1 CR-065 Amendment 1 Q-886 one env and one file reference resolve into the channel secrets; on local the compose defaults or SPUR_AWS_* give them', async () => {
    const dir = await outside();
    await writeFile(join(dir, 'secret'), 'File/Secret+Key-608i\n');
    const parsed = parseTargetConfig(
      config({
        ...TWIN,
        accessKeyId: { env: 'B608I_KEY_ID' },
        secretAccessKey: { file: join(dir, 'secret') },
      }),
    );
    const root = await tempRoot();
    const secretsOf = async (values: TwinValues | undefined) => {
      const resolved = {
        accessKeyId: await values?.accessKeyId?.resolve(root),
        secretAccessKey: await values?.secretAccessKey?.resolve(root),
      };
      const twin = mergeTwinTokens({}, values, resolved);
      return replaceTokens(KEYS, tokenValues('s-1', twin));
    };
    const aws = awsTwinValues(parsed, { B608I_KEY_ID: 'AKIAENVKEY0608I' });
    expect(aws.s3).toMatchObject(TWIN);
    expect(await secretsOf(aws.s3)).toEqual({
      accessKeyId: 'AKIAENVKEY0608I',
      secretAccessKey: 'File/Secret+Key-608i',
    });
    expect(await secretsOf(localTwinValues({}).s3)).toEqual({
      accessKeyId: 'devonlyaccesskey',
      secretAccessKey: 'dev-only-secret-key',
    });
    const set = localTwinValues({
      SPUR_AWS_ACCESS_KEY_ID: 'local-id-608i',
      SPUR_AWS_SECRET_ACCESS_KEY: 'local-secret-608i',
    });
    expect(await secretsOf(set.s3)).toEqual({
      accessKeyId: 'local-id-608i',
      secretAccessKey: 'local-secret-608i',
    });
    // Without references, the aws values have none for the tokens.
    const bare = awsTwinValues(parseTargetConfig(config(TWIN)), {});
    expect(bare.s3?.accessKeyId).toBeUndefined();
    expect(bare.s3?.secretAccessKey).toBeUndefined();
  });
});

/** A WP-522 bundle archive with channel `in` of `type` and `out` of type `mem`. */
function bundleOf(type: string, settings: Record<string, unknown> = {}): Uint8Array {
  const none = { partners: [], partnerGroups: [], envelopeProfiles: [], routes: [], rules: [] };
  return buildBundleArchive(
    {
      ...none,
      grammars: [],
      mappings: [],
      codeLists: [],
      channels: [
        { code: 'in', type, name: 'in', direction: 'in', settings },
        { code: 'out', type: 'mem', name: 'out', direction: 'out', settings: {} },
      ],
    },
    {
      bundleId: '0190a8f0-0000-7000-8000-000000000608',
      sourceTenant: 't',
      sourceEnv: 'dev',
      exportedAt: '2026-12-27T00:00:00.000Z',
      scope: 'all',
    },
  ).bytes;
}

async function loadError(over: Record<string, unknown>, type = 's3'): Promise<string> {
  const root = await tempRoot();
  const folder = await writeScenario(root, 'keys', over);
  await writeFile(join(folder, 'bundle.zip'), bundleOf(type));
  const error = await loadScenario(folder, 'A').then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(UsageError);
  return (error as Error).message;
}

const RULE =
  'a secrets value may be exactly {twin.password}, {twin.user} as username, or {twin.accessKeyId} or {twin.secretAccessKey} as the field of the same name, and nothing else';

describe('WP-608i token placement (CR-065 Amendment 1)', () => {
  it('WP-608i AC2 a key token in settings or prepare, in the wrong field, mixed with text, on a non-s3 channel, half a pair or in format 1 secrets exits 2 naming the path and rule', async () => {
    const invalid = (rule: string) => `Scenario keys: invalid manifest (${rule})`;
    expect(
      await loadError(v2({ channels: { in: { settings: { prefix: '{twin.accessKeyId}/' } } } })),
    ).toBe(invalid('channels.in.settings.prefix: {twin.accessKeyId} is allowed in secrets only'));
    expect(
      await loadError(
        v2({ channels: { in: { prepare: { folders: ['{scenario}/{twin.secretAccessKey}'] } } } }),
      ),
    ).toBe(
      invalid(
        'channels.in.prepare.folders.0: {twin.secretAccessKey} is allowed in secrets only; channels.in.prepare.folders.0: only {scenario} may be used in prepare',
      ),
    );
    expect(
      await loadError(
        v2({
          secrets: {
            in: { accessKeyId: '{twin.accessKeyId}', secretAccessKey: '{twin.accessKeyId}' },
          },
        }),
      ),
    ).toBe(invalid(`secrets.in.secretAccessKey: ${RULE}`));
    expect(
      await loadError(v2({ secrets: { in: { ...KEYS, sessionToken: '{twin.accessKeyId}' } } })),
    ).toBe(invalid(`secrets.in.sessionToken: ${RULE}`));
    expect(
      await loadError(v2({ secrets: { in: { ...KEYS, accessKeyId: 'AKIA{twin.accessKeyId}' } } })),
    ).toBe(invalid(`secrets.in.accessKeyId: ${RULE}`));
    expect(await loadError(v2({ secrets: { in: KEYS } }), 'sftp')).toBe(
      invalid('secrets.in: {twin.accessKeyId}, {twin.secretAccessKey} not available for type sftp'),
    );
    expect(await loadError(v2({ secrets: { in: { accessKeyId: '{twin.accessKeyId}' } } }))).toBe(
      invalid(
        'secrets.in: an s3 channel that uses {twin.accessKeyId} or {twin.secretAccessKey} uses both',
      ),
    );
    expect(await loadError({ secrets: { in: KEYS } })).toBe(
      invalid('secrets.in.accessKeyId: unknown token'),
    );
    // WP-608f and Q-891 cases are unchanged but for the rule's wording.
    expect(
      await loadError(v2({ secrets: { in: { password: 'x-{twin.password}' } } }), 'sftp'),
    ).toBe(invalid(`secrets.in.password: ${RULE}`));
    expect(await loadError(v2({ secrets: { in: { password: '{twin.user}' } } }), 'imap')).toBe(
      invalid(`secrets.in.password: ${RULE}`),
    );
  });

  it('WP-608i deliverable 3 both tokens load as the fields of the same name of an s3 channel', async () => {
    const root = await tempRoot();
    const folder = await writeScenario(
      root,
      'keys',
      v2({
        secrets: { in: KEYS },
        channels: { in: { settings: { bucket: '{twin.bucket}', prefix: '{scenario}/in/' } } },
      }),
    );
    await writeFile(join(folder, 'bundle.zip'), bundleOf('s3'));
    await expect(loadScenario(folder, 'A')).resolves.toMatchObject({ name: 'keys' });
  });
});

describe('WP-608i resolution order (CR-065 Amendment 1 "Production guard")', () => {
  it('WP-608i AC5 an s3 channel bound to a bucket other than the twin bucket fails setup naming the channel; neither key is resolved and no tenant is made', async () => {
    const resolved: string[] = [];
    const spy = (field: string): TwinSecret => ({
      problem: () => undefined,
      resolve: async () => {
        resolved.push(field);
        return `value-of-${field}`;
      },
    });
    const tenants: string[] = [];
    const target = createLocalTarget({
      kind: 'aws',
      twins: {
        s3: (context) =>
          createS3Driver({
            clientFactory: () => {
              throw new Error('no S3 call before the tenant');
            },
            remote: { ...TWIN, scenario: context?.scenario ?? '' },
          }),
      },
      twinValues: {
        s3: { ...TWIN, accessKeyId: spy('accessKeyId'), secretAccessKey: spy('secretAccessKey') },
      },
      createTenant: async (name) => {
        tenants.push(name);
        throw new Error('no tenant expected');
      },
      openStack: async () => ({
        apiUrl: 'http://127.0.0.1:9/graphql',
        apiBase: 'http://127.0.0.1:9',
        startWorker: async () => {
          throw new Error('no worker expected');
        },
        close: async () => {},
      }),
    });
    const open = (bucket: string) =>
      target.open({
        name: 'other-bucket',
        bundle: bundleOf('s3', { bucket: 'bundle-bucket' }),
        secrets: { in: KEYS },
        channels: ['in'],
        bindings: { in: { settings: { bucket, prefix: '{scenario}/in/' } } },
      });
    await expect(open('another-bucket')).rejects.toThrow(
      'channel in: the bucket is not the twin bucket of the target config',
    );
    expect(resolved).toEqual([]);
    expect(tenants).toEqual([]);
    // With the twin bucket, the keys are resolved before the tenant is made.
    await expect(open('{twin.bucket}')).rejects.toThrow('creating the scenario tenant failed');
    expect(resolved).toEqual(['accessKeyId', 'secretAccessKey']);
    expect(tenants).toEqual(['other-bucket']);
  });

  it('WP-608i AC5 the secret access key is read only after the key id rules pass', async () => {
    const resolved: string[] = [];
    const spy = (field: string): TwinSecret => ({
      problem: () => undefined,
      resolve: async () => {
        resolved.push(field);
        return field === 'accessKeyId' ? 'ASIAB608ITEMPORARY01' : 'never-read-608i';
      },
    });
    const tenants: string[] = [];
    const target = createLocalTarget({
      kind: 'aws',
      twins: {
        s3: (context) =>
          createS3Driver({
            clientFactory: () => {
              throw new Error('no S3 call before the tenant');
            },
            remote: { ...TWIN, scenario: context?.scenario ?? '' },
          }),
      },
      twinValues: {
        s3: { ...TWIN, accessKeyId: spy('accessKeyId'), secretAccessKey: spy('secretAccessKey') },
      },
      checkS3AccessKeyId: s3KeyIdGuard({}),
      createTenant: async (name) => {
        tenants.push(name);
        throw new Error('no tenant expected');
      },
      openStack: async () => ({
        apiUrl: 'http://127.0.0.1:9/graphql',
        apiBase: 'http://127.0.0.1:9',
        startWorker: async () => {
          throw new Error('no worker expected');
        },
        close: async () => {},
      }),
    });
    await expect(
      target.open({
        name: 'temporary',
        bundle: bundleOf('s3', { bucket: 'bundle-bucket' }),
        secrets: { in: KEYS },
        channels: ['in'],
        bindings: { in: { settings: { bucket: '{twin.bucket}', prefix: '{scenario}/in/' } } },
      }),
    ).rejects.toThrow(
      "twins.s3.accessKeyId: must be the twin principal's key, not temporary or the operator's",
    );
    expect(resolved).toEqual(['accessKeyId']);
    expect(tenants).toEqual([]);
  });
});
