import type { ClockLike } from '@spur/domain';
import type { SessionOptions } from 'iron-session';
import { webEnv } from './env';

/** Tokens held in the encrypted, httpOnly session cookie; never sent to client JavaScript. */
export interface SessionData {
  accessToken?: string;
  refreshToken?: string;
  /** Access token expiry, seconds since the epoch. */
  expiresAt?: number;
}

/** The in-flight sign-in: PKCE verifier, state, nonce and where to return afterwards. */
export interface LoginTransaction {
  codeVerifier?: string;
  state?: string;
  nonce?: string;
  returnTo?: string;
}

export const SESSION_COOKIE = 'spur_session';
export const LOGIN_COOKIE = 'spur_login';

function cookieOptions(maxAge: number): SessionOptions['cookieOptions'] {
  return { httpOnly: true, secure: webEnv().secureCookies, sameSite: 'lax', path: '/', maxAge };
}

/** REQ-WEB-001: encrypted (iron-session seal), httpOnly, SameSite=Lax, Secure outside localhost. */
export function sessionOptions(): SessionOptions {
  return {
    cookieName: SESSION_COOKIE,
    password: webEnv().sessionSecret,
    ttl: 60 * 60 * 12,
    cookieOptions: cookieOptions(60 * 60 * 12 - 60),
  };
}

export function loginOptions(): SessionOptions {
  return {
    cookieName: LOGIN_COOKIE,
    password: webEnv().sessionSecret,
    ttl: 600,
    cookieOptions: cookieOptions(540),
  };
}

export interface TokenSet {
  access_token: string;
  refresh_token?: string;
  expiresIn(): number | undefined;
}

/** Copies a token endpoint response into session data; keeps the old refresh token if none came. */
export function sessionFromTokens(
  tokens: TokenSet,
  clock: ClockLike,
  previous: SessionData = {},
): SessionData {
  const now = Math.floor(clock.now().getTime() / 1000);
  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token ?? previous.refreshToken,
    expiresAt: now + (tokens.expiresIn() ?? 300),
  };
}

export function isSignedIn(
  data: SessionData,
): data is Required<Pick<SessionData, 'accessToken'>> & SessionData {
  return typeof data.accessToken === 'string';
}

/** True when the access token expires within `marginSeconds` (REQ-WEB-002). */
export function needsRefresh(data: SessionData, clock: ClockLike, marginSeconds: number): boolean {
  if (data.expiresAt === undefined) return false;
  return data.expiresAt - clock.now().getTime() / 1000 <= marginSeconds;
}

/**
 * Returns fresh session data: unchanged when the token is not near expiry, refreshed through
 * `refresh` otherwise. Returns null when the token needs a refresh that cannot happen, so the
 * caller signs the user out.
 */
export async function ensureFresh(
  data: SessionData,
  clock: ClockLike,
  marginSeconds: number,
  refresh: (refreshToken: string) => Promise<TokenSet>,
): Promise<{ data: SessionData; refreshed: boolean } | null> {
  if (!needsRefresh(data, clock, marginSeconds)) return { data, refreshed: false };
  if (data.refreshToken === undefined) return null;
  try {
    return {
      data: sessionFromTokens(await refresh(data.refreshToken), clock, data),
      refreshed: true,
    };
  } catch {
    return null;
  }
}
