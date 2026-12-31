import { MemoryIdentityProviderAdmin } from '@spur/adapters-local';
import { isSpurError, SpurError } from '@spur/domain';
import type { IdentityProviderAdmin } from '@spur/ports';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import {
  errorNameOf,
  type ReconcileDeps,
  reconcileTenantProviders,
} from '../src/provider-reconcile.ts';
import {
  createReconcileLambda,
  RECONCILE_SCHEDULE_EVENT,
  reconcileTrigger,
} from '../src/provider-reconcile-lambda.ts';
import { PROVIDER_LIST_LOCK } from '../src/sources/identity-providers.ts';
import { buildReconcileWorker, type ReconcileWorker } from '../src/wiring.ts';
import { captureLogger, clock } from './fakes.ts';

// WP-810b (Q-1067c, REQ-SEC-016): the reconcile over a fake transaction and port, and the
// Lambda entry's event check.

const dialect = new PgDialect();
type Row = { name: string; enabled: boolean };

/** A database whose one transaction records each statement and answers the listing with `rows`. */
function fakeDb(rows: Row[]) {
  const statements: string[] = [];
  const tx = {
    execute: async (query: SQL) => {
      const text = dialect.sqlToQuery(query);
      statements.push(`${text.sql} ${JSON.stringify(text.params)}`);
      return { rows: text.sql.includes('tenant_identity_providers_for_reconcile') ? rows : [] };
    },
  };
  const db = {
    transaction: async <T>(fn: (t: typeof tx) => Promise<T>) => fn(tx),
  } as unknown as ReconcileDeps['db'];
  return { db, statements };
}

/** A memory service holding `names`, with `offered` on the client. */
async function service(names: string[], offered: string[]) {
  const admin = new MemoryIdentityProviderAdmin();
  for (const name of names) {
    await admin.upsert({ name, type: 'saml', details: { metadataUrl: 'https://idp.example/m' } });
  }
  admin.resetClientProviders(offered);
  return admin;
}

const ROWS: Row[] = [
  { name: 'spur-a', enabled: true },
  { name: 'spur-b', enabled: false },
  { name: 'spur-c', enabled: true },
];
const TEMPLATE = ['COGNITO', 'Google'];

