import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createMemoryTrackingStore,
  MemoryBlobStore,
  MemoryConfigSnapshots,
  MemoryMailer,
  MemorySearchIndex,
  smtpMailerFromEnv,
} from '@spur/adapters-local';
import {
  createAuditRepository,
  createDbClient,
  createIdentityRepository,
  createMembersRepository,
  type DbClient,
  migrateUp,
  SEED_IDS,
  SEED_USERS,
  seed,
  withTenant,
} from '@spur/db';
import { membership } from '@spur/db/schema';
import {
  hashInvitationToken,
  INVITATIONS_STATE_NAMESPACE,
  invitationEmailKey,
} from '@spur/graphql';
import type { Mailer } from '@spur/ports';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import { parse } from 'yaml';
import { dbAuditWriter } from '../src/audit.ts';
import { createAuthenticator } from '../src/auth.ts';
import { createApiServer } from '../src/server.ts';
import { realSources } from '../src/sources/index.ts';
import { databaseMfaPolicy } from '../src/sources/tenant-settings.ts';
import { captureLogger, channelDeps, FakeUserinfo, gql, NOW, sign, verifier } from './fakes.ts';

// WP-804 (CR-089, REQ-API-017, REQ-SEC-014, Q-965) end to end: tokens from the test issuer, a fake
// clock, Testcontainers Postgres as spur_app under RLS, the memory tracking store and the memory
// mailer; the last journey sends over SMTP to a Mailpit container (Q-1014 point 4).
const env = inject('env');
const T = SEED_IDS.tenants;
const ADMIN_SUB = SEED_USERS[0]?.oidcSubject as string;
const DAY = 24 * 60 * 60 * 1000;

let owner: DbClient;
let app: DbClient;
let yoga: ReturnType<typeof createApiServer>;
let now = NOW.getTime();
const clock = { now: () => new Date(now) };
const mailer = new MemoryMailer();
/** The API's mailer: the memory one, or the SMTP mailer of the Mailpit journey. */
const outbox: Mailer & { via: Mailer } = { via: mailer, send: (msg) => outbox.via.send(msg) };
const tracking = createMemoryTrackingStore({ clock });
const logger = captureLogger();

beforeAll(async () => {
  const database = `spur_invite_${randomBytes(6).toString('hex')}`;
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
  // The local admin also administers globex, for the cross-tenant checks.
  await withTenant(owner.db, T.globex, (tx) =>
    tx
      .insert(membership)
      .values({ tenantId: T.globex, userId: SEED_IDS.users.admin, role: 'admin' }),
  );
  app = createDbClient({ ...base, database, user: 'spur_app', password: env.pg.appPassword });
  yoga = createApiServer({
    authenticator: createAuthenticator({
      verifier,
      repo: createIdentityRepository(app.db),
      clock,
      userinfo: new FakeUserinfo(),
      profiles: createMembersRepository(app.db),
      mfaPolicy: databaseMfaPolicy(app.db),
    }),
    clock,
    production: false,
    blobs: new MemoryBlobStore({ clock }),
    auditWriter: dbAuditWriter(createAuditRepository(app.db)),
    sources: realSources({
      ...channelDeps(),
      mailer: outbox,
      db: app.db,
      tracking,
      blobs: new MemoryBlobStore({ clock }),
      search: new MemorySearchIndex(),
      snapshots: new MemoryConfigSnapshots(),
      clock,
    }),
    logger,
    ready: async () => true,
  });
});
afterAll(async () => {
  await app?.close();
  await owner?.close();
});
beforeEach(() => {
  mailer.clear();
});

/** Headers of a user; the userinfo answer repeats the token's email claims. */
async function as(sub: string, claims: Record<string, unknown>, tenant: string | null = null) {
  const token = await sign({ sub, exp: Math.floor(now / 1000) + 3600, ...claims });
  return {
    authorization: `Bearer ${token}`,
    ...(tenant === null ? {} : { 'x-spur-tenant': tenant }),
  };
}
const admin = (tenant = 'acme') =>
  as(ADMIN_SUB, { email: 'admin@spur.local', email_verified: true, name: 'Local Admin' }, tenant);
