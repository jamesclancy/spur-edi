import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { contextFromEnv, main, USAGE } from '../src/cli.ts';
import {
  isPersonaName,
  loadPersona,
  PERSONA_DIR,
  PERSONA_NAMES,
  parsePersona,
} from '../src/config.ts';
import { DEV_ONLY_SFTP_HOST_KEYS, parseSimEnv } from '../src/env.ts';
import { startSimulatorService } from '../src/service.ts';
import { WebhookInbox } from '../src/webhook.ts';
import { chaos, onCleanup, persona, tempDir, testContext } from './helpers.ts';

function io(env: Record<string, string | undefined> = {}, f: typeof fetch = fetch) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: { env, out: (t: string) => out.push(t), err: (t: string) => err.push(t), fetch: f },
  };
}

/** Persona files with fast timings in a temp folder, for SPUR_SIM_PERSONA_DIR. */
async function fastPersonaDir(): Promise<string> {
  const dir = await tempDir();
  for (const name of PERSONA_NAMES) {
    const json = JSON.parse(await readFile(join(PERSONA_DIR, `${name}.json`), 'utf8'));
    json.timing = { responseTimeoutSeconds: 0.2, pollIntervalMs: 20, settleMs: 0 };
    await writeFile(join(dir, `${name}.json`), JSON.stringify(json));
  }
  return dir;
}

