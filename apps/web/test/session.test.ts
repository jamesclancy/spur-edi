import type { ClockLike } from '@spur/domain';
import { describe, expect, it, vi } from 'vitest';
import { safeReturnTo } from '../src/lib/return-to';
import { parseWebEnv } from '../src/server/env';
import {
  ensureFresh,
  isSignedIn,
  needsRefresh,
  sessionFromTokens,
  sessionOptions,
} from '../src/server/session';

const clockAt = (seconds: number): ClockLike => ({ now: () => new Date(seconds * 1000) });
const tokens = (access: string, refresh?: string, expiresIn = 3600) => ({
  access_token: access,
  ...(refresh ? { refresh_token: refresh } : {}),
  expiresIn: () => expiresIn,
});

describe('REQ-WEB-002 server-side token refresh', () => {
  it('REQ-WEB-002 a token far from expiry is used as is', async () => {
    const refresh = vi.fn();
    const data = { accessToken: 'a1', refreshToken: 'r1', expiresAt: 10_000 };
    expect(await ensureFresh(data, clockAt(9_000), 60, refresh)).toEqual({
      data,
      refreshed: false,
    });
    expect(refresh).not.toHaveBeenCalled();
  });

  it('REQ-WEB-002 a token near expiry is refreshed and the new token replaces it', async () => {
    const refresh = vi.fn().mockResolvedValue(tokens('a2'));
    const data = { accessToken: 'a1', refreshToken: 'r1', expiresAt: 10_000 };
    const result = await ensureFresh(data, clockAt(9_950), 60, refresh);
    expect(refresh).toHaveBeenCalledWith('r1');
    expect(result).toEqual({
      data: { accessToken: 'a2', refreshToken: 'r1', expiresAt: 13_550 },
      refreshed: true,
    });
  });

  it('REQ-WEB-002 a rotated refresh token is kept', () => {
    expect(
      sessionFromTokens({ ...tokens('a', 'r2'), expiresIn: () => undefined }, clockAt(100), {
        refreshToken: 'r1',
      }),
    ).toEqual({
      accessToken: 'a',
      refreshToken: 'r2',
      expiresAt: 400,
    });
  });

  it('REQ-WEB-002 an expiring session without a usable refresh token signs out', async () => {
    const data = { accessToken: 'a1', expiresAt: 10 };
    expect(await ensureFresh(data, clockAt(100), 60, vi.fn())).toBeNull();
    const failing = vi.fn().mockRejectedValue(new Error('invalid_grant'));
    expect(await ensureFresh({ ...data, refreshToken: 'r' }, clockAt(100), 60, failing)).toBeNull();
    expect(needsRefresh({ accessToken: 'a' }, clockAt(100), 60)).toBe(false);
    expect(isSignedIn({})).toBe(false);
  });
});

describe('REQ-WEB-001 session cookie', () => {
  it('REQ-WEB-001 the session cookie is httpOnly, SameSite=Lax and sealed with the secret', () => {
    const options = sessionOptions();
    expect(options.cookieOptions).toMatchObject({ httpOnly: true, sameSite: 'lax', path: '/' });
    expect(String(options.password).length).toBeGreaterThanOrEqual(32);
  });

  it('REQ-WEB-001 cookies are Secure outside localhost', () => {
    expect(parseWebEnv({ APP_URL: 'http://localhost:3000' }).secureCookies).toBe(false);
    expect(parseWebEnv({ APP_URL: 'https://console.example.com' }).secureCookies).toBe(true);
  });

  it('REQ-WEB-001 production refuses to start without a session secret', () => {
    expect(() => parseWebEnv({ NODE_ENV: 'production' })).toThrow(/SESSION_SECRET/);
    expect(() => parseWebEnv({ NODE_ENV: 'production' })).toThrow(
      expect.objectContaining({ name: 'SpurError', code: 'CONFIG_INVALID' }),
    );
    const env = parseWebEnv({
      NODE_ENV: 'production',
      SESSION_SECRET: 'x'.repeat(32),
      APP_URL: 'https://a.example',
    });
    expect(env.redirectUrl).toBe('https://a.example/auth/callback');
  });
});

describe('REQ-WEB-002 return URL', () => {
  it('REQ-WEB-002 only same-site paths are accepted as the return URL', () => {
    expect(safeReturnTo('/t/acme/runs?x=1')).toBe('/t/acme/runs?x=1');
    expect(safeReturnTo('//evil.example')).toBe('/');
    expect(safeReturnTo('https://evil.example')).toBe('/');
    expect(safeReturnTo('/\\evil')).toBe('/');
    expect(safeReturnTo(null)).toBe('/');
  });

  it('REQ-WEB-002 WP-805 AC3 the return path accepts only same-origin relative paths (open redirect)', () => {
    const token = 'Tk3n_abcdefghijklmnopqrstuvwxyz0123456789-A';
    expect(safeReturnTo(`/invite/${token}`)).toBe(`/invite/${token}`);
    for (const attack of [
      '//evil.example/invite/x',
      '/\\evil.example',
      '/\t/evil.example',
      '/\n/evil.example',
      '/\r/evil.example',
      ' //evil.example',
      '/ /evil.example',
      'javascript:alert(1)',
      'https:/evil.example',
      '/%2F/evil.example',
      'invite/x',
      '',
    ]) {
      expect(safeReturnTo(attack), JSON.stringify(attack)).toBe('/');
      // Whatever comes back resolves on the console's own origin.
      expect(new URL(safeReturnTo(attack), 'https://console.example').origin).toBe(
        'https://console.example',
      );
    }
  });
});
