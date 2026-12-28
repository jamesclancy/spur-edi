import { SpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import {
  createAuthenticator,
  MAX_TRACKED_SUBJECTS,
  PROFILE_REFRESH_MS,
  PROFILE_RETRY_MS,
  profileOf,
} from '../src/auth.ts';
import { captureLogger, FakeRepo, FakeUserinfo, NOW, sign, U, verifier } from './fakes.ts';

// CR-039 option A, REQ-SEC-013: the email comes from userinfo only, and only when verified. A
// fake userinfo and a fake clock drive the in-process refresh (CR-039 open point 3).

function setup(maxTrackedSubjects?: number) {
  const repo = new FakeRepo();
  const userinfo = new FakeUserinfo();
  const logger = captureLogger();
  let now = NOW.getTime();
  const clock = { now: () => new Date(now) };
  const auth = createAuthenticator({
    verifier,
    repo,
    clock,
    userinfo,
    profiles: repo,
    mfaPolicy: repo,
    logger,
    ...(maxTrackedSubjects === undefined ? {} : { maxTrackedSubjects }),
  });
  const signIn = async (claims: Record<string, unknown> = {}) => {
    const session = await auth.authenticate(
      new Headers({ authorization: `Bearer ${await sign(claims)}` }),
    );
    const [self] = await session.identity.getUsers([session.principal.userId]);
    return self;
  };
  const advance = (ms: number) => {
    now += ms;
  };
  return { repo, userinfo, logger, signIn, advance };
}

const stored = (repo: FakeRepo, subject: string) =>
  repo.users.find((u) => u.oidcSubject === subject);

describe('CR-039 REQ-SEC-013 profile refresh at sign-in', () => {
  it('CR-039 REQ-SEC-013 profileOf keeps only a verified email and falls back for the name', () => {
    expect(profileOf({ subject: 's', email: 'A@x.test', emailVerified: true, name: 'A' })).toEqual({
      email: 'A@x.test',
      name: 'A',
    });
    expect(profileOf({ subject: 's', email: 'a@x.test', emailVerified: true })).toEqual({
      email: 'a@x.test',
      name: 'a@x.test',
    });
    expect(profileOf({ subject: 's', email: 'a@x.test', emailVerified: false })).toEqual({
      email: '',
      name: '',
    });
    expect(profileOf({ subject: 's', email: 'a@x.test', name: 'A' })).toEqual({
      email: '',
      name: 'A',
    });
  });

  it('CR-039 WP-532 AC2 REQ-SEC-013 userinfo with email_verified false, or without it, stores no email', async () => {
    const { repo, userinfo, signIn } = setup();
    userinfo.answer = async (_, subject) => ({ subject, email: 'f@x.test', emailVerified: false });
    expect(await signIn({ sub: 'sub-f', email: 'f@x.test' })).toMatchObject({ email: '' });
    userinfo.answer = async (_, subject) => ({ subject, email: 'n@x.test' });
    expect(await signIn({ sub: 'sub-n', email: 'n@x.test' })).toMatchObject({ email: '' });
    expect(stored(repo, 'sub-f')?.email).toBe('');
    expect(stored(repo, 'sub-n')?.email).toBe('');
  });

  it('CR-039 WP-532 AC3 REQ-SEC-013 a verified email in the access token is not stored when userinfo says unverified', async () => {
    const { repo, userinfo, signIn } = setup();
    userinfo.answer = async (_, subject) => ({ subject, email: 'v@x.test', emailVerified: false });
    await signIn({ sub: 'sub-v', email: 'v@x.test', email_verified: true });
    expect(stored(repo, 'sub-v')?.email).toBe('');
    // An existing user's stored email is cleared too (CR-039 section 3, existing rows).
    await signIn({ sub: 'sub-ada', email: 'ada@acme.test', email_verified: true });
    expect(stored(repo, 'sub-ada')?.email).toBe('');
  });

  it('CR-039 WP-532 AC4 REQ-SEC-013 a Cognito-shaped token without email or name gets both from userinfo', async () => {
    const { repo, userinfo, signIn } = setup();
    userinfo.answer = async (_, subject) => ({
      subject,
      email: 'Cog@X.test',
      emailVerified: true,
      name: 'Cog',
    });
    const self = await signIn({ sub: 'sub-cog', email: undefined, name: undefined });
    expect(self).toMatchObject({ email: 'Cog@X.test', name: 'Cog' });
    expect(stored(repo, 'sub-cog')).toMatchObject({ email: 'Cog@X.test', name: 'Cog' });
    expect(userinfo.calls).toHaveLength(1);
  });

  it('CR-039 WP-532 AC5 refreshes after 24 hours only, and a changed verified address updates the row', async () => {
    const { repo, userinfo, signIn, advance } = setup();
    let address = 'old@x.test';
    userinfo.answer = async (_, subject) => ({ subject, email: address, emailVerified: true });
    await signIn({ sub: 'sub-c' });
    expect(stored(repo, 'sub-c')?.email).toBe('old@x.test');
    address = 'new@x.test';
    advance(PROFILE_REFRESH_MS);
    await signIn({ sub: 'sub-c' });
    expect(userinfo.calls).toHaveLength(1);
    expect(stored(repo, 'sub-c')?.email).toBe('old@x.test');
    advance(1);
    const self = await signIn({ sub: 'sub-c' });
    expect(userinfo.calls).toHaveLength(2);
    expect(self?.email).toBe('new@x.test');
    expect(stored(repo, 'sub-c')?.email).toBe('new@x.test');
  });

  it('CR-039 WP-532 AC6 REQ-SEC-001 a userinfo answer about another subject is ignored', async () => {
    const { repo, userinfo, signIn } = setup();
    userinfo.answer = async () => ({
      subject: 'sub-bob',
      email: 'evil@x.test',
      emailVerified: true,
      name: 'Evil',
    });
    const self = await signIn({ sub: 'sub-ada' });
    expect(self).toMatchObject({ id: U.ada, email: 'ada@acme.test', name: 'Ada' });
    expect(stored(repo, 'sub-ada')).toMatchObject({ email: 'ada@acme.test', name: 'Ada' });
    expect(stored(repo, 'sub-bob')).toMatchObject({ email: 'bob@acme.test', name: 'Bob' });
  });

  it.each([
    ['a timeout', 'timeout'],
    ['a 500', 'status'],
    ['invalid JSON', 'json'],
  ])('CR-039 WP-532 AC7 userinfo failing with %s does not fail the request', async (_, reason) => {
    const { repo, userinfo, signIn, advance } = setup();
    userinfo.answer = async () => {
      throw new SpurError('INTERNAL', 'The identity provider userinfo could not be read', {
        details: { reason },
      });
    };
    expect(await signIn({ sub: 'sub-ada' })).toMatchObject({ email: 'ada@acme.test' });
    expect(await signIn({ sub: 'sub-new', email: 'new@x.test', name: 'New' })).toMatchObject({
      email: '',
      name: '',
    });
    expect(stored(repo, 'sub-new')).toMatchObject({ email: '', name: '' });
    // Tried again after a short pause, not on every request.
    await signIn({ sub: 'sub-new' });
    expect(userinfo.calls).toHaveLength(2);
    advance(PROFILE_RETRY_MS + 1);
    userinfo.answer = undefined;
    expect(await signIn({ sub: 'sub-new', email: 'new@x.test', name: 'New' })).toMatchObject({
      email: 'new@x.test',
      name: 'New',
    });
  });

  it('CR-039 WP-532 AC11 REQ-CON-008 no log line holds an email or a userinfo body', async () => {
    const { userinfo, logger, signIn } = setup();
    userinfo.answer = async () => ({
      subject: 'other',
      email: 'leak@x.test',
      emailVerified: true,
      name: 'Leak',
    });
    await signIn({ sub: 'sub-l', email: 'leak@x.test' });
    userinfo.answer = async () => {
      throw new SpurError('INTERNAL', 'userinfo', { details: { reason: 'json' } });
    };
    await signIn({ sub: 'sub-m', email: 'mail@x.test' });
    expect(logger.lines.map((l) => l.data?.reason)).toEqual(['subject', 'json']);
    const text = JSON.stringify(logger.lines);
    expect(text).not.toMatch(/@/);
    expect(text).not.toContain('Leak');
  });

  it('CR-039 option A the refresh map is bounded and evicts the subject refreshed longest ago', async () => {
    expect(MAX_TRACKED_SUBJECTS).toBe(10_000);
    const { userinfo, signIn } = setup(2);
    await signIn({ sub: 'sub-1' });
    await signIn({ sub: 'sub-2' });
    await signIn({ sub: 'sub-1' }); // still tracked: no call
    expect(userinfo.calls.map((c) => c.subject)).toEqual(['sub-1', 'sub-2']);
    await signIn({ sub: 'sub-3' }); // evicts sub-1, refreshed longest ago
    await signIn({ sub: 'sub-2' }); // still tracked: no call
    await signIn({ sub: 'sub-1' }); // evicted: refreshed again
    expect(userinfo.calls.map((c) => c.subject)).toEqual(['sub-1', 'sub-2', 'sub-3', 'sub-1']);
  });
});
