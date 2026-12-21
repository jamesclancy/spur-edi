import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const as2Dir = join(import.meta.dirname, '..', 'src', 'as2');

describe('as2 channel boundaries (WP-407 AC8)', () => {
  it('REQ-ARC-001 the as2 channel imports no AWS SDK; the transport is an interface', () => {
    const files = readdirSync(as2Dir).filter((f) => f.endsWith('.ts'));
    expect(files).toContain('transport.ts');
    for (const file of files) {
      const text = readFileSync(join(as2Dir, file), 'utf8');
      expect(text, file).not.toMatch(/(?:from\s+|import\(\s*|require\(\s*)['"]@aws-sdk\//);
    }
  });
});
