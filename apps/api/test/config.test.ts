import { isSpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { consoleUrlOf, parseApiEnv } from '../src/config.ts';
import { buildApi } from '../src/wiring.ts';

// WP-535 AC5 (REQ-SEC-004): under SPUR_RUNTIME=aws the OIDC issuer, JWKS and userinfo URLs must be
// https, so a bearer token or signing key never crosses the network in clear text. `local` and
// `memory` keep http for the mock-oauth2-server (WP-532 AC10).

const DB = 'postgres://spur_app:dev-only@127.0.0.1:1/spur?sslmode=verify-full';
const HTTPS = {
  SPUR_OIDC_ISSUER: 'https://idp.example/pool',
  SPUR_OIDC_JWKS_URI: 'https://idp.example/pool/jwks',
  SPUR_OIDC_USERINFO_URI: 'https://idp.example/oauth2/userInfo',
};
const VARS = Object.keys(HTTPS) as (keyof typeof HTTPS)[];

function configError(run: () => unknown): { code: string; text: string } {
  try {
    run();
  } catch (error) {
    if (!isSpurError(error)) throw error;
    return { code: error.code, text: `${error.message} ${JSON.stringify(error.details)}` };
  }
  return { code: 'accepted', text: '' };
}

describe('WP-535 REQ-SEC-004 OIDC URLs over https outside local', () => {
  it('REQ-SEC-004 SPUR_RUNTIME=aws accepts https issuer, JWKS and userinfo URLs', () => {
    expect(parseApiEnv({ SPUR_DATABASE_URL: DB, SPUR_RUNTIME: 'aws', ...HTTPS })).toMatchObject(
      HTTPS,
    );
  });

  it.each(VARS)(
    'REQ-SEC-004 SPUR_RUNTIME=aws with an http %s stops at start, naming it',
    (name) => {
      const secretUrl = 'http://idp.internal:8080/secret-path-7f3a';
      const source = { SPUR_DATABASE_URL: DB, SPUR_RUNTIME: 'aws', ...HTTPS, [name]: secretUrl };
      for (const run of [() => parseApiEnv(source), () => buildApi(source)]) {
        const { code, text } = configError(run);
        expect(code).toBe('CONFIG_INVALID');
        expect(text).toContain(name);
        expect(text).toContain('https');
        expect(text).not.toContain('secret-path-7f3a');
        expect(text).not.toContain('idp.internal');
      }
    },
  );

  it('REQ-SEC-004 SPUR_RUNTIME=aws without an issuer does not fall back to the http default', () => {
    const { code, text } = configError(() =>
      parseApiEnv({ SPUR_DATABASE_URL: DB, SPUR_RUNTIME: 'aws' }),
    );
    expect(code).toBe('CONFIG_INVALID');
    expect(text).toContain('SPUR_OIDC_ISSUER');
  });

  it.each(['local', 'memory'])(
    'WP-532 AC10 SPUR_RUNTIME=%s keeps http OIDC URLs for the mock-oauth2-server',
    (runtime) => {
      const http = {
        SPUR_OIDC_ISSUER: 'http://localhost:8080/spur-local',
        SPUR_OIDC_JWKS_URI: 'http://localhost:8080/spur-local/jwks',
        SPUR_OIDC_USERINFO_URI: 'http://localhost:8080/spur-local/userinfo',
      };
      expect(parseApiEnv({ SPUR_DATABASE_URL: DB, SPUR_RUNTIME: runtime, ...http })).toMatchObject(
        http,
      );
      expect(parseApiEnv({ SPUR_DATABASE_URL: DB, SPUR_RUNTIME: runtime })).toMatchObject({
        SPUR_OIDC_ISSUER: 'http://localhost:8080/spur-local',
      });
    },
  );
});

describe('WP-804 SPUR_CONSOLE_URL, the invitation link base', () => {
  it('WP-804 deliverable 4 the link base is a setting: https under aws, localhost by default locally', () => {
    const aws = { SPUR_DATABASE_URL: DB, SPUR_RUNTIME: 'aws', ...HTTPS };
    expect(consoleUrlOf(parseApiEnv(aws))).toBeNull();
    const set = { ...aws, SPUR_CONSOLE_URL: 'https://console.example' };
    expect(consoleUrlOf(parseApiEnv(set))).toBe('https://console.example');
    const http = configError(() =>
      parseApiEnv({ ...aws, SPUR_CONSOLE_URL: 'http://console.example' }),
    );
    expect(http.code).toBe('CONFIG_INVALID');
    expect(http.text).toContain('SPUR_CONSOLE_URL');
    expect(consoleUrlOf(parseApiEnv({ SPUR_DATABASE_URL: DB, SPUR_RUNTIME: 'local' }))).toBe(
      'http://localhost:3000',
    );
  });
});
