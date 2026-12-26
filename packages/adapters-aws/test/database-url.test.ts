import type { GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import type { Logger } from '@spur/adapters-local';
import { connectionConfigFor } from '@spur/db';
import { describe, expect, it } from 'vitest';
import {
  databaseUrlFromSecret,
  invalidateDatabaseUrl,
  isDatabaseAuthFailure,
  openWithDatabaseSecret,
} from '../src/index.ts';

// WP-604b deliverable 2 (Q-692): the database URL is built in memory from the application-role
// secret, once per container. The secret below is a placeholder, not a credential.

const PASSWORD = 'Db-pa55/word:with@chars';
const HOST = 'spur-test.proxy-abc.eu-west-1.rds.amazonaws.com';
let arnCount = 0;
const newArn = () =>
  `arn:aws:secretsmanager:eu-west-1:123456789012:secret:spur/test/db-app-${++arnCount}`;

function fakeClient(secret: unknown) {
  const sent: GetSecretValueCommand[] = [];
  return {
    sent,
    client: {
      send: async (command: GetSecretValueCommand) => {
        sent.push(command);
        if (secret instanceof Error) throw secret;
        return { SecretString: JSON.stringify(secret) };
      },
    },
  };
}

function spyLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const log = (level: string) => (message: string, data?: Record<string, unknown>) =>
    lines.push(JSON.stringify({ level, message, ...data }));
  return { logger: { info: log('info'), warn: log('warn'), error: log('error') }, lines };
}

describe('databaseUrlFromSecret (WP-604b deliverable 2)', () => {
  it('Q-692 REQ-SEC-004 AC7 builds a verified-TLS URL that connectionConfigFor(aws) accepts', async () => {
    const { client } = fakeClient({ username: 'spur_app', password: PASSWORD, dbname: 'spur' });
    const url = await databaseUrlFromSecret(newArn(), HOST, { client });
    expect(
      url.startsWith(`postgres://spur_app:${encodeURIComponent(PASSWORD)}@${HOST}:5432/spur`),
    ).toBe(true);
    expect(new URL(url).searchParams.get('sslmode')).toBe('verify-full');
    expect(decodeURIComponent(new URL(url).password)).toBe(PASSWORD);
    expect(connectionConfigFor('aws', url)).toEqual({ connectionString: url, ssl: true });
  });

  it('Q-692 AC7 reads the secret once across calls in the same container', async () => {
    const arn = newArn();
    const { client, sent } = fakeClient({ username: 'spur_app', password: PASSWORD, port: 6543 });
    const [a, b] = await Promise.all([
      databaseUrlFromSecret(arn, HOST, { client }),
      databaseUrlFromSecret(arn, HOST, { client }),
    ]);
    const c = await databaseUrlFromSecret(arn, HOST, { client });
    expect(a).toBe(b);
    expect(c).toBe(a);
    expect(a).toContain(`@${HOST}:6543/spur?`);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.input).toEqual({ SecretId: arn });
  });

  it('Q-692 REQ-SEC-004 AC7 no log line or error contains the password', async () => {
    const { logger, lines } = spyLogger();
    const { client } = fakeClient({ username: 'spur_app', password: PASSWORD });
    await databaseUrlFromSecret(newArn(), HOST, { client, logger });
    expect(lines.length).toBeGreaterThan(0);
    // A secret without a password is refused naming the field, never echoing the secret.
    const bad = fakeClient({ username: 'spur_app', pass: PASSWORD });
    const error = await databaseUrlFromSecret(newArn(), HOST, { client: bad.client, logger }).then(
      () => undefined,
      (e: unknown) => e as { code: string; message: string; details?: unknown },
    );
    expect(error?.code).toBe('CONFIG_INVALID');
    const text = JSON.stringify([lines, error?.message, error?.details]);
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toContain(encodeURIComponent(PASSWORD));
  });

  it('Q-692 a failed read is not cached, so the next call reads again', async () => {
    const arn = newArn();
    const failing = fakeClient(
      Object.assign(new Error(`echoes ${PASSWORD}`), { name: 'ThrottlingException' }),
    );
    const error = await databaseUrlFromSecret(arn, HOST, { client: failing.client }).then(
      () => undefined,
      (e: unknown) => e as { message: string; details?: unknown },
    );
    expect(JSON.stringify([error?.message, error?.details])).not.toContain(PASSWORD);
    const { client } = fakeClient({ username: 'spur_app', password: PASSWORD });
    expect(await databaseUrlFromSecret(arn, HOST, { client })).toContain(HOST);
  });

  it('REQ-CON-003 a host that is not a host name is CONFIG_INVALID before any read', async () => {
    const { client, sent } = fakeClient({ username: 'spur_app', password: PASSWORD });
    await expect(databaseUrlFromSecret(newArn(), 'host/../x', { client })).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
    expect(sent).toEqual([]);
  });
});

