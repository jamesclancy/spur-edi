import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type CliDeps, main } from '../src/cli.ts';
import { UsageError } from '../src/manifest.ts';
import { checkoutRoot } from '../src/paths.ts';
import { buildReport, formatReport } from '../src/report.ts';
import type { ScenarioResult } from '../src/runner.ts';
import {
  EXPECTED_VALUE,
  type FakeTarget,
  fakeTarget,
  INBOUND,
  OUTPUT,
  SECRET_PAYLOAD,
  tempRoot,
  writeScenario,
} from './helpers.ts';

const STAGING_YAML = `apiUrl: https://api.staging.example.test/graphql
migrate: { functionName: spur-staging-migrate, region: eu-west-1 }
runnerEmail: holdout-runner@example.test
twins: { sftp: {} }
`;

function deps(target: FakeTarget = fakeTarget(), env: Record<string, string> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const names: string[] = [];
  const d: CliDeps = {
    env,
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    target: async (name) => {
      names.push(name);
      return target;
    },
    run: { pollMs: 20 },
  };
  return { d, out, err, names, target };
}

/** Set A: two critical scenarios that pass and one standard scenario that times out. */
async function synthetic(): Promise<string> {
  const root = await tempRoot();
  await writeScenario(root, 'orders-semantic');
  await writeScenario(root, 'orders-artifacts', {
    tags: ['critical'],
    expect: {
      artifacts: [{ match: { kind: 'file', direction: 'in' }, count: 1, status: 'ok' }],
      extraOutbound: [{ channel: 'out', name: '*' }],
    },
  });
  await writeScenario(root, 'orders-late', {
    tags: ['standard'],
    expect: {
      outbound: [
        { channel: 'out', name: 'never.json', file: 'expected/order.json', compare: 'byte' },
      ],
      extraOutbound: [{ channel: 'out', name: '*' }],
    },
    timeBudgetSeconds: 0.3,
  });
  return root;
}

const result = (
  name: string,
  passed: boolean,
  critical = true,
  set: 'A' | 'C' | 'D' = 'A',
): ScenarioResult => ({
  name,
  description: `${name} description`,
  set,
  critical,
  passed,
  symptoms: passed ? [] : ['symptom'],
});

