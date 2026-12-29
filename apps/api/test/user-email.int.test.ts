import { randomBytes } from 'node:crypto';
import {
  createMemoryTrackingStore,
  MemoryBlobStore,
  MemoryConfigSnapshots,
  MemorySearchIndex,
} from '@spur/adapters-local';
import {
  createAuditRepository,
  createDbClient,
  createIdentityRepository,
  createMembersRepository,
  type DbClient,
  migrateUp,
  SEED_USERS,
  seed,
} from '@spur/db';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { dbAuditWriter } from '../src/audit.ts';
import { createAuthenticator, PROFILE_REFRESH_MS } from '../src/auth.ts';
import { createApiServer } from '../src/server.ts';
import { realSources } from '../src/sources/index.ts';
import { databaseMfaPolicy } from '../src/sources/tenant-settings.ts';
import { captureLogger, channelDeps, FakeUserinfo, gql, NOW, sign, verifier } from './fakes.ts';

// CR-039 section 4 and WP-532 AC2, AC4, AC5 and AC8 end to end: tokens from the test issuer, a
// fake userinfo, a fake clock, Testcontainers Postgres as spur_app and the real inviteUser.
const env = inject('env');
const ADMIN_SUB = SEED_USERS[0]?.oidcSubject as string;

let owner: DbClient;
let app: DbClient;
let yoga: ReturnType<typeof createApiServer>;
let now = NOW.getTime();
const clock = { now: () => new Date(now) };
const userinfo = new FakeUserinfo();
/** Per-subject userinfo answers; subjects not listed answer with the token's claims. */
const answers = new Map<string, { email?: string; emailVerified?: boolean; name?: string }>();
userinfo.answer = async (token, subject) => {
  const answer = answers.get(subject);
  if (answer === undefined) {
    const fallback = new FakeUserinfo();
    return fallback.fetchUserinfo(token, subject);
  }
  return { subject, ...answer };
};