describe('databaseUrlFromSecret after a rotation (Q-692)', () => {
  const ROTATED = 'Rotated-pa55word-692';

  /** A client whose secret changes after the first read, as a single-user rotation does. */
  function rotatingClient() {
    const reads: string[] = [];
    let current = PASSWORD;
    return {
      reads,
      rotate: () => {
        current = ROTATED;
      },
      client: {
        send: async () => {
          reads.push(current);
          return { SecretString: JSON.stringify({ username: 'spur_app', password: current }) };
        },
      },
    };
  }
  const refused = () =>
    Object.assign(new Error('password authentication failed'), { code: '28P01' });

  it('Q-692 invalidateDatabaseUrl makes the next call read the secret again', async () => {
    const arn = newArn();
    const { client, reads, rotate } = rotatingClient();
    await databaseUrlFromSecret(arn, HOST, { client });
    rotate();
    expect(await databaseUrlFromSecret(arn, HOST, { client })).toContain(
      encodeURIComponent(PASSWORD),
    );
    invalidateDatabaseUrl(arn, HOST, { client });
    expect(await databaseUrlFromSecret(arn, HOST, { client })).toContain(ROTATED);
    expect(reads).toEqual([PASSWORD, ROTATED]);
  });

  it('Q-692 on an authentication failure the pool is opened once more with the re-read secret', async () => {
    const arn = newArn();
    const { client, reads, rotate } = rotatingClient();
    await databaseUrlFromSecret(arn, HOST, { client });
    rotate();
    const opened: string[] = [];
    const pool = await openWithDatabaseSecret(
      arn,
      HOST,
      async (url) => {
        opened.push(decodeURIComponent(new URL(url).password));
        if (!url.includes(ROTATED)) throw refused();
        return { url };
      },
      { client },
    );
    expect(opened).toEqual([PASSWORD, ROTATED]);
    expect(pool.url).toContain(ROTATED);
    expect(reads).toEqual([PASSWORD, ROTATED]);
  });

  it('Q-692 a second refusal or any other failure is thrown, with one re-read at most', async () => {
    const arn = newArn();
    const { client, reads } = rotatingClient();
    await expect(
      openWithDatabaseSecret(
        arn,
        HOST,
        async () => {
          throw refused();
        },
        { client },
      ),
    ).rejects.toMatchObject({ code: '28P01' });
    expect(reads).toHaveLength(2);
    const other = newArn();
    const second = rotatingClient();
    await expect(
      openWithDatabaseSecret(
        other,
        HOST,
        async () => {
          throw Object.assign(new Error('connect'), { code: 'ECONNREFUSED' });
        },
        { client: second.client },
      ),
    ).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    expect(second.reads).toHaveLength(1);
    expect(isDatabaseAuthFailure({ code: '28000' })).toBe(true);
    expect(isDatabaseAuthFailure(null)).toBe(false);
  });
});