describe('WP-810b reconcileTenantProviders', () => {
  it('WP-810b AC1 AC3 takes the provider-list lock before it reads the rows, then restores enabled rows', async () => {
    const { db, statements } = fakeDb(ROWS);
    const admin = await service(['spur-a', 'spur-b', 'spur-c'], TEMPLATE);
    const logger = captureLogger();
    expect(await reconcileTenantProviders({ db, admin, logger, clock })).toEqual({
      checked: 3,
      failed: 0,
    });
    expect(statements).toHaveLength(2);
    expect(statements[0]).toContain('pg_advisory_xact_lock(hashtextextended(');
    expect(statements[0]).toContain(PROVIDER_LIST_LOCK);
    expect(statements[1]).toContain('tenant_identity_providers_for_reconcile()');
    expect(admin.snapshot().enabled).toEqual(['COGNITO', 'Google', 'spur-a', 'spur-c']);
  });

  it('WP-810b AC2 reconciling twice in a row equals reconciling once', async () => {
    const admin = await service(['spur-a', 'spur-b', 'spur-c'], TEMPLATE);
    const deps = { ...fakeDb(ROWS), admin, logger: captureLogger(), clock };
    await reconcileTenantProviders(deps);
    const once = admin.snapshot();
    await reconcileTenantProviders(deps);
    expect(admin.snapshot()).toEqual(once);
  });

  it('WP-810b AC4 SPEC-Q-1084 a disabled row still on the client is taken off', async () => {
    const admin = await service(['spur-a', 'spur-b', 'spur-c'], [...TEMPLATE, 'spur-b']);
    await reconcileTenantProviders({ ...fakeDb(ROWS), admin, logger: captureLogger(), clock });
    expect(admin.snapshot().enabled).toEqual(['COGNITO', 'Google', 'spur-a', 'spur-c']);
  });

  it('WP-810b calls setEnabled only, in name order, never upsert or remove', async () => {
    const calls: string[] = [];
    const admin: IdentityProviderAdmin = {
      upsert: vi.fn(),
      remove: vi.fn(),
      setEnabled: async (name, enabled) => {
        calls.push(`${name}:${enabled}`);
      },
    };
    await reconcileTenantProviders({ ...fakeDb(ROWS), admin, logger: captureLogger(), clock });
    expect(calls).toEqual(['spur-a:true', 'spur-b:false', 'spur-c:true']);
    expect(admin.upsert).not.toHaveBeenCalled();
    expect(admin.remove).not.toHaveBeenCalled();
  });

  it('WP-810b AC5 AC6 one failure does not stop the others; the run throws; logs carry no secret', async () => {
    const SECRET = 'oidc-secret-should-never-appear';
    const calls: string[] = [];
    const admin: IdentityProviderAdmin = {
      upsert: vi.fn(),
      remove: vi.fn(),
      setEnabled: async (name) => {
        calls.push(name);
        if (name === 'spur-a') {
          // As the Cognito adapter classifies a throttle: the AWS name in the details.
          throw new SpurError('INTERNAL', `Cognito UpdateUserPoolClient failed ${SECRET}`, {
            details: { operation: 'UpdateUserPoolClient', errorName: 'TooManyRequestsException' },
          });
        }
        if (name === 'spur-c') {
          throw new SpurError('NOT_FOUND', `Unknown identity provider ann@acme.example`);
        }
      },
    };
    const logger = captureLogger();
    const error: unknown = await reconcileTenantProviders({
      ...fakeDb(ROWS),
      admin,
      logger,
      clock,
    }).catch((e: unknown) => e);
    expect(calls).toEqual(['spur-a', 'spur-b', 'spur-c']);
    expect(isSpurError(error) && error.code).toBe('INTERNAL');
    expect((error as SpurError).details).toEqual({ checked: 3, failed: 2 });
    const failures = logger.lines.filter((l) => l.message === 'identity_provider.reconcile_failed');
    expect(failures.map((l) => l.data)).toEqual([
      { provider: 'spur-a', operation: 'enable', errorName: 'TooManyRequestsException' },
      { provider: 'spur-c', operation: 'enable', errorName: 'NOT_FOUND' },
    ]);
    const summary = logger.lines.find((l) => l.message === 'identity_provider.reconcile');
    expect(summary?.data).toEqual({ checked: 3, failed: 2, durationMs: 0 });
    const text = JSON.stringify(logger.lines);
    for (const banned of [SECRET, 'acme.example', '@', 'metadataUrl', 'https://']) {
      expect(text).not.toContain(banned);
    }
    expect(logger.lines).toHaveLength(3);
  });

  it('WP-810b AC6 REQ-CON-008 error names never quote a message', () => {
    expect(errorNameOf(new SpurError('NOT_FOUND', 'x@y.example'))).toBe('NOT_FOUND');
    expect(errorNameOf(new TypeError('details'))).toBe('TypeError');
    expect(errorNameOf('a string')).toBe('unknown');
  });

  it('WP-810b no rows: nothing is called and the run succeeds', async () => {
    const admin = await service([], TEMPLATE);
    expect(
      await reconcileTenantProviders({ ...fakeDb([]), admin, logger: captureLogger(), clock }),
    ).toEqual({ checked: 0, failed: 0 });
    expect(admin.snapshot().enabled).toEqual(TEMPLATE);
  });
});

const STACK = 'spur-staging-auth';
const STACK_ID = `arn:aws:cloudformation:eu-west-1:111111111111:stack/${STACK}/0b1c2d3e-aaaa-bbbb`;
const stackEvent = (status: string, stackId = STACK_ID, source = 'aws.cloudformation') => ({
  version: '0',
  source,
  'detail-type': 'CloudFormation Stack Status Change',
  resources: [stackId],
  detail: { 'stack-id': stackId, 'status-details': { status, 'status-reason': '' } },
});

