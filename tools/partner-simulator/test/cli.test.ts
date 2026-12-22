import { readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  isPersonaName,
  loadPersona,
  PERSONA_DIR,
  PERSONA_NAMES,
  parsePersona,
} from '../src/config.ts';
import { chaos, tempDir } from './helpers.ts';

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
});