describe('report (format "Report", section 17 phase gates)', () => {
  it('AC1 a synthetic set of three scenarios reports totals, pass rates overall and critical, and G3 gate status', async () => {
    const root = await synthetic();
    const reportFile = join(await tempRoot(), 'report.json');
    const { d, out, names } = deps();
    expect(await main(['run', '--scenarios', root, '--set', 'A', '--report', reportFile], d)).toBe(
      1,
    );
    expect(names).toEqual(['local']);
    const json = JSON.parse(await readFile(reportFile, 'utf8'));
    expect(json).toEqual({
      target: 'local',
      passed: false,
      sets: [
        {
          set: 'A',
          gate: 'G3',
          total: 3,
          passed: 2,
          failed: 1,
          critical: { total: 2, passed: 2 },
          passRate: 66.7,
          criticalPassRate: 100,
          threshold: { critical: 100, overall: 95 },
          meetsGate: false,
          failures: [
            {
              scenario: 'orders-late',
              description: 'Synthetic orders to JSON.',
              symptoms: ['expected outbound file 1 on channel out not found within 0.3 s'],
            },
          ],
        },
      ],
    });
    const text = out.join('');
    expect(text).toContain('Set A: 3 scenarios, 2 passed, 1 failed');
    expect(text).toContain('pass rate 66.7% overall, 100% critical (2/2)');
    expect(text).toContain('gate G3 (100% critical, 95% overall): not met');
    expect(text).toContain('failed orders-late (Synthetic orders to JSON.)');
    expect(text).toContain(
      'orders-late: expected outbound file 1 on channel out not found within 0.3 s',
    );
  });

  it('AC2 a failing scenario is reported by name, description and symptom only, with no payload bytes, expected values or field values', async () => {
    const root = await tempRoot();
    // The produced file differs from the expected one in a payload field; the stack also fails
    // an artifact with a businessRef taken from the payload.
    await writeScenario(root, 'orders-wrong', {
      description: 'Orders with a wrong total.',
      expect: {
        outbound: [
          { channel: 'out', name: '*.json', file: 'expected/order.json', compare: 'semantic' },
        ],
        artifacts: [{ match: { businessRef: SECRET_PAYLOAD }, status: 'ok' }],
      },
      timeBudgetSeconds: 0.3,
    });
    const target = fakeTarget((_drop, stack) => {
      stack.artifacts.push({
        kind: 'document',
        direction: 'in',
        status: 'error',
        stage: 'parsed',
        ackState: 'none',
        businessRef: SECRET_PAYLOAD,
        errorCode: 'MAPPING_ERROR',
      });
      stack.outbound.get('out')?.push({
        name: `${SECRET_PAYLOAD}.json`,
        bytes: Buffer.from(OUTPUT.replace(EXPECTED_VALUE, 'WRONG-1.00')),
      });
    });
    const reportFile = join(await tempRoot(), 'report.json');
    const { d, out } = deps(target);
    expect(await main(['run', '--scenarios', root, '--report', reportFile], d)).toBe(1);
    const text = out.join('');
    const json = await readFile(reportFile, 'utf8');
    expect(text).toContain(
      'orders-wrong: expected outbound file 1 on channel out differs (semantic compare) within 0.3 s',
    );
    expect(text).toContain(
      'orders-wrong: artifact businessRef=(given) status expected ok, got error (MAPPING_ERROR) within 0.3 s',
    );
    // The format shows the one-line description in the report, text and JSON.
    expect(text).toContain('failed orders-wrong (Orders with a wrong total.)');
    expect(JSON.parse(json).sets[0].failures[0]).toMatchObject({
      scenario: 'orders-wrong',
      description: 'Orders with a wrong total.',
    });
    for (const report of [text, json]) {
      for (const leak of [
        SECRET_PAYLOAD,
        EXPECTED_VALUE,
        'WRONG-1.00',
        INBOUND,
        OUTPUT,
        'UNB',
        'RECEIVER',
        '{"order"',
      ]) {
        expect(report).not.toContain(leak);
      }
    }
  });

  it('AC8 exit code 0 when every chosen set meets its threshold', async () => {
    const root = await tempRoot();
    await writeScenario(root, 'orders');
    await writeScenario(root, 'orders-c', {
      set: 'C',
      tags: ['standard'],
      timeBudgetSeconds: 0.2,
      expect: { artifacts: [{ match: { filename: 'none' } }] },
    });
    const { d, out } = deps();
    // Set C needs 100% critical only, so a failed standard scenario keeps its gate.
    expect(await main(['run', '--scenarios', root], d)).toBe(0);
    expect(out.join('')).toContain('gate G5 (100% critical): met');
    expect(out.join('')).toContain('Result: every set meets its gate');
  });

  it('AC8 exit code 1 when a chosen set misses its threshold', async () => {
    const root = await tempRoot();
    await writeScenario(root, 'orders', { timeBudgetSeconds: 0.2 });
    const { d } = deps(fakeTarget(() => {}));
    expect(await main(['run', '--scenarios', root, '--concurrency', '2'], d)).toBe(1);
  });

  it('section 17 gate thresholds per set use exact counts', () => {
    const many = (n: number, failed: number, set: 'A' | 'D') =>
      Array.from({ length: n }, (_, i) =>
        result(`s${i}`, i >= failed, i % 2 === 0 && i >= failed, set),
      );
    // 19 of 20 is exactly 95%: G3 met; G6 needs 98%.
    expect(buildReport(many(20, 1, 'A'), 'local').sets[0]?.meetsGate).toBe(true);
    expect(buildReport(many(20, 1, 'D'), 'local').sets[0]?.meetsGate).toBe(false);
    expect(buildReport(many(50, 1, 'D'), 'local').sets[0]?.meetsGate).toBe(true);
    // A failed critical scenario misses every gate.
    const critical = buildReport(
      [result('a', false, true, 'C'), result('b', true, false, 'C')],
      'aws',
    );
    expect(critical.sets[0]).toMatchObject({ meetsGate: false, criticalPassRate: 0, passRate: 50 });
    expect(buildReport([result('a', true, false)], 'local').sets[0]?.criticalPassRate).toBe(100);
    expect(formatReport(critical)).toContain('Holdout report (target aws)');
  });
});