/** A person who has never signed in before, with a verified email. */
const person = (sub: string, email: string, verified = true) =>
  as(sub, { email, email_verified: verified, name: sub });

const INVITE = `mutation ($email: String!, $role: Role!) {
  inviteUser(email: $email, role: $role) {
    invitation { id email role expiresAt } membership { role } errors { field code message }
  }
}`;
const ACCEPT = `mutation ($token: String!) {
  acceptInvitation(token: $token) {
    invitation { id } membership { role tenant { slug name } } errors { code }
  }
}`;
const PREVIEW = `query ($token: String!) {
  invitationPreview(token: $token) { tenantName role expiresAt }
}`;
const RESEND = `mutation ($id: ID!) {
  resendInvitation(id: $id) { invitation { id expiresAt } errors { code message } }
}`;
const REVOKE = 'mutation ($id: ID!) { revokeInvitation(id: $id) { deletedId } }';
const LIST = '{ invitations { id email } }';

async function invite(email: string, role = 'VIEWER', headers?: Record<string, string>) {
  const { body } = await gql(yoga, INVITE, headers ?? (await admin()), { email, role });
  expect(body.errors).toBeUndefined();
  return body.data.inviteUser;
}
/** The token in the newest email's link. */
function lastToken(): string {
  const text = mailer.sent.at(-1)?.text ?? '';
  const match = text.match(/https:\/\/console\.spur\.test\/invite\/(\S+)/);
  return match?.[1] ?? '';
}
const refusal = (body: { errors?: { message: string; extensions: { code: string } }[] }) => ({
  count: body.errors?.length,
  message: body.errors?.[0]?.message,
  code: body.errors?.[0]?.extensions.code,
});
const NOT_FOUND = { count: 1, message: 'Invitation not found', code: 'NOT_FOUND' };
/** acme memberships of the users with this email (membership forces RLS, even for the owner). */
const membersNamed = async (email: string) =>
  withTenant(owner.db, T.acme, async (tx) => {
    const { rows } = await tx.execute(
      sql`SELECT m.tenant_id, m.role FROM membership m JOIN app_user u ON u.id = m.user_id
          WHERE lower(u.email) = ${email}`,
    );
    return rows;
  });
/** Audit actions, sorted: rows written in the same fake millisecond have no fixed order. */
const actionsOf = (rows: Record<string, unknown>[]) => rows.map((r) => String(r.action)).sort();
const auditOf = async (tenantId: string, entityId: string) =>
  withTenant(owner.db, tenantId, async (tx) => {
    const { rows } = await tx.execute(
      sql`SELECT * FROM audit_event WHERE entity_id = ${entityId}::uuid`,
    );
    return rows;
  });