const ENV = {
  SPUR_RUNTIME: 'aws',
  SPUR_AWS_REGION: 'eu-west-1',
  SPUR_COGNITO_USER_POOL_ID: 'eu-west-1_pool',
  SPUR_COGNITO_CONSOLE_CLIENT_ID: 'console-client',
  SPUR_AUTH_STACK_NAME: STACK,
  SPUR_DATABASE_SECRET_ARN: 'arn:aws:secretsmanager:eu-west-1:111111111111:secret:spur/x/db/app',
  SPUR_DATABASE_HOST: 'proxy.spur.invalid',
};

const fakeSecrets = () => {
  const send = vi.fn(async () => ({
    SecretString: JSON.stringify({ username: 'spur_app', password: 'pw-not-logged', port: 5432 }),
  }));
  return { send } as unknown as NonNullable<Parameters<typeof createReconcileLambda>[1]>['secrets'];
};

function lambda(reconcile: ReconcileWorker['reconcile'], secrets = fakeSecrets()) {
  const logger = captureLogger();
  const query = vi.fn(async () => ({ rows: [] }));
  const worker: ReconcileWorker = {
    reconcile,
    pool: { query } as unknown as ReconcileWorker['pool'],
    close: async () => {},
  };
  const build = vi.fn((_url: string, _logger: unknown) => worker);
  const handler = createReconcileLambda(ENV, { logger, build, secrets });
  return { handler, build, logger, query };
}