beforeAll(async () => {
  const database = `spur_email_${randomBytes(6).toString('hex')}`;
  const base = { host: env.pg.host, port: env.pg.port };
  const admin = new pg.Client({
    ...base,
    database: 'postgres',
    user: 'postgres',
    password: env.pg.superuserPassword,
  });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${database} OWNER spur_owner`);
  await admin.end();
  owner = createDbClient({ ...base, database, user: 'spur_owner', password: env.pg.ownerPassword });
  const migrator = await owner.pool.connect();
  await migrateUp(migrator);
  migrator.release();
  await seed(owner.db);
  app = createDbClient({ ...base, database, user: 'spur_app', password: env.pg.appPassword });
  yoga = createApiServer({
    authenticator: createAuthenticator({
      verifier,
      repo: createIdentityRepository(app.db),
      clock,
      userinfo,
      profiles: createMembersRepository(app.db),
      mfaPolicy: databaseMfaPolicy(app.db),
    }),
    clock,
    production: false,
    blobs: new MemoryBlobStore({ clock }),
    auditWriter: dbAuditWriter(createAuditRepository(app.db)),
    sources: realSources({
      ...channelDeps(),
      db: app.db,
      tracking: createMemoryTrackingStore({ clock }),
      blobs: new MemoryBlobStore({ clock }),
      search: new MemorySearchIndex(),
      snapshots: new MemoryConfigSnapshots(),
      clock,
    }),
    logger: captureLogger(),
    ready: async () => true,
  });
});
afterAll(async () => {
  await app?.close();
  await owner?.close();
});

/** Signs in as a subject; the token itself may claim any email. */
async function signIn(sub: string, claims: Record<string, unknown> = {}) {
  const token = await sign({ sub, exp: Math.floor(now / 1000) + 3600, ...claims });
  const { body } = await gql(yoga, '{ me { user { id email name } } }', {
    authorization: `Bearer ${token}`,
  });
  expect(body.errors).toBeUndefined();
  return body.data.me.user as { id: string; email: string; name: string };
}

const INVITE = `mutation ($email: String!) {
  inviteUser(email: $email, role: VIEWER) {
    invitation { email } membership { role user { id } } errors { code message field }
  }
}`;
async function invite(email: string) {
  const token = await sign({
    sub: ADMIN_SUB,
    email: 'admin@spur.local',
    exp: Math.floor(now / 1000) + 3600,
  });
  const { body } = await gql(
    yoga,
    INVITE,
    { authorization: `Bearer ${token}`, 'x-spur-tenant': 'acme' },
    { email },
  );
  expect(body.errors).toBeUndefined();
  return body.data.inviteUser;
}

const storedEmail = async (id: string) => {
  const { rows } = await owner.db.execute(sql`SELECT email FROM app_user WHERE id = ${id}::uuid`);
  return rows[0]?.email;
};

describe('CR-039 REQ-SEC-013 verified email and inviteUser', () => {
  it('CR-039 WP-532 AC2 REQ-SEC-013 an unverified email is never matched by inviteUser', async () => {
    // CR-089: an address nobody signed in with gets an invitation by email.
    const nobody = await invite('nobody-at-all@x.test');
    expect(nobody).toEqual({
      invitation: { email: 'nobody-at-all@x.test' },
      membership: null,
      errors: [],
    });

    answers.set('sub-unverified', { email: 'victim@x.test', emailVerified: false, name: 'U' });
    answers.set('sub-silent', { email: 'silent@x.test', name: 'S' });
    const u = await signIn('sub-unverified', { email: 'victim@x.test', email_verified: true });
    const s = await signIn('sub-silent', { email: 'silent@x.test' });
    expect(await storedEmail(u.id)).toBe('');
    expect(await storedEmail(s.id)).toBe('');
    for (const address of ['victim@x.test', 'silent@x.test']) {
      const result = await invite(address);
      // The same answer as for an address nobody signed in with (CR-039 section 4, CR-089).
      expect(result).toEqual({ invitation: { email: address }, membership: null, errors: [] });
    }
  });

  it('CR-039 WP-532 AC4 REQ-SEC-013 a Cognito-shaped token gets its email from userinfo and is invited in any case', async () => {
    answers.set('sub-cognito', { email: 'Cognito.User@X.test', emailVerified: true, name: 'Cog' });
    const user = await signIn('sub-cognito', { email: undefined, name: undefined });
    expect(user).toMatchObject({ email: 'Cognito.User@X.test', name: 'Cog' });
    const result = await invite('cognito.user@x.TEST');
    expect(result).toEqual({
      invitation: null,
      membership: { role: 'VIEWER', user: { id: user.id } },
      errors: [],
    });
  });

  it('CR-039 WP-532 AC5 after 24 hours a changed verified address replaces the old one', async () => {
    answers.set('sub-mover', { email: 'old-home@x.test', emailVerified: true, name: 'Mover' });
    const user = await signIn('sub-mover');
    expect(await storedEmail(user.id)).toBe('old-home@x.test');
    answers.set('sub-mover', { email: 'new-home@x.test', emailVerified: true, name: 'Mover' });
    const calls = userinfo.calls.length;
    now += 60 * 60 * 1000;
    await signIn('sub-mover');
    // Within 24 hours: no userinfo call (CR-039 open point 3).
    expect(userinfo.calls.length - calls).toBe(0);
    expect(await storedEmail(user.id)).toBe('old-home@x.test');
    now += PROFILE_REFRESH_MS;
    await signIn('sub-mover');
    expect(await storedEmail(user.id)).toBe('new-home@x.test');
    expect((await invite('old-home@x.test')).membership).toBeNull();
    expect((await invite('new-home@x.test')).membership.user.id).toBe(user.id);
  });

  it('CR-039 WP-532 AC8 Q-213 two users with the same verified email answer CONFLICT', async () => {
    answers.set('sub-twin-1', { email: 'twin@x.test', emailVerified: true });
    answers.set('sub-twin-2', { email: 'Twin@X.test', emailVerified: true });
    await signIn('sub-twin-1');
    await signIn('sub-twin-2');
    const result = await invite('twin@x.test');
    expect(result.membership).toBeNull();
    expect(result.errors.map((e: { code: string }) => e.code)).toEqual(['CONFLICT']);
  });
});
