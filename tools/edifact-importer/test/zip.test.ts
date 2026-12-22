import { describe, expect, it } from 'vitest';
import { readZip } from '../src/index.ts';
import { buildZip } from './helpers.ts';

const text = (s: string): Uint8Array => new TextEncoder().encode(s);

describe('ZIP reader on Node built-ins', () => {
  it('WP-111 REQ-GRM-011 reads stored and deflated entries and skips folders', () => {
    const zip = buildZip([
      { name: 'dir/', data: new Uint8Array(), deflate: false },
      { name: 'A.96A', data: text('stored text'), deflate: false },
      { name: 'dir/B.96A', data: text('deflated text '.repeat(50)) },
    ]);
    const entries = readZip(zip);
    expect(entries.map((e) => e.name)).toEqual(['A.96A', 'dir/B.96A']);
    expect(new TextDecoder().decode(entries[0]?.data)).toBe('stored text');
    expect(new TextDecoder().decode(entries[1]?.data)).toBe('deflated text '.repeat(50));
  });

  it('WP-111 AC9 rejects bytes that are not a ZIP archive, such as an HTML challenge page', () => {
    expect(() => readZip(text('<html>Just a moment...</html>'.padEnd(64)), 'd96a.zip')).toThrow(
      /d96a.zip: not a ZIP archive/,
    );
  });

  it('WP-111 REQ-GRM-011 rejects a corrupted entry, an unknown method and encryption', () => {
    const good = buildZip([{ name: 'A', data: text('hello'), deflate: false }]);
    const corrupt = good.slice();
    corrupt[30 + 1] = 'X'.charCodeAt(0);
    expect(() => readZip(corrupt)).toThrow(/fails its CRC or size check/);

    const method = good.slice();
    new DataView(method.buffer).setUint16(method.length - 69 + 10, 99, true);
    expect(() => readZip(method)).toThrow(/unsupported compression method 99/);

    const encrypted = good.slice();
    new DataView(encrypted.buffer).setUint16(encrypted.length - 69 + 8, 1, true);
    expect(() => readZip(encrypted)).toThrow(/is encrypted/);

    const broken = good.slice();
    new DataView(broken.buffer).setUint32(broken.length - 69, 0, true);
    expect(() => readZip(broken)).toThrow(/broken central directory/);

    const noLocal = good.slice();
    new DataView(noLocal.buffer).setUint32(0, 0, true);
    expect(() => readZip(noLocal)).toThrow(/has no local header/);
  });
});
