import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { insideFolder, loadScenario, loadScenarios, UsageError } from '../src/manifest.ts';
import { checkoutRoot, isInside, scenarioRoot } from '../src/paths.ts';
import { manifest, tempRoot, writeScenario } from './helpers.ts';

describe('manifest loading (format "Manifest")', () => {
  it('format a valid scenario loads with its name, set, tag and defaults', async () => {
    const root = await tempRoot();
    await writeScenario(root, 'orders-basic');
    await writeScenario(root, 'orders-standard', { tags: ['standard'] });
    await writeScenario(root, 'set-b', { set: 'B' });
    await writeFile(join(root, 'sets', 'A', 'README'), 'not a scenario');
    const all = await loadScenarios(root);
    expect(all.map((s) => [s.set, s.name, s.critical])).toEqual([
      ['A', 'orders-basic', true],
      ['A', 'orders-standard', false],
      ['B', 'set-b', true],
    ]);
    expect(all[0]?.manifest.inbound?.[0]?.afterSeconds).toBe(0);
    expect((await loadScenarios(root, 'B')).map((s) => s.name)).toEqual(['set-b']);
    await expect(loadScenarios(root, 'C')).rejects.toThrow('No scenarios in set C');
    await expect(loadScenarios(await tempRoot())).rejects.toThrow('No scenarios under sets/');
  });

  it('AC7 a manifest with an unknown field is rejected', async () => {
    const root = await tempRoot();
    await writeScenario(root, 'extra', { colour: 'blue' });
    await expect(loadScenarios(root)).rejects.toThrow(
      'Scenario extra: invalid manifest ((root): unknown field colour)',
    );
    const nested = await tempRoot();
    await writeScenario(nested, 'nested', {
      expect: { artifacts: [{ match: { kind: 'file', colour: 'x' } }] },
    });
    await expect(loadScenarios(nested)).rejects.toThrow('unknown field colour');
  });

  it('AC7 a path that escapes the scenario folder is rejected', async () => {
    for (const bundle of ['../other/bundle.zip', '/etc/passwd', '.', 'a/../../x']) {
      const root = await tempRoot();
      await writeScenario(root, 'escape', { bundle });
      await expect(loadScenarios(root)).rejects.toThrow(
        'Scenario escape: a manifest path leaves the scenario folder',
      );
    }
    // A symbolic link that points out of the folder escapes too.
    const root = await tempRoot();
    const folder = await writeScenario(root, 'linked', { bundle: 'link.zip' });
    await symlink(join(root, 'outside.zip'), join(folder, 'link.zip'));
    await writeFile(join(root, 'outside.zip'), 'x');
    await expect(loadScenarios(root)).rejects.toThrow('leaves the scenario folder');
    expect(() => insideFolder('/s', 'ok/file', 'n')).not.toThrow();
  });

  it('AC7 an inbound remote name that is not a plain file name is rejected', async () => {
    const bad = [
      'a/../../x.edi',
      'sub/po.edi',
      'a\\b.edi',
      'nul\0.edi',
      '.',
      '..',
      '.hidden.edi',
      '',
    ];
    for (const name of bad) {
      const root = await tempRoot();
      await writeScenario(root, 'remote', {
        inbound: [{ channel: 'in', file: 'inbound/orders.edi', name }],
      });
      await expect(loadScenarios(root)).rejects.toThrow(
        'Scenario remote: invalid manifest (inbound.0.name)',
      );
    }
    // The default, the file's base name, must be a plain file name too.
    const hidden = await tempRoot();
    await writeScenario(hidden, 'hidden', {
      inbound: [{ channel: 'in', file: 'inbound/.orders.edi' }],
    });
    await expect(loadScenarios(hidden)).rejects.toThrow('invalid manifest (inbound.0.name)');
    const ok = await tempRoot();
    await writeScenario(ok, 'plain', {
      inbound: [{ channel: 'in', file: 'inbound/orders.edi', name: 'PO 1..2.edi' }],
    });
    expect((await loadScenarios(ok))[0]?.manifest.inbound?.[0]?.name).toBe('PO 1..2.edi');
  });

  it('format invalid scenarios are rejected naming the scenario and field only', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ set: 'B' }, 'set does not match its folder'],
      [{ tags: ['critical', 'standard'] }, 'invalid manifest (tags)'],
      [{ format: 3 }, 'invalid manifest (format)'],
      [{ inbound: [] }, 'invalid manifest (inbound)'],
      [{ bundle: 'missing.zip' }, 'a file the manifest names is missing'],
      [
        {
          expect: {
            outbound: [
              {
                channel: 'o',
                name: 'x',
                file: 'expected/order.json',
                compare: 'semantic',
                ignore: ['BGM[0]'],
              },
            ],
          },
        },
        'ignore entry index starts at 1',
      ],
    ];
    for (const [over, message] of cases) {
      const root = await tempRoot();
      const folder = await writeScenario(root, 'bad', over);
      await expect(loadScenario(folder, 'A')).rejects.toThrow(message);
    }
    const root = await tempRoot();
    await mkdir(join(root, 'sets', 'A', 'Bad_Name'), { recursive: true });
    await expect(loadScenarios(root)).rejects.toThrow('folder name');
    const empty = await tempRoot();
    await mkdir(join(empty, 'sets', 'A', 'no-manifest'), { recursive: true });
    await expect(loadScenarios(empty)).rejects.toBeInstanceOf(UsageError);
    expect(manifest().set).toBe('A');
  });
});

describe('scenario root (format "Running")', () => {
  it('AC7 a scenario path inside the repository is refused', async () => {
    const checkout = checkoutRoot();
    expect(() => scenarioRoot(checkout)).toThrow('inside this repository');
    expect(() => scenarioRoot(join(checkout, 'specs'))).toThrow('inside this repository');
    expect(() => scenarioRoot(join(checkout, 'no-such-folder'))).toThrow('does not exist');
    const outside = await tempRoot();
    expect(scenarioRoot(outside)).toContain('spur-holdout-');
    // A link from outside into the checkout is refused as well.
    await symlink(checkout, join(outside, 'link'));
    expect(() => scenarioRoot(join(outside, 'link'))).toThrow('inside this repository');
    expect(() => checkoutRoot('/no/such/file.ts')).toThrow('not inside a Spur checkout');
    expect(isInside('/a', '/a/..b')).toBe(true);
    expect(isInside('/a', '/a', true)).toBe(true);
    expect(isInside('/a', '/b')).toBe(false);
  });
});