describe('WP-810b provider-reconcile Lambda entry', () => {
  it('WP-810b AC10 SPEC-Q-1085 only the auth stack and its two statuses, or the schedule, wake it', () => {
    expect(reconcileTrigger(stackEvent('UPDATE_COMPLETE'), STACK)).toBe('stack');
    expect(reconcileTrigger(stackEvent('UPDATE_ROLLBACK_COMPLETE'), STACK)).toBe('stack');
    expect(reconcileTrigger({ ...RECONCILE_SCHEDULE_EVENT }, STACK)).toBe('schedule');
    for (const status of ['CREATE_COMPLETE', 'UPDATE_IN_PROGRESS', 'DELETE_COMPLETE']) {
      expect(reconcileTrigger(stackEvent(status), STACK)).toBeNull();
    }
    const other = STACK_ID.replace(STACK, 'spur-staging-api');
    expect(reconcileTrigger(stackEvent('UPDATE_COMPLETE', other), STACK)).toBeNull();
    const prefixed = STACK_ID.replace(STACK, `${STACK}-extra`);
    expect(reconcileTrigger(stackEvent('UPDATE_COMPLETE', prefixed), STACK)).toBeNull();
    expect(
      reconcileTrigger(stackEvent('UPDATE_COMPLETE', STACK_ID, 'aws.events'), STACK),
    ).toBeNull();
    expect(
      reconcileTrigger({ source: 'aws.events', 'detail-type': 'Scheduled Event' }, STACK),
    ).toBeNull();
    expect(reconcileTrigger(null, STACK)).toBeNull();
    expect(reconcileTrigger('UPDATE_COMPLETE', STACK)).toBeNull();
  });

  it('WP-810b AC10 an ignored event makes no port call and opens no database', async () => {
    const reconcile = vi.fn(async () => ({ checked: 0, failed: 0 }));
    const secrets = fakeSecrets();
    const { handler, build, logger } = lambda(reconcile, secrets);
    const other = STACK_ID.replace(STACK, 'spur-staging-web');
    for (const event of [
      stackEvent('CREATE_COMPLETE'),
      stackEvent('UPDATE_COMPLETE', other),
      { source: 'aws.s3' },
    ]) {
      expect(await handler(event)).toEqual({ ignored: true });
    }
    expect(reconcile).not.toHaveBeenCalled();
    expect(build).not.toHaveBeenCalled();
    expect((secrets as unknown as { send: ReturnType<typeof vi.fn> }).send).not.toHaveBeenCalled();
    expect(logger.lines.map((l) => l.message)).toEqual(
      Array(3).fill('identity_provider.reconcile_ignored'),
    );
  });

  it('WP-810b AC1 the stack event and the schedule both run the reconcile; the pool opens once', async () => {
    const reconcile = vi.fn(async () => ({ checked: 2, failed: 0 }));
    const { handler, build, query } = lambda(reconcile);
    expect(await handler(stackEvent('UPDATE_COMPLETE'))).toEqual({ checked: 2, failed: 0 });
    expect(await handler({ ...RECONCILE_SCHEDULE_EVENT })).toEqual({ checked: 2, failed: 0 });
    expect(reconcile).toHaveBeenCalledTimes(2);
    expect(build).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(1);
    // The URL is built from the secret in memory and never reaches the environment.
    expect(String(build.mock.calls[0]?.[0])).toMatch(/^postgres:\/\/spur_app:/);
    expect(process.env.SPUR_DATABASE_URL).toBeUndefined();
  });

  it('WP-810b AC5 a failed run makes the handler report an error', async () => {
    const failure = new SpurError('INTERNAL', 'Identity provider reconcile failed for 1 of 2');
    const { handler } = lambda(async () => Promise.reject(failure));
    await expect(handler({ ...RECONCILE_SCHEDULE_EVENT })).rejects.toBe(failure);
  });

  it('WP-810b a pool that cannot log in is closed and the event fails; the next one retries', async () => {
    const secrets = fakeSecrets();
    const logger = captureLogger();
    const close = vi.fn(async () => {});
    let attempts = 0;
    const handler = createReconcileLambda(ENV, {
      logger,
      secrets,
      build: () => ({
        reconcile: async () => ({ checked: 0, failed: 0 }),
        pool: {
          query: async () => {
            attempts += 1;
            if (attempts === 1) throw new Error('connect ECONNREFUSED');
            return { rows: [] };
          },
        } as unknown as ReconcileWorker['pool'],
        close,
      }),
    });
    await expect(handler({ ...RECONCILE_SCHEDULE_EVENT })).rejects.toThrow(/ECONNREFUSED/);
    expect(close).toHaveBeenCalledTimes(1);
    expect(await handler({ ...RECONCILE_SCHEDULE_EVENT })).toEqual({ checked: 0, failed: 0 });
  });

  it('WP-810b Q-692 the environment is checked at start; a database URL is refused', () => {
    expect(() =>
      createReconcileLambda({ ...ENV, SPUR_DATABASE_URL: 'postgres://u:p@h/spur' }),
    ).toThrow(/SPUR_DATABASE_URL/);
    for (const name of ['SPUR_AUTH_STACK_NAME', 'SPUR_COGNITO_CONSOLE_CLIENT_ID', 'SPUR_RUNTIME']) {
      const source: Record<string, string | undefined> = { ...ENV, [name]: undefined };
      expect(() => createReconcileLambda(source)).toThrow(new RegExp(name));
    }
    expect(() => createReconcileLambda({ ...ENV, SPUR_RUNTIME: 'local' })).toThrow(/SPUR_RUNTIME/);
  });

  it('WP-810b the default worker is built on the Cognito adapter without connecting', () => {
    // With the CA file: the option reaches the URL builder; nothing connects at start.
    expect(() =>
      createReconcileLambda({ ...ENV, SPUR_DATABASE_CA_FILE: '/var/task/certs/ca.pem' }),
    ).not.toThrow();
  });

  it('WP-810b buildReconcileWorker opens a verified-TLS pool lazily and refuses TLS off', async () => {
    const admin = await service([], TEMPLATE);
    const config = {
      databaseUrl: 'postgres://spur_app:pw@proxy.spur.invalid:5432/spur?sslmode=verify-full',
      region: 'eu-west-1',
      userPoolId: 'eu-west-1_pool',
      clientId: 'console-client',
    };
    const worker = buildReconcileWorker(config, captureLogger(), admin);
    expect(typeof worker.reconcile).toBe('function');
    await worker.close();
    expect(() =>
      buildReconcileWorker(
        { ...config, databaseUrl: 'postgres://u:p@h/spur?sslmode=disable' },
        captureLogger(),
      ),
    ).toThrow(/TLS/);
  });
});
