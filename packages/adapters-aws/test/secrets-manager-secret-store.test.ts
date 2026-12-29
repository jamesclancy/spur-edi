import {
  CreateSecretCommand,
  DeleteSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
  type SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import type { Logger } from '@spur/adapters-local';
import { SpurError } from '@spur/domain';
import type { SecretStore } from '@spur/ports';
import { expectSpurError } from '@spur/ports/contract';
import { describe, expect, it } from 'vitest';
import { SecretsManagerSecretStore } from '../src/index.ts';

// Request shapes and error mapping with a hand-written client fake (Q-697); the SecretStore
// contract suite runs against moto in test/int/moto-contracts.int.test.ts.

const SECRET = { username: 'sftp-user-4410', password: 'Top-s3cret-Pa55word' };
const PREFIX = 'spur/test/channels/';

const awsError = (name: string, status?: number) =>
  Object.assign(new Error(`echoes ${SECRET.password}`), {
    name,
    $metadata: status === undefined ? {} : { httpStatusCode: status },
  });

function storeWith(respond: (command: unknown) => unknown, alertPrefix?: string) {
  const sent: unknown[] = [];
  const lines: string[] = [];
  const log = (level: string) => (message: string, data?: Record<string, unknown>) =>
    lines.push(JSON.stringify({ level, message, ...data }));
  const logger: Logger = { info: log('info'), warn: log('warn'), error: log('error') };
  const client = {
    send: async (command: unknown) => {
      sent.push(command);
      const result = respond(command);
      if (result instanceof Error) throw result;
      return result;
    },
  } as unknown as SecretsManagerClient;
  const store = new SecretsManagerSecretStore({
    client,
    prefix: PREFIX,
    ...(alertPrefix === undefined ? {} : { alertPrefix }),
    kmsKeyId: 'alias/spur-test',
    logger,
  });
  return { store, sent, lines };
}

/** Every error message and detail the call produced, serialized. */
async function errorText(promise: Promise<unknown>): Promise<string> {
  const error = (await promise.then(
    () => undefined,
    (e: unknown) => e,
  )) as { message: string; details?: unknown };
  return JSON.stringify({ message: error.message, details: error.details });
}

describe('SecretsManagerSecretStore (WP-604)', () => {
  it('REQ-SEC-003 AC1 put writes a new version under the prefix and get parses it', async () => {
    const { store, sent } = storeWith((c) =>
      c instanceof GetSecretValueCommand ? { SecretString: JSON.stringify(SECRET) } : {},
    );
    expect(await store.put('channel/acme/c1', SECRET)).toBe('channel/acme/c1');
    expect(await store.get('channel/acme/c1')).toEqual(SECRET);
    expect(sent.map((c) => (c as { input: unknown }).input)).toEqual([
      { SecretId: 'spur/test/channels/acme/c1', SecretString: JSON.stringify(SECRET) },
      { SecretId: 'spur/test/channels/acme/c1' },
    ]);
  });

  it('REQ-SEC-003 AC1 put creates an absent secret with the configured KMS key', async () => {
    let puts = 0;
    const { store, sent } = storeWith((c) => {
      if (c instanceof PutSecretValueCommand && puts++ === 0) {
        return awsError('ResourceNotFoundException', 400);
      }
      return {};
    });
    await store.put('channel/acme/c1', SECRET);
    expect(sent[1]).toBeInstanceOf(CreateSecretCommand);
    expect((sent[1] as CreateSecretCommand).input).toEqual({
      Name: 'spur/test/channels/acme/c1',
      SecretString: JSON.stringify(SECRET),
      KmsKeyId: 'alias/spur-test',
    });
  });

  it('REQ-SEC-003 a create that races another writer writes a new version instead', async () => {
    let puts = 0;
    const { store, sent } = storeWith((c) => {
      if (c instanceof PutSecretValueCommand && puts++ === 0) {
        return awsError('ResourceNotFoundException', 400);
      }
      if (c instanceof CreateSecretCommand) return awsError('ResourceExistsException', 400);
      return {};
    });
    await store.put('channel/acme/c1', SECRET);
    expect(sent.map((c) => c?.constructor.name)).toEqual([
      'PutSecretValueCommand',
      'CreateSecretCommand',
      'PutSecretValueCommand',
    ]);
  });

  it('REQ-CH-004 AC1 get of an unknown ref is NOT_FOUND', async () => {
    const { store } = storeWith(() => awsError('ResourceNotFoundException', 400));
    await expectSpurError(store.get('channel/unknown'), 'NOT_FOUND');
  });

  it('REQ-SEC-003 AC2 a ref outside the configured prefix is CONFIG_INVALID and sends nothing', async () => {
    const { store, sent } = storeWith(() => ({}));
    for (const ref of ['db/app', 'spur/prod/channels/acme', 'arn:aws:secretsmanager:x', '../db']) {
      await expectSpurError(store.get(ref), 'CONFIG_INVALID');
      await expectSpurError(store.put(ref, SECRET), 'CONFIG_INVALID');
    }
    expect(store.secretName('channel/acme/c1')).toBe('spur/test/channels/acme/c1');
    expect(sent).toEqual([]);
  });

  it('WP-713 AC9 Q-806 alert/ refs map to the alert prefix through the SecretStore port', async () => {
    const stored = new Map<string, string>();
    const { store, sent } = storeWith((c) => {
      const input = (c as { input: { SecretId: string; SecretString?: string } }).input;
      if (c instanceof PutSecretValueCommand) stored.set(input.SecretId, input.SecretString ?? '');
      return c instanceof GetSecretValueCommand ? { SecretString: stored.get(input.SecretId) } : {};
    }, 'spur/test/alerts/');
    const port: SecretStore = store;
    const ref = 'alert/0190a000-0000-7000-8000-00000000000a/0190a000-0000-7000-8000-0000000000f1';
    expect(await port.put(ref, { url: 'https://hooks.example.com/x' })).toBe(ref);
    expect(await port.get(ref)).toEqual({ url: 'https://hooks.example.com/x' });
    const ids = sent.map((c) => (c as { input: { SecretId: string } }).input.SecretId);
    expect(new Set(ids)).toEqual(new Set([`spur/test/alerts/${ref.slice('alert/'.length)}`]));
    // Channel refs keep their own prefix; no alert ref reaches it.
    expect(store.secretName('channel/acme/c1')).toBe('spur/test/channels/acme/c1');
  });

  it('WP-713 AC9 Q-806 without an alert prefix an alert/ ref is CONFIG_INVALID and sends nothing', async () => {
    const { store, sent } = storeWith(() => ({}));
    await expectSpurError(store.get('alert/acme/r1'), 'CONFIG_INVALID');
    await expectSpurError(store.put('alert/acme/r1', SECRET), 'CONFIG_INVALID');
    expect(sent).toEqual([]);
  });

  it('WP-811 CR-092 webhook/ refs map to the webhook prefix only when it is configured', () => {
    const ref = 'webhook/0190a000-0000-7000-8000-00000000000a/0190a000-0000-7000-8000-0000000000f1';
    const store = new SecretsManagerSecretStore({
      client: {} as SecretsManagerClient,
      prefix: PREFIX,
      webhookPrefix: 'spur/test/webhooks/',
      kmsKeyId: 'alias/spur-test',
    });
    expect(store.secretName(ref)).toBe(`spur/test/webhooks/${ref.slice('webhook/'.length)}`);
    expect(() => store.secretName('alert/acme/r1')).toThrow(SpurError);
    const { store: without } = storeWith(() => ({}), 'spur/test/alerts/');
    expect(() => without.secretName(ref)).toThrow(SpurError);
  });

  it('REQ-SEC-003 AC2 REQ-CON-008 no error or log line contains a secret value', async () => {
    const failures = [
      awsError('AccessDeniedException', 400),
      awsError('ThrottlingException', 400),
      awsError('InternalServiceError', 500),
      awsError('InvalidRequestException', 400),
    ];
    const texts: string[] = [];
    for (const failure of failures) {
      const { store, lines } = storeWith(() => failure);
      texts.push(await errorText(store.put('channel/acme/c1', SECRET)), ...lines);
    }
    const malformed = storeWith(() => ({ SecretString: `not json ${SECRET.password}` }));
    texts.push(await errorText(malformed.store.get('channel/acme/c1')), ...malformed.lines);
    const { store, lines } = storeWith(() => ({ SecretString: JSON.stringify(SECRET) }));
    await store.put('channel/acme/c1', SECRET);
    await store.get('channel/acme/c1');
    texts.push(
      await errorText(store.put('channel/x', { port: 22 } as unknown as Record<string, string>)),
      ...lines,
    );
    expect(lines.length).toBeGreaterThan(0);
    for (const text of texts) {
      expect(text).not.toContain(SECRET.password);
      expect(text).not.toContain(SECRET.username);
    }
  });

  it('REQ-CON-004 errors are classified as in Q-019', async () => {
    const cases: [Error, string, boolean][] = [
      [awsError('AccessDeniedException', 400), 'INTERNAL', true],
      [awsError('ThrottlingException', 400), 'INTERNAL', true],
      [awsError('InternalServiceError', 500), 'INTERNAL', true],
      [awsError('InvalidParameterException', 400), 'CONFIG_INVALID', false],
      [Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }), 'INTERNAL', true],
    ];
    for (const [failure, code, retryable] of cases) {
      const { store } = storeWith(() => failure);
      const error = await store.get('channel/acme/c1').catch((e: unknown) => e);
      expect(error, failure.name).toMatchObject({ code, retryable });
    }
    const denied = storeWith(() => awsError('AccessDeniedException', 400));
    expect(await errorText(denied.store.get('channel/a'))).toContain('was not allowed');
  });

  it('REQ-DB-006 a stored value that is not a JSON object of strings is CONFIG_INVALID', async () => {
    for (const SecretString of [undefined, '[1]', '{"port":22}']) {
      const { store } = storeWith(() => ({ SecretString }));
      await expectSpurError(store.get('channel/acme/c1'), 'CONFIG_INVALID');
    }
  });

  it('REQ-CON-003 invalid options are CONFIG_INVALID', () => {
    const client = {} as SecretsManagerClient;
    for (const options of [
      { prefix: 'spur/test/channels', kmsKeyId: 'k' },
      { prefix: 'spur/test/channels/', kmsKeyId: '' },
    ]) {
      expect(() => new SecretsManagerSecretStore({ client, ...options })).toThrow(
        expect.objectContaining({ code: 'CONFIG_INVALID' }),
      );
    }
  });
});

