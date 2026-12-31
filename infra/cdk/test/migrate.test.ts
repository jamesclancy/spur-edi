import { X509Certificate } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rootCertificates } from 'node:tls';
import { INDEX_TEMPLATE_NAME, ISM_POLICY_ID } from '@spur/search';
import { App, Aspects, SecretValue, Stack } from 'aws-cdk-lib';
import type { Template } from 'aws-cdk-lib/assertions';
import { Code, Function as LambdaFunction, Runtime } from 'aws-cdk-lib/aws-lambda';
import { Secret } from 'aws-cdk-lib/aws-secretsmanager';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { buildSpurApp, SPUR_APP_CONTEXT } from '../src/app.ts';
import { loadEnvironmentConfig } from '../src/config/index.ts';
import {
  FunctionEnvironmentGuard,
  forbiddenEnvironmentValue,
} from '../src/constructs/spur-function.ts';
import {
  copyEntryFiles,
  DATABASE_CA_FILE,
  DATABASE_CA_PATH,
  REPO_ROOT,
} from '../src/functions/bundle.ts';
import { API_FUNCTION_ENTRIES } from '../src/stacks/api-stack.ts';
import { MIGRATE_FUNCTION_ENTRY } from '../src/stacks/migrate-stack.ts';
import { type PolicyStatementJson, wildcardResourceViolations } from './iam.ts';
import {
  DUMMY_ACCOUNTS,
  ENVIRONMENT_NAMES,
  stubFunctionCode,
  stubTaskImage,
  stubWebCode,
  synthEnvironment,
} from './synth.ts';

// The first synth of each environment and the guard synths are CPU-heavy; CI runners under load
// need longer than the shared 20 s.
vi.setConfig({ testTimeout: 60_000 });

type Resource = { Type: string; Properties: Record<string, unknown> };

const asArray = <T>(value: T | T[] | undefined): T[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];
const json = (value: unknown) => JSON.stringify(value);
const resources = (template: Template, type: string): [string, Resource][] =>
  Object.entries(template.findResources(type) as Record<string, Resource>);