describe('WP-804 AC1 AC3 AC4 invite, preview and accept', () => {
  it('WP-804 AC1 REQ-SEC-014 REQ-SEC-005 one invitation, one email with a 43-character token, only its hash stored', async () => {
    const created = await invite('Fresh.Person@X.test', 'OPERATOR');
    expect(created).toMatchObject({
      invitation: { email: 'fresh.person@x.test', role: 'OPERATOR' },
      membership: null,
      errors: [],
    });
    expect(created.invitation.expiresAt).toBe(new Date(now + 7 * DAY).toISOString());
    expect(mailer.sent).toHaveLength(1);
    const [mail] = mailer.sent;
    expect(mail?.to).toEqual(['fresh.person@x.test']);
    expect(mail?.text).toContain('Local Admin invited you to join Acme Corporation on Spur');
    const token = lastToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(mail?.html).toContain(`https://console.spur.test/invite/${token}`);
    const { rows } = await withTenant(owner.db, T.acme, (tx) =>
      tx.execute(sql`SELECT row_to_json(i)::text AS r, token_hash FROM invitation i`),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.token_hash).toBe(hashInvitationToken(token));
    expect(String(rows[0]?.r)).not.toContain(token);
    const audit = JSON.stringify(await auditOf(T.acme, created.invitation.id));
    expect(audit).toContain('"action":"inviteUser"');
    expect(audit).not.toContain(token);
    expect(audit).not.toContain(String(rows[0]?.token_hash));
    // REQ-CON-008: no log line carries the token, the link or the address.
    const logs = JSON.stringify(logger.lines);
    for (const secret of [token, 'fresh.person@x.test']) expect(logs).not.toContain(secret);
  });

  it('WP-804 AC3 AC4 the invited user previews, accepts once and gets the invited role', async () => {
    await invite('accept.me@x.test', 'DEVELOPER');
    const token = lastToken();
    const me = await person('sub-accept', 'Accept.Me@X.test');
    const preview = await gql(yoga, PREVIEW, me, { token });
    expect(preview.body.data.invitationPreview).toEqual({
      tenantName: 'Acme Corporation',
      role: 'DEVELOPER',
      expiresAt: new Date(now + 7 * DAY).toISOString(),
    });
    const accepted = await gql(yoga, ACCEPT, me, { token });
    expect(accepted.body.errors).toBeUndefined();
    expect(accepted.body.data.acceptInvitation).toMatchObject({
      membership: { role: 'DEVELOPER', tenant: { slug: 'acme', name: 'Acme Corporation' } },
      errors: [],
    });
    expect(await membersNamed('accept.me@x.test')).toEqual([
      { tenant_id: T.acme, role: 'developer' },
    ]);
    const id = accepted.body.data.acceptInvitation.invitation.id;
    const audit = await auditOf(T.acme, id);
    expect(actionsOf(audit)).toEqual(['acceptInvitation', 'inviteUser']);
    expect(JSON.stringify(audit)).not.toContain(token);
    expect(refusal((await gql(yoga, ACCEPT, me, { token })).body)).toEqual(NOT_FOUND);
    // The new member works in acme at once.
    const inAcme = await as(
      'sub-accept',
      { email: 'accept.me@x.test', email_verified: true },
      'acme',
    );
    expect(
      (await gql(yoga, '{ partners { edges { node { id } } } }', inAcme)).body.errors,
    ).toBeUndefined();
  });

  it('REQ-SEC-015 WP-807 AC4 an invitation with a scope produces a scoped membership on accept', async () => {
    const retailco = SEED_IDS.partners.acme.retailco;
    const SCOPED_INVITE = `mutation ($email: String!, $scope: MembershipScopeInput) {
      inviteUser(email: $email, role: OPERATOR, scope: $scope) {
        invitation { id scope { partners { id } } } errors { field code } } }`;
    const created = await gql(yoga, SCOPED_INVITE, await admin(), {
      email: 'scoped.one@x.test',
      scope: { partnerIds: [retailco] },
    });
    expect(created.body.data.inviteUser).toMatchObject({
      invitation: { scope: { partners: [{ id: retailco }] } },
      errors: [],
    });
    const me = await person('sub-scoped-one', 'scoped.one@x.test');
    const accepted = await gql(yoga, ACCEPT, me, { token: lastToken() });
    expect(accepted.body.data.acceptInvitation.membership).toMatchObject({ role: 'OPERATOR' });
    const inAcme = await as(
      'sub-scoped-one',
      { email: 'scoped.one@x.test', email_verified: true },
      'acme',
    );
    const partners = await gql(yoga, '{ partners { edges { node { id } } } }', inAcme);
    expect(partners.body.data.partners.edges).toEqual([{ node: { id: retailco } }]);
    const channels = await gql(yoga, '{ channels { id } }', inAcme);
    expect(channels.body.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
  });

  it('WP-804 AC3 AC4 wrong, revoked and expired tokens, no verified email and another email get one NOT_FOUND', async () => {
    const cases: Record<string, () => Promise<{ token: string; headers: Record<string, string> }>> =
      {
        'wrong token': async () => ({
          token: randomBytes(32).toString('base64url'),
          headers: await person('sub-wrong', 'wrong@x.test'),
        }),
        revoked: async () => {
          const { invitation } = await invite('revoked@x.test');
          const token = lastToken();
          await gql(yoga, REVOKE, await admin(), { id: invitation.id });
          return { token, headers: await person('sub-revoked', 'revoked@x.test') };
        },
        expired: async () => {
          await invite('expired@x.test');
          const token = lastToken();
          now += 7 * DAY;
          return { token, headers: await person('sub-expired', 'expired@x.test') };
        },
        'no verified email': async () => {
          await invite('unverified@x.test');
          return {
            token: lastToken(),
            headers: await person('sub-unverified', 'unverified@x.test', false),
          };
        },
        'another email': async () => {
          await invite('right@x.test');
          return { token: lastToken(), headers: await person('sub-other', 'other@x.test') };
        },
      };
    for (const [name, prepare] of Object.entries(cases)) {
      const { token, headers } = await prepare();
      expect(
        refusal((await gql(yoga, PREVIEW, headers, { token })).body),
        `preview ${name}`,
      ).toEqual(NOT_FOUND);
      expect(refusal((await gql(yoga, ACCEPT, headers, { token })).body), name).toEqual(NOT_FOUND);
    }
    for (const email of ['revoked@x.test', 'expired@x.test', 'unverified@x.test', 'other@x.test']) {
      expect(await membersNamed(email)).toEqual([]);
    }
  });
});

describe('WP-804 Q-1014 a second invite of the same email', () => {
  it('WP-804 Q-1014 is a CONFLICT while pending; once expired, a new invite replaces it', async () => {
    const first = await invite('again@x.test');
    expect((await invite('again@x.test')).errors).toEqual([
      expect.objectContaining({ field: ['email'], code: 'CONFLICT' }),
    ]);
    now += 7 * DAY;
    expect((await invite('again@x.test', 'OPERATOR')).errors).toEqual([]);
    expect(actionsOf(await auditOf(T.acme, first.invitation.id))).toEqual([
      'inviteUser',
      'revokeInvitation',
    ]);
  });
});

describe('WP-804 AC5 AC6 AC7 admin operations', () => {
  it('WP-804 AC5 REQ-SEC-008 resend voids the old token and sends a new one; revoke voids it; both audited without it', async () => {
    const { invitation } = await invite('twice@x.test');
    const first = lastToken();
    const resent = await gql(yoga, RESEND, await admin(), { id: invitation.id });
    expect(resent.body.data.resendInvitation.errors).toEqual([]);
    const second = lastToken();
    expect(mailer.sent).toHaveLength(2);
    expect(second).not.toBe(first);
    const me = await person('sub-twice', 'twice@x.test');
    expect(refusal((await gql(yoga, PREVIEW, me, { token: first })).body)).toEqual(NOT_FOUND);
    expect((await gql(yoga, PREVIEW, me, { token: second })).body.errors).toBeUndefined();
    const revoked = await gql(yoga, REVOKE, await admin(), { id: invitation.id });
    expect(revoked.body.data.revokeInvitation).toEqual({ deletedId: invitation.id });
    expect(refusal((await gql(yoga, PREVIEW, me, { token: second })).body)).toEqual(NOT_FOUND);
    const audit = await auditOf(T.acme, invitation.id);
    expect(actionsOf(audit)).toEqual(['inviteUser', 'resendInvitation', 'revokeInvitation']);
    const text = JSON.stringify(audit);
    for (const secret of [first, second, hashInvitationToken(first), hashInvitationToken(second)]) {
      expect(text).not.toContain(secret);
    }
  });

  it('WP-804 AC6 the 101st invitation email of a tenant in one UTC day is a UserError and sends nothing', async () => {
    now = Date.parse('2027-01-05T08:00:00Z');
    const key = invitationEmailKey(clock.now());
    // 98 emails already sent today; two more fit (one invite, one resend), the next does not.
    await tracking.incrementState(T.globex, INVITATIONS_STATE_NAMESPACE, key, {
      by: 98,
      ttlSeconds: 172_800,
    });
    const globex = await admin('globex');
    const { invitation } = await invite('limit-1@x.test', 'VIEWER', globex);
    await gql(yoga, RESEND, globex, { id: invitation.id });
    expect(mailer.sent).toHaveLength(2);
    const refused = await invite('limit-2@x.test', 'VIEWER', globex);
    expect(refused).toEqual({
      invitation: null,
      membership: null,
      errors: [expect.objectContaining({ field: ['email'], code: 'RATE_LIMITED' })],
    });
    const resend = await gql(yoga, RESEND, globex, { id: invitation.id });
    expect(resend.body.data.resendInvitation.errors).toEqual([
      expect.objectContaining({ code: 'RATE_LIMITED' }),
    ]);
    expect(mailer.sent).toHaveLength(2);
    expect(
      (await gql(yoga, LIST, globex)).body.data.invitations.map((i: { email: string }) => i.email),
    ).toEqual(['limit-1@x.test']);
    // Another tenant and the next UTC day are not limited.
    expect((await invite('limit-3@x.test')).errors).toEqual([]);
    now += DAY;
    expect((await invite('limit-2@x.test', 'VIEWER', await admin('globex'))).errors).toEqual([]);
  });

  it('WP-804 AC7 REQ-SEC-001 another tenant admin cannot list, resend or revoke', async () => {
    const { invitation } = await invite('acme-only@x.test');
    const globex = await admin('globex');
    const listed = await gql(yoga, LIST, globex);
    expect(listed.body.data.invitations.map((i: { id: string }) => i.id)).not.toContain(
      invitation.id,
    );
    for (const doc of [RESEND, REVOKE]) {
      const { body } = await gql(yoga, doc, globex, { id: invitation.id });
      expect(body.errors?.[0]?.extensions.code).toBe('NOT_FOUND');
    }
    expect((await gql(yoga, LIST, await admin())).body.data.invitations).toContainEqual({
      id: invitation.id,
      email: 'acme-only@x.test',
    });
  });
});

describe('WP-804 Q-1014 the invitation email through SMTP', () => {
  const tls = (name: string) =>
    fileURLToPath(new URL(`../../../docker/mail-tls/${name}`, import.meta.url));
  let mailpit: StartedTestContainer | undefined;
  beforeAll(async () => {
    // The image docker/compose.yaml pins, on random host ports with the stack's dev-only TLS pair,
    // STARTTLS required as there. Never the running stack's Mailpit or its ports.
    const compose = parse(
      readFileSync(fileURLToPath(new URL('../../../docker/compose.yaml', import.meta.url)), 'utf8'),
    ) as { services: { mailpit: { image: string } } };
    mailpit = await new GenericContainer(compose.services.mailpit.image)
      .withEnvironment({
        MP_SMTP_AUTH_ACCEPT_ANY: 'true',
        MP_SMTP_TLS_CERT: '/certs/cert.pem',
        MP_SMTP_TLS_KEY: '/certs/key.pem',
        MP_SMTP_REQUIRE_STARTTLS: 'true',
      })
      .withCopyFilesToContainer([
        { source: tls('dev-only-server.pem'), target: '/certs/cert.pem', mode: 0o644 },
        { source: tls('dev-only-server-key.pem'), target: '/certs/key.pem', mode: 0o644 },
      ])
      .withExposedPorts(1025, 8025)
      .withWaitStrategy(Wait.forHttp('/readyz', 8025))
      .withStartupTimeout(120_000)
      .start();
    const smtp = smtpMailerFromEnv({
      SPUR_SMTP_HOST: 'localhost',
      SPUR_SMTP_PORT: String(mailpit.getMappedPort(1025)),
      SPUR_SMTP_CA_FILE: tls('dev-only-ca.pem'),
    });
    if (smtp === null) throw new Error('no SMTP mailer');
    outbox.via = smtp;
  });
  afterAll(async () => {
    outbox.via = mailer;
    await mailpit?.stop();
  });

  it('WP-804 Q-1014 an invite of an unknown email reaches Mailpit with a 43-character token link', async () => {
    expect((await invite('Mailed.Person@X.test')).errors).toEqual([]);
    const api = `http://${mailpit?.getHost()}:${mailpit?.getMappedPort(8025)}/api/v1`;
    const list = (await (await fetch(`${api}/messages`)).json()) as {
      messages: { ID: string }[];
    };
    expect(list.messages).toHaveLength(1);
    const message = (await (await fetch(`${api}/message/${list.messages[0]?.ID}`)).json()) as {
      Subject: string;
      To: { Address: string }[];
      Text: string;
    };
    expect(message.Subject).toBe('You are invited to Acme Corporation on Spur');
    expect(message.To.map((t) => t.Address)).toEqual(['mailed.person@x.test']);
    // A boolean, so that a failure prints neither the token nor the link.
    const link = /https:\/\/console\.spur\.test\/invite\/[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/;
    expect(link.test(message.Text)).toBe(true);
  });
});
