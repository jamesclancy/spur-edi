import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const srcDir = join(import.meta.dirname, '..', 'src');
const files = readdirSync(srcDir, { recursive: true, encoding: 'utf8' })
  .filter((f) => f.endsWith('.ts'))
  .map((f) => ({ file: f, text: readFileSync(join(srcDir, f), 'utf8') }));

describe('packages/channels/src boundaries', () => {
  it('REQ-ARC-001 imports no AWS SDK', () => {
    expect(files.length).toBeGreaterThan(5);
    for (const { file, text } of files) {
      expect(text, file).not.toMatch(/from\s+['"]@aws-sdk\//);
      expect(text, file).not.toMatch(/import\(\s*['"]@aws-sdk\//);
      expect(text, file).not.toMatch(/require\(\s*['"]@aws-sdk\//);
    }
  });

  it('REQ-CON-006 never reads the wall clock with Date.now() or new Date()', () => {
    for (const { file, text } of files) {
      expect(text, file).not.toMatch(/Date\.now\s*\(/);
      expect(text, file).not.toMatch(/new Date\(\s*\)/);
    }
  });
});