describe('command line (format "Running")', () => {
  it('AC7 a scenario path inside the repository is rejected with exit code 2', async () => {
    const { d, err, names } = deps();
    expect(await main(['run', '--scenarios', join(checkoutRoot(), 'tools')], d)).toBe(2);
    expect(err.join('')).toContain('inside this repository');
    expect(names).toEqual([]);
  });

  it('AC7 a manifest with an unknown field, and a path that escapes the scenario folder, are rejected with exit code 2', async () => {
    const unknown = await tempRoot();
    await writeScenario(unknown, 'good');
    await writeScenario(unknown, 'bad', { surprise: true });
    const escaping = await tempRoot();
    await writeScenario(escaping, 'escape', {
      inbound: [{ channel: 'in', file: '../../../x.edi' }],
    });
    for (const root of [unknown, escaping]) {
      const { d, err, names } = deps();
      expect(await main(['run', '--scenarios', root], d)).toBe(2);
      expect(err.join('')).toMatch(/unknown field surprise|leaves the scenario folder/);
      // Nothing runs when one scenario is invalid.
      expect(names).toEqual([]);
    }
  });

  it('AC7 an inbound remote name that would leave the twin folder is rejected with exit code 2', async () => {
    const root = await tempRoot();
    await writeScenario(root, 'traversal', {
      inbound: [{ channel: 'in', file: 'inbound/orders.edi', name: 'a/../../x.edi' }],
    });
    const { d, err, names } = deps();
    expect(await main(['run', '--scenarios', root], d)).toBe(2);
    expect(err.join('')).toContain('invalid manifest (inbound.0.name)');
    expect(err.join('')).not.toContain('x.edi');
    expect(names).toEqual([]);
  });

  it('AC7 usage errors exit with code 2', async () => {
    const root = await tempRoot();
    await writeScenario(root, 'orders');
    const cases = [
      [],
      ['walk'],
      ['run'],
      ['run', '--scenarios', root, '--set', 'E'],
      ['run', '--scenarios', root, '--target', 'cloud'],
      ['run', '--scenarios', root, '--concurrency', '0'],
      ['run', '--scenarios', root, '--bogus'],
    ];
    for (const argv of cases) {
      const { d } = deps();
      expect(await main(argv, d)).toBe(2);
    }
    const { d, out } = deps();
    expect(await main(['--help'], d)).toBe(0);
    expect(out.join('')).toContain('Usage: spur-holdout run');
  });

  it('format SPUR_HOLDOUT_DIR is the default scenario path, and a target that cannot be configured exits 2', async () => {
    const root = await tempRoot();
    await writeScenario(root, 'orders');
    const ok = deps(fakeTarget(), { SPUR_HOLDOUT_DIR: root });
    const config = join(await tempRoot(), 'staging.yaml');
    await writeFile(config, STAGING_YAML);
    expect(await main(['run', '--target', 'aws', '--target-config', config], ok.d)).toBe(0);
    expect(ok.names).toEqual(['aws']);
    expect(ok.target.events.at(-1)).toBe('target closed');
    const refused = deps(fakeTarget(), { SPUR_HOLDOUT_DIR: root });
    refused.d.target = async () => {
      throw new UsageError('no target');
    };
    expect(await main(['run'], refused.d)).toBe(2);
    expect(refused.err.join('')).toContain('no target');
    const broken = deps(fakeTarget(), { SPUR_HOLDOUT_DIR: root });
    broken.d.target = async () => {
      throw new Error('boom');
    };
    await expect(main(['run'], broken.d)).rejects.toThrow('boom');
  });

  it('WP-608f AC3 a registered value is scrubbed from stderr and from an error that escapes main', async () => {
    const root = await tempRoot();
    await writeScenario(root, 'orders');
    const value = 'Registered-Twin-Pw-9031';
    const closing = (error: Error) => {
      const target = fakeTarget();
      target.scrub = (text) => text.replaceAll(value, '(secret)');
      target.close = async () => {
        throw error;
      };
      return deps(target, { SPUR_HOLDOUT_DIR: root });
    };
    const usage = closing(new UsageError(`twin refused ${value}`));
    expect(await main(['run'], usage.d)).toBe(2);
    expect(usage.err.join('')).toContain('twin refused (secret)');
    expect(usage.err.join('')).not.toContain(value);
    const escaping = closing(new Error(`twin refused ${value}`));
    const thrown = await main(['run'], escaping.d).catch((error: Error) => error);
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe('twin refused (secret)');
    expect((thrown as Error).stack).not.toContain(value);
  });

  it('format a report file that cannot be written exits 2 with a clean message', async () => {
    const root = await tempRoot();
    await writeScenario(root, 'orders');
    const { d, err } = deps();
    const reportFile = join(await tempRoot(), 'missing-dir', 'report.json');
    expect(await main(['run', '--scenarios', root, '--report', reportFile], d)).toBe(2);
    expect(err.join('')).toBe('spur-holdout: The report file could not be written\n');
  });
});