/** What Secrets Manager answers for a secret already scheduled for deletion. */
const markedForDeletion = () =>
  Object.assign(
    new Error("You can't perform this operation on the secret because it was marked for deletion."),
    { name: 'InvalidRequestException', $metadata: { httpStatusCode: 400 } },
  );

describe('SecretsManagerSecretStore.delete (WP-802, CR-088)', () => {
  it('WP-802 AC2 schedules deletion with the 7-day recovery window and never force deletes', async () => {
    const { store, sent, lines } = storeWith(() => ({}), 'spur/test/alerts/');
    await expect(store.delete('channel/acme/c1')).resolves.toBeUndefined();
    await expect(store.delete('alert/acme/r1')).resolves.toBeUndefined();
    expect(sent).toHaveLength(2);
    for (const command of sent) expect(command).toBeInstanceOf(DeleteSecretCommand);
    expect(sent.map((c) => (c as DeleteSecretCommand).input)).toEqual([
      { SecretId: 'spur/test/channels/acme/c1', RecoveryWindowInDays: 7 },
      { SecretId: 'spur/test/alerts/acme/r1', RecoveryWindowInDays: 7 },
    ]);
    for (const command of sent) {
      expect((command as DeleteSecretCommand).input).not.toHaveProperty(
        'ForceDeleteWithoutRecovery',
      );
    }
    expect(lines.map((l) => JSON.parse(l).message)).toEqual(['secret.deleted', 'secret.deleted']);
  });

  it('WP-802 AC1 CR-088 deleting an unknown ref or one already scheduled for deletion is a no-op', async () => {
    for (const failure of [awsError('ResourceNotFoundException', 400), markedForDeletion()]) {
      const { store, sent } = storeWith(() => failure);
      await expect(store.delete('channel/acme/c1')).resolves.toBeUndefined();
      expect(sent).toHaveLength(1);
    }
  });

  it('WP-802 AC1 CR-088 get of a secret scheduled for deletion is NOT_FOUND', async () => {
    const { store } = storeWith(() => markedForDeletion());
    await expectSpurError(store.get('channel/acme/c1'), 'NOT_FOUND');
  });

  it('WP-802 AC2 an InvalidRequestException that is not about deletion is still an error', async () => {
    const { store } = storeWith(() => awsError('InvalidRequestException', 400));
    await expectSpurError(store.delete('channel/acme/c1'), 'CONFIG_INVALID');
    await expectSpurError(store.get('channel/acme/c1'), 'CONFIG_INVALID');
  });

  it('WP-802 REQ-SEC-003 a ref outside the prefixes is CONFIG_INVALID and sends nothing', async () => {
    const { store, sent } = storeWith(() => ({}));
    for (const ref of ['db/app', 'alert/acme/r1', 'arn:aws:secretsmanager:x', '../db', '']) {
      await expectSpurError(store.delete(ref), 'CONFIG_INVALID');
    }
    expect(sent).toEqual([]);
  });

  it('WP-802 REQ-SEC-003 REQ-CON-008 failed deletes are classified and never echo a value', async () => {
    const cases: [Error, string, boolean][] = [
      [awsError('AccessDeniedException', 400), 'INTERNAL', true],
      [awsError('ThrottlingException', 400), 'INTERNAL', true],
      [awsError('InternalServiceError', 500), 'INTERNAL', true],
    ];
    for (const [failure, code, retryable] of cases) {
      const { store, lines } = storeWith(() => failure);
      const error = await store.delete('channel/acme/c1').catch((e: unknown) => e);
      expect(error, failure.name).toMatchObject({ code, retryable });
      const text = await errorText(store.delete('channel/acme/c1'));
      for (const seen of [text, ...lines]) expect(seen).not.toContain(SECRET.password);
      expect(lines.some((l) => JSON.parse(l).message === 'secret.failed')).toBe(true);
    }
  });
});