/** A temp directory removed when the test ends. */
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe.each(ENVIRONMENT_NAMES)('migrate stack (%s)', (env) => {
  const config = loadEnvironmentConfig(env);
  const template = () => synthEnvironment(env).templates.migrate;
  const fn = (): Resource => {
    const found = resources(template(), 'AWS::Lambda::Function').find(
      ([, f]) => f.Properties.FunctionName === `spur-${env}-migrate`,
    );
    if (found === undefined) throw new Error('no migrate function');
    return found[1];
  };
  const variables = () =>
    (fn().Properties.Environment as { Variables: Record<string, unknown> }).Variables;
  const statements = (): PolicyStatementJson[] =>
    resources(template(), 'AWS::IAM::Policy').flatMap(
      ([, p]) => (p.Properties.PolicyDocument as { Statement: PolicyStatementJson[] }).Statement,
    );
  const withAction = (prefix: string) =>
    statements().filter((s) => asArray(s.Action).some((a) => a.startsWith(prefix)));

  it('section 4 REQ-SEC-011 AC3 migrate runs in the application subnets with the migrate group, reserved concurrency 1 and the configured timeout', () => {
    const props = fn().Properties;
    expect(props).toMatchObject({
      Runtime: 'nodejs24.x',
      Architectures: ['arm64'],
      ReservedConcurrentExecutions: 1,
      Timeout: config.functions.migrate.timeoutSeconds,
      MemorySize: config.functions.migrate.memoryMiB,
    });
    const vpc = props.VpcConfig as { SubnetIds: unknown; SecurityGroupIds: unknown };
    expect(json(vpc.SubnetIds)).toMatch(/application/i);
    expect(json(vpc.SubnetIds)).not.toMatch(/channel|public/i);
    expect(json(vpc.SecurityGroupIds)).toContain('MigrateSecurityGroup');
    expect(json(vpc.SecurityGroupIds)).not.toMatch(/ApiSecurityGroup|ChannelSecurityGroup/);
    const roles = resources(template(), 'AWS::IAM::Role');
    expect(roles.map(([, r]) => r.Properties.RoleName)).toContain(`spur-${env}-migrate`);
  });

  it('Q-692 section 4 AC3 the environment names the owner and app secrets and the cluster writer, never a URL or password', () => {
    const vars = variables();
    expect(Object.keys(vars).sort()).toEqual(
      [
        'SPUR_RUNTIME',
        'SPUR_AWS_REGION',
        'SPUR_OPENSEARCH_URL',
        'SPUR_DATABASE_OWNER_SECRET_ARN',
        'SPUR_DATABASE_APP_SECRET_ARN',
        'SPUR_DATABASE_HOST',
        'SPUR_DATABASE_CA_FILE',
        // WP-605: the ADOT layer's handler wrapper.
        'AWS_LAMBDA_EXEC_WRAPPER',
      ].sort(),
    );
    expect(vars.AWS_LAMBDA_EXEC_WRAPPER).toBe('/opt/otel-handler');
    expect(vars.SPUR_RUNTIME).toBe('aws');
    expect(vars.SPUR_AWS_REGION).toBe(config.region);
    expect(json(vars.SPUR_DATABASE_OWNER_SECRET_ARN)).toMatch(/OwnerSecret/);
    expect(json(vars.SPUR_DATABASE_APP_SECRET_ARN)).toMatch(/AppSecret/);
    // The writer directly: the advisory lock needs one stable session (not RDS Proxy).
    expect(json(vars.SPUR_DATABASE_HOST)).toMatch(/Cluster.*Endpoint/);
    expect(json(vars.SPUR_DATABASE_HOST)).not.toMatch(/Proxy/);
    expect(json(vars)).not.toMatch(/postgres:\/\/|SecretString|resolve:secretsmanager/);
  });

  it('REQ-SEC-011 Q-692 AC3 migrate may read only the owner secret and the app secret, and decrypt them only through Secrets Manager', () => {
    const reads = withAction('secretsmanager:');
    expect(reads.flatMap((s) => asArray(s.Action))).toEqual(['secretsmanager:GetSecretValue']);
    const read = asArray(reads[0]?.Resource).map(json);
    expect(read).toHaveLength(2);
    expect(read.some((r) => /OwnerSecret/.test(r))).toBe(true);
    expect(read.some((r) => /AppSecret/.test(r))).toBe(true);
    expect(json(reads)).not.toMatch(/channels|\*"/);

    const kms = withAction('kms:');
    expect(kms).toHaveLength(1);
    expect(kms[0]?.Action).toBe('kms:Decrypt');
    expect(kms[0]?.Resource).toEqual({
      'Fn::ImportValue': expect.stringMatching(new RegExp(`^spur-${env}-keys:`)),
    });
    const condition = kms[0]?.Condition as {
      StringEquals: Record<string, unknown>;
    };
    expect(condition.StringEquals['kms:ViaService']).toBe(
      `secretsmanager.${config.region}.amazonaws.com`,
    );
    const contexts = asArray(
      condition.StringEquals['kms:EncryptionContext:SecretARN'] as unknown[],
    ).map(json);
    expect(contexts).toHaveLength(2);
    expect(contexts.some((r) => /OwnerSecret/.test(r))).toBe(true);
    expect(contexts.some((r) => /AppSecret/.test(r))).toBe(true);
  });

  it('REQ-SRCH-002 REQ-SEC-011 AC3 migrate may only read and write the index template and the ISM policy', () => {
    const es = withAction('es:');
    expect(es).toHaveLength(1);
    expect(asArray(es[0]?.Action).sort()).toEqual(['es:ESHttpGet', 'es:ESHttpPut']);
    const paths = asArray(es[0]?.Resource).map(json);
    expect(paths).toHaveLength(2);
    expect(paths.some((p) => p.includes(`/_index_template/${INDEX_TEMPLATE_NAME}"`))).toBe(true);
    expect(paths.some((p) => p.includes(`/_plugins/_ism/policies/${ISM_POLICY_ID}"`))).toBe(true);
    // The domain's resource policy names the migrate role for the same two paths only.
    const domain = Object.values(
      synthEnvironment(env).templates.search.findResources('AWS::OpenSearchService::Domain'),
    )[0] as Resource;
    const policy = domain.Properties.AccessPolicies as { Statement: PolicyStatementJson[] };
    const mine = policy.Statement.filter((st) =>
      json((st as { Principal?: unknown }).Principal).includes(`:role/spur-${env}-migrate"`),
    );
    expect(mine).toHaveLength(1);
    expect(asArray(mine[0]?.Action).sort()).toEqual(['es:ESHttpGet', 'es:ESHttpPut']);
    expect(asArray(mine[0]?.Resource).map(json).sort()).toEqual(
      [
        expect.stringContaining(
          `domain/spur-${env}-search/_index_template/${INDEX_TEMPLATE_NAME}"`,
        ),
        expect.stringContaining(
          `domain/spur-${env}-search/_plugins/_ism/policies/${ISM_POLICY_ID}"`,
        ),
      ].sort(),
    );
  });

  it('REQ-SEC-011 AC3 migrate has nothing else: no table, object, queue or invoke grant, and no Resource "*" beyond the allow-list', () => {
    const prefixes = new Set(
      statements().flatMap((s) => asArray(s.Action).map((a) => a.split(':')[0])),
    );
    expect([...prefixes].sort()).toEqual(['ec2', 'es', 'kms', 'logs', 'secretsmanager', 'xray']);
    // WP-605: active tracing writes to X-Ray, and nothing more there.
    expect(
      statements()
        .flatMap((s) => asArray(s.Action))
        .filter((a) => a.startsWith('xray:')),
    ).toEqual(['xray:PutTraceSegments', 'xray:PutTelemetryRecords']);
    expect(
      statements().filter((s) => asArray(s.Action).some((a) => a.startsWith('xray:'))),
    ).toEqual([
      {
        Effect: 'Allow',
        Action: ['xray:PutTraceSegments', 'xray:PutTelemetryRecords'],
        Resource: '*',
      },
    ]);
    expect(wildcardResourceViolations(template())).toEqual([]);
  });

  it('REQ-SEC-011 Q-698 WP-606b deliverable 4 the app adds no invoker of migrate: no permission, URL or invoke grant on it anywhere', () => {
    const { templates } = synthEnvironment(env);
    const invokeGrants: string[] = [];
    for (const [stack, t] of Object.entries(templates)) {
      for (const type of ['AWS::Lambda::Permission', 'AWS::Lambda::Url']) {
        const onMigrate = resources(t, type).filter(([, r]) => /migrate/i.test(json(r.Properties)));
        expect({ stack, type, onMigrate }).toEqual({ stack, type, onMigrate: [] });
      }
      for (const [, policy] of [
        ...resources(t, 'AWS::IAM::Policy'),
        ...resources(t, 'AWS::IAM::ManagedPolicy'),
      ]) {
        const doc = policy.Properties.PolicyDocument as { Statement: PolicyStatementJson[] };
        for (const s of doc.Statement) {
          const actions = asArray(s.Action);
          if (!actions.some((a) => a === '*' || /^lambda:(\*|Invoke)/.test(a))) continue;
          const target = json(s.Resource);
          invokeGrants.push(target);
          expect({ stack, target }).not.toEqual({
            stack,
            target: expect.stringMatching(/migrate/i),
          });
          expect(asArray(s.Resource)).not.toContain('*');
        }
      }
    }
    // The app's invoke grants: the API's on the connection test function (Q-726) and on the
    // import function (WP-720), and the schedulers' on housekeeping (section 16) and the
    // identity provider reconcile (WP-810b). A new one has to be added here on purpose.
    for (const target of invokeGrants) {
      expect(target).toMatch(
        /(ChannelTestFunction|ImportFunction|HousekeepingFunction|ProviderReconcileFunction)[A-Za-z0-9]*"/,
      );
    }
    expect(invokeGrants.length).toBeGreaterThan(0);
  });

  it('section 16 REQ-DB-005 the migrate stack deploys before new code: it depends on no code stack, and workers, api and inbound depend on it', () => {
    const { stacks } = synthEnvironment(env);
    const names = (stack: Stack) => stack.dependencies.map((d) => d.stackName).sort();
    expect(names(stacks.migrate)).toEqual(
      ['data', 'keys', 'network', 'search'].map((s) => `spur-${env}-${s}`),
    );
    expect(names(stacks.workers)).toContain(`spur-${env}-migrate`);
    expect(names(stacks.api)).toContain(`spur-${env}-migrate`);
    expect(names(stacks.inbound)).toContain(`spur-${env}-migrate`);
  });

  it('P6 note 2 REQ-SEC-004 AC4 api and migrate point SPUR_DATABASE_CA_FILE at the bundled CA file', () => {
    expect(variables().SPUR_DATABASE_CA_FILE).toBe(DATABASE_CA_PATH);
    const api = resources(synthEnvironment(env).templates.api, 'AWS::Lambda::Function').find(
      ([, f]) => f.Properties.FunctionName === `spur-${env}-api`,
    )?.[1];
    const environment = api?.Properties.Environment as
      | { Variables?: Record<string, unknown> }
      | undefined;
    const apiVariables = environment?.Variables;
    expect(apiVariables?.SPUR_DATABASE_CA_FILE).toBe(DATABASE_CA_PATH);
  });
});

describe('P6 note 2 the database CA bundle', () => {
  const pem = readFileSync(join(REPO_ROOT, DATABASE_CA_FILE.from), 'utf8');
  const certificates = (
    pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? []
  ).map((block) => new X509Certificate(block));
  const subjects = certificates.map((c) => c.subject);

  it('P6 note 2 AC4 both database functions ship the bundle at the path the variable names', () => {
    expect(DATABASE_CA_PATH).toBe(`/var/task/${DATABASE_CA_FILE.to}`);
    expect(API_FUNCTION_ENTRIES.api.files).toContainEqual(DATABASE_CA_FILE);
    expect(MIGRATE_FUNCTION_ENTRY.files).toContainEqual(DATABASE_CA_FILE);
    const dir = tempDir('b606-ca-');
    copyEntryFiles(MIGRATE_FUNCTION_ENTRY, dir);
    expect(readFileSync(join(dir, DATABASE_CA_FILE.to), 'utf8')).toBe(pem);
  });

  it('P6 note 2 AC4 the bundle holds the Amazon RDS root CAs of every configured region (the cluster writer migrate connects to)', () => {
    for (const env of ENVIRONMENT_NAMES) {
      const { region } = loadEnvironmentConfig(env);
      for (const kind of ['RSA2048', 'RSA4096', 'ECC384']) {
        expect(subjects).toContainEqual(
          expect.stringContaining(`CN=Amazon RDS ${region} Root CA ${kind} G1`),
        );
      }
    }
    // Every certificate is a CA, so none is a leaf that could be trusted on its own.
    for (const certificate of certificates) expect(certificate.ca).toBe(true);
  });

  it('P6 note 2 AC4 the bundle holds the Amazon Trust Services roots, as Node ships them (RDS Proxy presents an ACM certificate)', () => {
    const normalize = (text: string) => text.replace(/\s+/g, '');
    const shipped = new Set(rootCertificates.map(normalize));
    for (const name of [
      'Amazon Root CA 1',
      'Amazon Root CA 2',
      'Amazon Root CA 3',
      'Amazon Root CA 4',
    ]) {
      const certificate = certificates.find((c) => c.subject.includes(`CN=${name}`));
      expect(certificate, name).toBeDefined();
      expect(shipped.has(normalize(certificate?.toString() ?? ''))).toBe(true);
    }
  });

  it('REQ-DB-007 the migrate bundle ships every migration of the journal next to the code', () => {
    const journal = JSON.parse(
      readFileSync(join(REPO_ROOT, 'packages/db/migrations/meta/_journal.json'), 'utf8'),
    ) as { entries: { tag: string }[] };
    const files = (MIGRATE_FUNCTION_ENTRY.files ?? []).map((f) => f.to);
    expect(files).toContain('migrations/meta/_journal.json');
    for (const { tag } of journal.entries) expect(files).toContain(`migrations/${tag}.sql`);
    for (const file of MIGRATE_FUNCTION_ENTRY.files ?? []) {
      expect(existsSync(join(REPO_ROOT, file.from))).toBe(true);
    }
  });
});

describe('P6 note 3 REQ-SEC-004 AC5 the guard refuses weak database TLS in any function', () => {
  it('P6 note 3 AC5 forbiddenEnvironmentValue refuses weak sslmode, PGSSLMODE and credentials in a URL', () => {
    for (const [name, value] of [
      ['DB', 'postgres://db.example.invalid:5432/spur?sslmode=require'],
      ['DB', 'postgresql://db.example.invalid/spur?sslmode=disable'],
      ['DB', 'postgres://db.example.invalid/spur'],
      ['X', 'host=db sslmode=prefer'],
      ['PGSSLMODE', 'require'],
      ['PGSSLMODE', 'verify-ca'],
      ['ENDPOINT', 'https://user:secret@example.invalid/'],
    ] as const) {
      expect({ name, value, reason: forbiddenEnvironmentValue(name, value) }).toEqual({
        name,
        value,
        reason: expect.any(String),
      });
    }
    for (const [name, value] of [
      ['DB', 'postgres://db.example.invalid/spur?sslmode=verify-full'],
      ['PGSSLMODE', 'verify-full'],
      ['SPUR_OPENSEARCH_URL', 'https://search.example.invalid'],
      ['SPUR_DATABASE_CA_FILE', '/var/task/certs/database-ca.pem'],
    ] as const) {
      expect(forbiddenEnvironmentValue(name, value)).toBeUndefined();
    }
  });

  it('P6 note 3 AC5 synth fails when a function carries a database URL with a weak sslmode', () => {
    const app = new App({ outdir: tempDir('b606-guard-') });
    const stack = new Stack(app, 'Guarded');
    new LambdaFunction(stack, 'F', {
      runtime: Runtime.NODEJS_24_X,
      handler: 'index.handler',
      code: Code.fromInline('export const handler = () => {};'),
      environment: { SPUR_REPORTING_DB: 'postgres://db.example.invalid/spur?sslmode=require' },
    });
    Aspects.of(stack).add(new FunctionEnvironmentGuard());
    expect(() => app.synth()).toThrow(/SPUR_REPORTING_DB.*sslmode/);
  });

  /** Synthesizes one guarded function whose variable `X` is built by `value` in its stack. */
  const synthWith = (value: (stack: Stack) => string) => {
    const app = new App({ outdir: tempDir('b606-guard-') });
    const stack = new Stack(app, 'Guarded');
    new LambdaFunction(stack, 'F', {
      runtime: Runtime.NODEJS_24_X,
      handler: 'index.handler',
      code: Code.fromInline('export const handler = () => {};'),
      environment: { X: value(stack) },
    });
    Aspects.of(stack).add(new FunctionEnvironmentGuard());
    return () => app.synth();
  };
  const password = (stack: Stack) =>
    new Secret(stack, 'S').secretValueFromJson('password').unsafeUnwrap();

  it('P6 note 3 Q-692 AC5 credentials in a URL fail synth when built from a CDK token (postgres)', () => {
    const bad = synthWith(
      (stack) =>
        `postgres://spur_app:${password(stack)}@db.example.invalid/spur?sslmode=verify-full`,
    );
    expect(bad).toThrow(/X carries credentials in a URL/);
  });

  it('P6 note 3 Q-692 AC5 credentials in a URL fail synth when built from a CDK token (https)', () => {
    expect(
      synthWith((stack) => `https://admin:${password(stack)}@search.example.invalid/`),
    ).toThrow(/X carries credentials in a URL/);
    expect(synthWith((stack) => `https://${password(stack)}:x@search.example.invalid/`)).toThrow(
      /X carries credentials in a URL/,
    );
  });

  it('P6 note 3 Q-692 AC5 credentials in a URL fail after leading whitespace or other text', () => {
    expect(synthWith(() => ' https://user:secret@example.invalid/')).toThrow(
      /credentials in a URL/,
    );
    for (const value of [
      ' https://user:secret@example.invalid/',
      '\tftp://user:secret@example.invalid/',
      'endpoint=https://user:secret@example.invalid/',
    ]) {
      expect(forbiddenEnvironmentValue('X', value)).toBe('carries credentials in a URL');
    }
    // A percent-encoded parameter name is still a weak sslmode.
    expect(
      forbiddenEnvironmentValue(
        'X',
        'postgres://db.example.invalid/spur?sslmode=verify-full&ssl%6Dode=disable',
      ),
    ).toMatch(/sslmode disable/);
    // A token without credentials is fine.
    expect(() =>
      synthWith((stack) => `https://${new Secret(stack, 'H').secretArn}.example.invalid/`)(),
    ).not.toThrow();
  });

  it('P6 note 3 Q-692 AC5 credentials in a URL fail when the password is a {{resolve:…}} dynamic reference', () => {
    const secretsManager = '{{resolve:secretsmanager:spur/test/db/app:SecretString:password}}';
    const ssmSecure = '{{resolve:ssm-secure:/spur/pw:1}}';
    for (const reference of [secretsManager, ssmSecure]) {
      // As a plain string, and inside Fn::Join parts next to a token.
      expect(
        synthWith(
          () => `postgres://spur_app:${reference}@db.example.invalid/spur?sslmode=verify-full`,
        ),
      ).toThrow(/X carries credentials in a URL/);
      expect(
        synthWith(
          (stack) =>
            `https://${new Secret(stack, 'U').secretName}:${reference}@search.example.invalid/`,
        ),
      ).toThrow(/X carries credentials in a URL/);
      expect(forbiddenEnvironmentValue('X', `https://${reference}:x@search.example.invalid/`)).toBe(
        'carries credentials in a URL',
      );
    }
    // SecretValue.secretsManager by name renders as a dynamic reference too.
    expect(
      synthWith(
        () =>
          `https://admin:${SecretValue.secretsManager('spur/test/db/app', { jsonField: 'password' }).unsafeUnwrap()}@search.example.invalid/`,
      ),
    ).toThrow(/X carries credentials in a URL/);
    // A user part alone is a credential; an @ after the authority is not.
    expect(forbiddenEnvironmentValue('X', `https://${ssmSecure}@api.example.invalid/`)).toBe(
      'carries credentials in a URL',
    );
    expect(
      forbiddenEnvironmentValue('X', 'https://api.example.invalid/notify?to=ops@example.invalid'),
    ).toBeUndefined();
    // A dynamic reference with no credentials around it is fine.
    expect(() => synthWith(() => `${secretsManager}`)()).not.toThrow();
  });

  it('P6 note 3 AC5 in the real app, PGSSLMODE=require on migrate fails synth, and the real stacks pass', () => {
    const build = () => {
      const app = new App({ outdir: tempDir('b606-guard-'), context: { ...SPUR_APP_CONTEXT } });
      const config = loadEnvironmentConfig('test', { account: DUMMY_ACCOUNTS.test });
      return {
        app,
        stacks: buildSpurApp(app, config, {
          functionCode: stubFunctionCode,
          webCode: stubWebCode,
          taskImage: stubTaskImage,
        }),
      };
    };
    const bad = build();
    bad.stacks.migrate.migrate.function.addEnvironment('PGSSLMODE', 'require');
    expect(() => bad.app.synth()).toThrow(/PGSSLMODE/);
    for (const env of ENVIRONMENT_NAMES) expect(() => synthEnvironment(env)).not.toThrow();
  });
});
