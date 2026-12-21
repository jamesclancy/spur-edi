import { MemorySecretStore } from '@spur/adapters-local';
import { SpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { resolveSecrets, validateSecretInput } from '../src/secrets.ts';
import { testChannel } from '../src/test-connection.ts';
import { createStaticSecretStore } from '../testing/index.ts';
import { captureLogger, inboundChannel, PASSWORD, SECRET_REF, setup } from './helpers.ts';

const fields = [
  { name: 'password', required: true },
  { name: 'privateKey', required: false },
] as const;

async function rejection(promise: Promise<unknown>): Promise<SpurError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SpurError) return error;
    throw error;
  }
  throw new Error('expected a SpurError');
}

describe('resolveSecrets', () => {
  it('REQ-CH-004 reads only through the SecretStore port and returns declared fields', async () => {
    const store = createStaticSecretStore({
      [SECRET_REF]: { password: PASSWORD, privateKey: 'k', stray: 'x' },
    });
    const secrets = await resolveSecrets(inboundChannel(), store, { secretFields: fields });
    expect(secrets).toEqual({ password: PASSWORD, privateKey: 'k' });
    expect(store.reads).toEqual([SECRET_REF]);
  });

  it('REQ-SEC-003 a missing required field fails with CONFIG_INVALID naming the field, not a value', async () => {
    const store = createStaticSecretStore({ [SECRET_REF]: { privateKey: PASSWORD } });
    const error = await rejection(
      resolveSecrets(inboundChannel(), store, { secretFields: fields }),
    );
    expect(error.code).toBe('CONFIG_INVALID');
    expect(error.details).toMatchObject({ missing: ['password'] });
    expect(JSON.stringify({ m: error.message, d: error.details, s: error.stack })).not.toContain(
      PASSWORD,
    );
  });

  it('REQ-CON-008 no secret value appears in any log line or error during resolution', async () => {
    const logger = captureLogger();
    const store = new MemorySecretStore({ logger });
    await store.put(SECRET_REF, { privateKey: PASSWORD });
    const errors: unknown[] = [];
    for (const channel of [inboundChannel(), { ...inboundChannel(), secretRef: 'channel/none' }]) {
      try {
        await resolveSecrets(channel, store, { secretFields: fields });
      } catch (error) {
        errors.push(error);
      }
    }
    await store.put(SECRET_REF, { password: PASSWORD, privateKey: PASSWORD });
    await resolveSecrets(inboundChannel(), store, { secretFields: fields });
    const s = setup();
    s.remote.failure = 'auth';
    const tested = await testChannel(inboundChannel(), {
      registry: s.registry,
      secrets: store,
      clock: s.clock,
      logger,
    });
    expect(errors).toHaveLength(2);
    const dump = JSON.stringify({
      lines: logger.lines,
      errors: errors.map((e) =>
        e instanceof SpurError ? { m: e.message, d: e.details, s: e.stack } : String(e),
      ),
      tested,
    });
    expect(dump).not.toContain(PASSWORD);
    expect(logger.lines.length).toBeGreaterThan(0);
  });

  it('REQ-CH-004 an unknown secret ref fails with CONFIG_INVALID', async () => {
    const error = await rejection(
      resolveSecrets(inboundChannel(), createStaticSecretStore(), { secretFields: fields }),
    );
    expect(error.code).toBe('CONFIG_INVALID');
  });

  it('REQ-CH-004 a channel without secretRef fails when the adapter needs secrets', async () => {
    const { secretRef: _omit, ...noRef } = inboundChannel();
    const error = await rejection(
      resolveSecrets(noRef, createStaticSecretStore(), { secretFields: fields }),
    );
    expect(error.code).toBe('CONFIG_INVALID');
    expect(error.details).toMatchObject({ missing: ['password'] });
    expect(
      await resolveSecrets(noRef, createStaticSecretStore(), {
        secretFields: [{ name: 'privateKey', required: false }],
      }),
    ).toEqual({});
  });

  it('REQ-CH-004 an adapter without secret fields reads nothing', async () => {
    const store = createStaticSecretStore();
    expect(await resolveSecrets(inboundChannel(), store, { secretFields: [] })).toEqual({});
    expect(store.reads).toEqual([]);
  });

  it('REQ-CH-004 passes other SecretStore failures through', async () => {
    const store = createStaticSecretStore();
    store.get = async () => {
      throw new SpurError('INTERNAL', 'store down');
    };
    const error = await rejection(
      resolveSecrets(inboundChannel(), store, { secretFields: fields }),
    );
    expect(error.code).toBe('INTERNAL');
  });
});

describe('validateSecretInput', () => {
  it('REQ-CH-004 accepts a value with every required field', () => {
    const { registry } = setup();
    expect(validateSecretInput(registry, 'fake', { password: PASSWORD })).toEqual({
      password: PASSWORD,
    });
  });

  it('REQ-SEC-003 rejects missing, unknown and non-string fields, naming fields only', () => {
    const { registry } = setup();
    const cases: unknown[] = [
      {},
      { password: PASSWORD, other: PASSWORD },
      { password: 7 },
      null,
      [],
    ];
    for (const value of cases) {
      let error: unknown;
      try {
        validateSecretInput(registry, 'fake', value);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(SpurError);
      expect((error as SpurError).code).toBe('CONFIG_INVALID');
      expect(JSON.stringify((error as SpurError).toJSON())).not.toContain(PASSWORD);
    }
    expect(() => validateSecretInput(registry, 'nope', { password: 'x' })).toThrow(SpurError);
  });
});