describe('personas of section 17 (AC1)', () => {
  it('AC1 each of the four personas exists as a validated config', async () => {
    expect((await readdir(PERSONA_DIR)).sort()).toEqual(
      PERSONA_NAMES.map((n) => `${n}.json`).sort(),
    );
    const loaded = PERSONA_NAMES.map((n) => loadPersona(n));
    expect(loaded.map((p) => p.displayName)).toEqual([
      'RetailCo',
      'BigBox',
      'FlatFile Inc',
      'Chaos Partner',
    ]);
    expect(loaded.map((p) => p.persona)).toEqual([...PERSONA_NAMES]);
    expect(isPersonaName('retailco')).toBe(true);
    expect(isPersonaName('acme')).toBe(false);
  });

  it('AC1 rejects invalid definitions by path, never by value', async () => {
    const good = loadPersona('retailco');
    expect(() =>
      parsePersona({ ...good, identity: { id: 'secret value!*', qualifier: 'ZZ' } }),
    ).toThrow('Invalid persona definition at identity.id');
    expect(() => parsePersona({ persona: 'acme' })).toThrow(
      'Invalid persona definition at persona',
    );
    const c = chaos();
    expect(() =>
      parsePersona({
        ...c,
        faults: { ...c.faults, separators: { ...c.faults.separators, element: '+' } },
      }),
    ).toThrow('must differ from defaults');
    expect(() =>
      parsePersona({
        ...c,
        faults: { ...c.faults, separators: { ...c.faults.separators, element: '|' } },
      }),
    ).toThrow('must be distinct');
    const dir = await tempDir();
    await writeFile(join(dir, 'bigbox.json'), JSON.stringify(good));
    expect(() => loadPersona('bigbox', dir)).toThrow('Persona file bigbox.json defines retailco');
  });

  it('AC1 `pnpm sim --persona <name>` runs that persona alone', async () => {
    const dir = await fastPersonaDir();
    const stub = await tempDir();
    const env = {
      SPUR_SIM_PERSONA_DIR: dir,
      SPUR_SIM_AS2_STUB_ROOT: stub,
      SPUR_SIM_LISTEN_PORT: '0',
    };
    const run = io(env);
    const code = await main(['run', '--persona', 'bigbox', '--in-process', '--json'], run.io);
    expect(code).toBe(1);
    const report = JSON.parse(run.out.join(''));
    expect(report.personas.map((p: { persona: string }) => p.persona)).toEqual(['bigbox']);
    expect(report.personas[0].scenarios[0].mismatches).toContain('missing 997');
    const text = io(env);
    expect(
      await main(['run', '--persona', 'bigbox', '--in-process', '--seed', 's1'], text.io),
    ).toBe(1);
    expect(text.out.join('')).toMatch(/^FAIL bigbox po-855-856-810-997/m);
  });

  it('AC1 `run` asks the running service by default and prints its report', async () => {
    const root = await tempDir();
    const bigbox = persona('bigbox', {
      timing: { responseTimeoutSeconds: 0, pollIntervalMs: 10, settleMs: 0 },
    });
    const seen: string[] = [];
    const service = await startSimulatorService({
      host: '127.0.0.1',
      port: 0,
      personas: [bigbox],
      webhooks: new WebhookInbox(),
      context: (seed) => {
        seen.push(seed);
        return testContext(root, { seed });
      },
    });
    onCleanup(() => service.close());
    const run = io({ SPUR_SIM_SERVICE_URL: service.url });
    expect(await main(['run', '--persona', 'bigbox', '--seed', 'abc'], run.io)).toBe(1);
    expect(seen).toEqual(['abc']);
    expect(run.out.join('')).toContain('bigbox / po-855-856-810-997 / missing 855');
    const refused = io({ SPUR_SIM_SERVICE_URL: service.url });
    expect(await main(['run', '--persona', 'retailco'], refused.io)).toBe(2);
    expect(refused.err.join('')).toContain('refused the run (HTTP 400)');
    const down = io({ SPUR_SIM_SERVICE_URL: 'http://127.0.0.1:1' });
    expect(await main(['run'], down.io)).toBe(2);
    expect(down.err.join('')).toContain('not reachable');
  });

  it('AC1 usage, unknown personas, list, fixtures and bad settings', async () => {
    const help = io();
    expect(await main(['--help'], help.io)).toBe(0);
    expect(help.out.join('')).toBe(USAGE);
    expect(await main([], io().io)).toBe(2);
    expect(await main(['bogus'], io().io)).toBe(2);
    expect(await main(['run', '--nope'], io().io)).toBe(2);
    const unknown = io();
    expect(await main(['run', '--persona', 'acme'], unknown.io)).toBe(2);
    expect(unknown.err.join('')).toContain('Unknown persona');
    const list = io();
    expect(await main(['list'], list.io)).toBe(0);
    expect(list.out.join('')).toContain('chaos\tChaos Partner');
    const out = await tempDir();
    const fixtures = io();
    expect(await main(['fixtures', '--seed', '1', '--out', out], fixtures.io)).toBe(0);
    expect(fixtures.out.join('')).toBe('wrote 8 sample files\n');
    expect(await main(['fixtures', '--seed', '1'], io().io)).toBe(2);
    const bad = io({ SPUR_SIM_SFTP_PORT: 'seventy', SPUR_SIM_SFTP_PASSWORD: 'secret-value-123' });
    expect(await main(['list'], bad.io)).toBe(2);
    expect(bad.err.join('')).toBe('Invalid simulator settings: SPUR_SIM_SFTP_PORT\n');
    const unpinned = io({ SPUR_SIM_SFTP_HOST_KEYS: ' , ' });
    expect(await main(['list'], unpinned.io)).toBe(2);
    expect(unpinned.err.join('')).toBe('Invalid simulator settings: SPUR_SIM_SFTP_HOST_KEYS\n');
  });

  it('AC1 `serve` runs until stopped', async () => {
    let stop: () => void = () => undefined;
    const stopped = new Promise<void>((resolve) => {
      stop = resolve;
    });
    const run = io({ SPUR_SIM_LISTEN_PORT: '0' });
    let url = '';
    const done = main(['serve'], {
      ...run.io,
      stopped,
      onServe: (s) => {
        url = s.url;
      },
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(await (await fetch(`${url}/health`)).json()).toEqual({ status: 'ok' });
    stop();
    expect(await done).toBe(0);
  });

  it('AC1 the run context comes from validated settings', () => {
    const env = parseSimEnv({
      SPUR_SIM_SFTP_HOST_KEYS: ' abc , def ',
      SPUR_SIM_HTTP_IN_URL: 'http://127.0.0.1:4000/inbound/t/c',
      SPUR_SIM_HTTP_IN_API_KEY: 'test-only-key',
    });
    const ctx = contextFromEnv(env, 'seed', new WebhookInbox());
    expect(ctx.sftp).toMatchObject({ host: '127.0.0.1', port: 2222, hostKeys: ['abc', 'def'] });
    expect(ctx.httpIn).toEqual({
      url: 'http://127.0.0.1:4000/inbound/t/c',
      apiKey: 'test-only-key',
    });
    const defaults = contextFromEnv(parseSimEnv({}), 's', new WebhookInbox());
    expect(defaults.httpIn).toBeUndefined();
    expect(defaults.sftp.hostKeys).toEqual([...DEV_ONLY_SFTP_HOST_KEYS]);
    // Compose passes an unset variable as empty: that is unset, so the dev-only pins apply.
    expect(parseSimEnv({ SPUR_SIM_SFTP_HOST_KEYS: '' }).SPUR_SIM_SFTP_HOST_KEYS).toBe(
      DEV_ONLY_SFTP_HOST_KEYS.join(','),
    );
    expect(
      contextFromEnv(parseSimEnv({ SPUR_SIM_HTTP_IN_URL: 'http://h/x' }), 's', new WebhookInbox())
        .httpIn,
    ).toEqual({ url: 'http://h/x' });
  });
});
