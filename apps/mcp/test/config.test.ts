import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, graphqlEndpoint, parseMcpEnv } from '../src/config.ts';
import { redact, toolError } from '../src/data-block.ts';

// WP-816 deliverable 3 (REQ-MCP-002, Q-954): the credential and URL come from the environment
// only, checked as the CLI's `secureUrl` checks them; no message ever shows the key.

const KEY = 'spur_0123456789abcdef_SuperSecretKeyValue';

describe('WP-816 configuration', () => {
  it('REQ-MCP-002 reads SPUR_API_URL and SPUR_API_KEY and appends /graphql', () => {
    expect(parseMcpEnv({ SPUR_API_URL: 'https://api.example.com/', SPUR_API_KEY: KEY })).toEqual({
      endpoint: new URL('https://api.example.com/graphql'),
      apiKey: KEY,
    });
    expect(graphqlEndpoint('http://localhost:4000/graphql?x=1#y').href).toBe(
      'http://localhost:4000/graphql',
    );
    expect(graphqlEndpoint('http://127.0.0.1:4000').href).toBe('http://127.0.0.1:4000/graphql');
    expect(graphqlEndpoint('http://[::1]:4000/api').href).toBe('http://[::1]:4000/api/graphql');
  });

  it.each([
    [{ SPUR_API_KEY: KEY }, /SPUR_API_URL is required/],
    [{ SPUR_API_URL: 'https://a.example' }, /SPUR_API_KEY is required/],
    [{ SPUR_API_URL: 'https://a.example', SPUR_API_KEY: 'not-a-key' }, /SPUR_API_KEY is not/],
    [{ SPUR_API_URL: 'nope', SPUR_API_KEY: KEY }, /SPUR_API_URL is not a URL/],
    [{ SPUR_API_URL: 'http://api.example.com', SPUR_API_KEY: KEY }, /must use https/],
    [{ SPUR_API_URL: 'ftp://localhost', SPUR_API_KEY: KEY }, /must use https/],
    [{ SPUR_API_URL: 'https://u:p@a.example', SPUR_API_KEY: KEY }, /must not carry credentials/],
  ])('REQ-MCP-002 REQ-SEC-003 refuses %j', (env, message) => {
    expect(() => parseMcpEnv(env)).toThrow(ConfigError);
    expect(() => parseMcpEnv(env)).toThrow(message);
    try {
      parseMcpEnv(env);
    } catch (error) {
      expect(String((error as Error).message)).not.toContain('SuperSecret');
    }
  });

  it('REQ-SEC-005 AC9 redacts key prefixes and secret fragments of 8 or more characters', () => {
    const id = '01940000000070008000000000001301';
    const secret = 'Qx7_bR2-kLmN9pZtYw4vHs8dFg3jKc6aUe1oIi5rTy0';
    const key = `spur_${id}${secret}`;
    expect(redact(`k=${key.slice(0, 20)}.`, key)).toBe('k=[redacted].');
    expect(redact(`k=${key.slice(0, 13)}`, key)).toBe('k=[redacted]');
    expect(redact(`k=${key.slice(0, 12)}`, key)).toBe(`k=${key.slice(0, 12)}`);
    expect(redact(`a ${secret.slice(10, 20)} b`, key)).toBe('a [redacted] b');
    expect(redact(`a ${secret.slice(10, 17)} b`, key)).toBe(`a ${secret.slice(10, 17)} b`);
    expect(redact(`x${key}y${key}`, key)).toBe('x[redacted]y[redacted]');
    // The key id alone is not secret: ids sharing its leading digits stay readable.
    const artifact = '01940000-0000-7000-8000-00000000b816';
    expect(redact(`${artifact} ${id}`, key)).toBe(`${artifact} ${id}`);
    // A key in another format: any 8-character run after `spur_` is redacted.
    expect(redact('see AbCdEfGhIj', 'spur_AbCdEfGhIjKlMnOp')).toBe('see [redacted]');
  });

  it('REQ-SEC-005 AC9 redacts the key from any text, and tool errors from long messages', () => {
    expect(redact(`a ${KEY} b ${KEY}`, KEY)).toBe('a [redacted] b [redacted]');
    expect(redact('nothing', '')).toBe('nothing');
    const long = toolError('BAD_USER_INPUT', 'x'.repeat(2000), KEY);
    expect(long.isError).toBe(true);
    expect(long.content[0]?.text.length).toBeLessThan(600);
  });

  it('REQ-MCP-001 WP-817 SPUR_MCP_ROOT is optional and, when set, an absolute folder taken as its real path', () => {
    const env = { SPUR_API_URL: 'https://a.example', SPUR_API_KEY: KEY };
    expect(parseMcpEnv(env)).not.toHaveProperty('root');
    expect(parseMcpEnv({ ...env, SPUR_MCP_ROOT: ' ' })).not.toHaveProperty('root');
    const base = mkdtempSync(join(tmpdir(), 'b817-config-'));
    try {
      symlinkSync(base, `${base}-link`);
      writeFileSync(join(base, 'file'), '');
      expect(parseMcpEnv({ ...env, SPUR_MCP_ROOT: `${base}-link` }).root).toBe(realpathSync(base));
      for (const bad of ['relative/dir', join(base, 'missing'), join(base, 'file')]) {
        expect(() => parseMcpEnv({ ...env, SPUR_MCP_ROOT: bad })).toThrow(/SPUR_MCP_ROOT/);
      }
    } finally {
      rmSync(`${base}-link`, { force: true });
      rmSync(base, { recursive: true, force: true });
    }
  });
});
