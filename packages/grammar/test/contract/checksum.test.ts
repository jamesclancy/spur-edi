import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

declare global {
  interface ImportMeta {
    glob(
      pattern: string | string[],
      options: { query: '?raw'; import: 'default'; eager: true },
    ): Record<string, string>;
  }
}

const raw = import.meta.glob(['../../schema/grammar.v1.json', '../../schema/CHECKSUM'], {
  query: '?raw',
  import: 'default',
  eager: true,
});
const changeRequests = import.meta.glob('../../../../specs/cr/CR-*.md', {
  query: '?raw',
  import: 'default',
  eager: true,
});

const schemaText = raw['../../schema/grammar.v1.json'] ?? '';
const checksumLine = (raw['../../schema/CHECKSUM'] ?? '')
  .split('\n')
  .find((line) => line.trim() !== '' && !line.startsWith('#'));
const [recorded, fileName, reason] = (checksumLine ?? '').trim().split(/\s+/);

describe('grammar.v1.json frozen contract', () => {
  it('REQ-GRM-001 matches the checksum recorded in schema/CHECKSUM', () => {
    expect(fileName).toBe('grammar.v1.json');
    const actual = createHash('sha256').update(schemaText, 'utf8').digest('hex');
    expect(
      actual,
      'grammar.v1.json changed: raise a CR in specs/cr/ and record the new checksum with its CR id',
    ).toBe(recorded);
  });

  it('REQ-GRM-001 names an existing change request for every change after the first version', () => {
    if (reason === 'initial') return;
    expect(reason, 'CHECKSUM must end with "initial" or a CR id').toMatch(/^CR-\d{3,}$/);
    const names = Object.keys(changeRequests).map((p) => p.slice(p.lastIndexOf('/') + 1));
    expect(names.some((n) => n.startsWith(`${reason}`))).toBe(true);
  });
});
