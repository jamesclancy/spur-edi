import { describe, expect, it } from 'vitest';
import { ADMIN_USAGE } from '../src/admin.ts';
import { type CliIo, type OperatorInvoke, runCli } from '../src/main.ts';

// WP-606b AC7: `spur admin create-tenant` with a fake invoker in place of the Lambda API.

const TENANT = '5b0c8c55-2a3e-5f43-9d55-0b6a1c2f3e4d';
const KEY = `spur_${'ab'.repeat(16)}${'K'.repeat(43)}`;

interface Call {
  functionName: string;
  payload: string;
  region?: string | undefined;
}

function harness(answer: (call: Call) => { payload: string; functionError?: string } | Error) {
  const out: string[] = [];
  const err: string[] = [];
  const calls: Call[] = [];
  const invoke: OperatorInvoke = async (call) => {
    calls.push(call);
    const result = answer(call);
    if (result instanceof Error) throw result;
    return result;
  };
  const io: CliIo = {
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    operatorInvoke: invoke,
  };
  return { io, calls, out: () => out.join(''), err: () => err.join('') };
}

const FLAGS = [
  'admin',
  'create-tenant',
  '--env',
  'staging',
  '--slug',
  'holdout-d-01',
  '--name',
  'Holdout D 01',
  '--admin-email',
  'Runner@Example.com',
];

const ok = (body: Record<string, unknown>) => () => ({
  payload: JSON.stringify({
    command: 'create-tenant',
    tenantId: TENANT,
    slug: 'holdout-d-01',
    ...body,
  }),
});

describe('WP-606b spur admin create-tenant', () => {
  it('Q-698 AC7 success exits 0, prints the tenant id, and sends the create-tenant payload to spur-<env>-migrate', async () => {
    const h = harness(ok({ created: true, adminAssigned: true }));
    expect(await runCli(FLAGS, h.io)).toBe(0);
    expect(h.out()).toContain(`tenantId: ${TENANT}`);
    expect(h.out()).toContain('created: true');
    expect(h.out()).toContain('adminAssigned: true');
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.functionName).toBe('spur-staging-migrate');
    expect(JSON.parse(h.calls[0]?.payload ?? '')).toEqual({
      command: 'create-tenant',
      slug: 'holdout-d-01',
      name: 'Holdout D 01',
      adminEmail: 'Runner@Example.com',
    });
    expect(h.err()).toBe('');
  });

  it('REQ-SEC-005 Q-698 AC7 the API key is printed once, to stdout only, with --api-key-name and --region passed on', async () => {
    const h = harness(ok({ created: true, adminAssigned: true, apiKey: KEY }));
    const code = await runCli(
      [...FLAGS, '--api-key-name', 'holdout', '--region', 'eu-west-1'],
      h.io,
    );
    expect(code).toBe(0);
    expect(h.out().split(KEY)).toHaveLength(2);
    expect(h.err()).not.toContain(KEY);
    expect(JSON.parse(h.calls[0]?.payload ?? '')).toMatchObject({ apiKeyName: 'holdout' });
    expect(h.calls[0]?.region).toBe('eu-west-1');
  });

  it('Q-833 AC7 no admin and no key are reported on stderr, and it still exits 0', async () => {
    const h = harness(ok({ created: false, adminAssigned: false }));
    expect(await runCli([...FLAGS, '--api-key-name', 'holdout'], h.io)).toBe(0);
    expect(h.err()).toMatch(/has an admin already/);
    expect(h.err()).toMatch(/no API key was made/);
  });

  it('REQ-SEC-005 R2 an answer that fails its check after a key was asked for warns that a key may exist', async () => {
    const h = harness(() => ({
      payload: JSON.stringify({ command: 'create-tenant', apiKey: KEY }),
    }));
    expect(await runCli([...FLAGS, '--api-key-name', 'holdout'], h.io)).toBe(1);
    expect(h.err()).toMatch(/API key named "holdout" may have been made; revoke it/);
    expect(h.out()).toBe('');
    expect(h.err()).not.toContain(KEY);
  });

  it('Q-698 AC7 no admin is reported, with what to do, and still exits 0', async () => {
    const h = harness(ok({ created: false, adminAssigned: false }));
    expect(await runCli(FLAGS, h.io)).toBe(0);
    expect(h.out()).toContain('adminAssigned: false');
    expect(h.err()).toMatch(/signed in/);
  });

  it('Q-698 AC7 a refused request (function error) exits 1 with the reason on stderr', async () => {
    const h = harness(() => ({
      functionError: 'Unhandled',
      payload: JSON.stringify({
        errorType: 'SpurError',
        errorMessage: 'Invalid create-tenant request: slug: Invalid slug',
      }),
    }));
    expect(await runCli(FLAGS, h.io)).toBe(1);
    expect(h.err()).toContain('Invalid create-tenant request: slug');
    expect(h.out()).toBe('');
  });

  it('REQ-SEC-011 Q-698 AC7 an invoke the AWS API refuses (no permission) exits 1', async () => {
    const h = harness(() =>
      Object.assign(new Error('User is not authorized to perform: lambda:InvokeFunction'), {
        name: 'AccessDeniedException',
      }),
    );
    expect(await runCli(FLAGS, h.io)).toBe(1);
    expect(h.err()).toContain('AccessDeniedException');
  });

  it('REQ-CON-003 AC7 an answer that is not a create-tenant result exits 1 and prints no payload', async () => {
    const h = harness(() => ({ payload: '{"command":"migrate","applied":[]}' }));
    expect(await runCli(FLAGS, h.io)).toBe(1);
    expect(h.out()).toBe('');
  });

  it.each([
    ['--env', FLAGS.filter((_, i) => i !== 2 && i !== 3)],
    ['--slug', FLAGS.filter((_, i) => i !== 4 && i !== 5)],
    ['--name', FLAGS.filter((_, i) => i !== 6 && i !== 7)],
    ['--admin-email', FLAGS.slice(0, 8)],
  ])('AC7 a missing %s exits 2 with usage and invokes nothing', async (flag, argv) => {
    const h = harness(ok({ created: true, adminAssigned: true }));
    expect(await runCli(argv, h.io)).toBe(2);
    expect(h.err()).toContain(flag);
    expect(h.err()).toContain(ADMIN_USAGE);
    expect(h.calls).toEqual([]);
  });

  it.each([
    ['an unknown flag', [...FLAGS, '--force']],
    ['a bad environment name', [...FLAGS.slice(0, 2), '--env', 'Prod!', ...FLAGS.slice(4)]],
    ['a bad slug', [...FLAGS.slice(0, 4), '--slug', 'Not A Slug', ...FLAGS.slice(6)]],
    ['a bad email', [...FLAGS.slice(0, 8), '--admin-email', 'nope']],
    ['an unknown admin command', ['admin', 'delete-tenant']],
    ['a positional argument', [...FLAGS, 'extra']],
  ])('REQ-CON-003 AC7 %s exits 2 with usage and invokes nothing', async (_, argv) => {
    const h = harness(ok({ created: true, adminAssigned: true }));
    expect(await runCli(argv, h.io)).toBe(2);
    expect(h.err()).toContain('Usage: spur admin create-tenant');
    expect(h.calls).toEqual([]);
  });

  it('AC7 --help prints the usage and exits 0', async () => {
    const h = harness(ok({}));
    expect(await runCli(['admin', 'create-tenant', '--help'], h.io)).toBe(0);
    expect(h.out()).toBe(ADMIN_USAGE);
  });
});