describe('WP-608d --target aws options', () => {
  it('WP-608d AC4 --target aws without --target-config, or with an invalid one, exits 2 naming the problem, before any target is built', async () => {
    const root = await tempRoot();
    await writeScenario(root, 'orders');
    const missing = deps();
    expect(await main(['run', '--scenarios', root, '--target', 'aws'], missing.d)).toBe(2);
    expect(missing.err.join('')).toContain('--target aws needs --target-config <file>');
    const dir = await tempRoot();
    const invalid = join(dir, 'staging.yaml');
    await writeFile(invalid, 'apiUrl: http://api.example.test/graphql\n');
    const bad = deps();
    const argv = ['run', '--scenarios', root, '--target', 'aws', '--target-config', invalid];
    expect(await main(argv, bad.d)).toBe(2);
    const message = bad.err.join('');
    expect(message).toContain('Invalid target config');
    expect(message).toContain('apiUrl');
    expect(message).toContain('runnerEmail');
    // A config for the local target is a usage error too.
    const local = deps();
    const config = join(dir, 'ok.yaml');
    await writeFile(config, STAGING_YAML);
    expect(await main(['run', '--scenarios', root, '--target-config', config], local.d)).toBe(2);
    expect(local.err.join('')).toContain('--target-config applies to --target aws only');
    for (const d of [missing, bad, local]) expect(d.names).toEqual([]);
  });

  it('WP-608d AC4 holdout format "Running" a scenario path inside the repository is still refused on --target aws', async () => {
    const config = join(await tempRoot(), 'staging.yaml');
    await writeFile(config, STAGING_YAML);
    const inside = deps();
    const argv = ['run', '--scenarios', join(checkoutRoot(), 'tools'), '--target', 'aws'];
    expect(await main([...argv, '--target-config', config], inside.d)).toBe(2);
    expect(inside.err.join('')).toContain('outside');
    expect(inside.names).toEqual([]);
  });

  it('WP-608d AC5 section 17 the aws report names the target and lists failures by scenario and symptom only', async () => {
    const root = await synthetic();
    const config = join(await tempRoot(), 'staging.yaml');
    await writeFile(config, STAGING_YAML);
    const { d, out } = deps();
    const argv = ['run', '--scenarios', root, '--target', 'aws', '--target-config', config];
    expect(await main(argv, d)).toBe(1);
    const text = out.join('');
    expect(text).toContain('Holdout report (target aws)');
    expect(text).toContain('orders-late: expected outbound file');
    for (const leak of [SECRET_PAYLOAD, EXPECTED_VALUE, INBOUND, OUTPUT]) {
      expect(text).not.toContain(leak);
    }
  });

  it('WP-608d Q-690 a SPUR_ENV of production refuses the target config before any target is built', async () => {
    const root = await tempRoot();
    await writeScenario(root, 'orders');
    const config = join(await tempRoot(), 'staging.yaml');
    await writeFile(config, STAGING_YAML);
    const refused = deps(fakeTarget(), { SPUR_ENV: 'production' });
    const argv = ['run', '--scenarios', root, '--target', 'aws', '--target-config', config];
    expect(await main(argv, refused.d)).toBe(2);
    expect(refused.err.join('')).toContain('SPUR_ENV is production');
    expect(refused.names).toEqual([]);
  });
});