const VERSION = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const MAPPING = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a6c';
const RECOMPILE = ['admin', 'recompile-mappings', '--env', 'staging', '--tenant', TENANT];
const report = (differing: Record<string, unknown>[]) => () => ({
  payload: JSON.stringify({ command: 'recompile-mappings', checked: 4, differing }),
});

describe('WP-721 spur admin recompile-mappings', () => {
  it('WP-721 AC2 exits 1 and prints the report when a version differs', async () => {
    const h = harness(
      report([
        { tenantId: TENANT, mappingId: MAPPING, versionId: VERSION, reason: 'script-differs' },
      ]),
    );
    expect(await runCli(RECOMPILE, h.io)).toBe(1);
    expect(h.out()).toContain('checked: 4');
    expect(h.out()).toContain('differing: 1');
    expect(h.out()).toContain(
      `tenantId=${TENANT} mappingId=${MAPPING} versionId=${VERSION} reason=script-differs`,
    );
    expect(h.calls[0]?.functionName).toBe('spur-staging-migrate');
    expect(JSON.parse(h.calls[0]?.payload ?? '')).toEqual({
      command: 'recompile-mappings',
      tenantId: TENANT,
    });
  });

  it('WP-721 AC2 exits 0 when no version differs', async () => {
    const h = harness(report([]));
    expect(await runCli(RECOMPILE, h.io)).toBe(0);
    expect(h.out()).toContain('differing: 0');
    expect(h.err()).toBe('');
  });

  it('WP-721 AC2 a refused invoke or an unexpected answer exits 1 with a message', async () => {
    const refused = harness(() => ({
      payload: JSON.stringify({ errorType: 'SpurError', errorMessage: 'No such tenant' }),
      functionError: 'Unhandled',
    }));
    expect(await runCli(RECOMPILE, refused.io)).toBe(1);
    expect(refused.err()).toContain('recompile-mappings was refused: No such tenant');
    const odd = harness(() => ({ payload: '{"command":"migrate"}' }));
    expect(await runCli(RECOMPILE, odd.io)).toBe(1);
    expect(odd.err()).toContain('something other than a recompile-mappings result');
  });

  it('WP-721 Q-920 a missing or malformed --tenant is a usage error and nothing is invoked', async () => {
    for (const args of [RECOMPILE.slice(0, 4), [...RECOMPILE.slice(0, 5), 'acme']]) {
      const h = harness(report([]));
      expect(await runCli(args, h.io)).toBe(2);
      expect(h.err()).toContain('--tenant');
      expect(h.calls).toEqual([]);
    }
  });
});
