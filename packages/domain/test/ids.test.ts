import { describe, expect, it } from 'vitest';
import {
  childId,
  childIdName,
  idSchema,
  newId,
  SPUR_ID_NAMESPACE,
  uuidV5Schema,
  uuidV7Schema,
  uuidV7Time,
} from '../src/ids.ts';
import type { Stage } from '../src/vocab.ts';
import golden from './fixtures/ids.json' with { type: 'json' };

const PARENT = '0193f5c0-7d2a-7b3e-9c41-5a6b7c8d9e0f';
const OTHER = '0193f5c0-7d2a-7b3e-9c41-5a6b7c8d9e10';

const fixedClock = (iso: string) => ({ now: () => new Date(iso) });

/** RFC 9562 UUIDv5 computed with WebCrypto, independent of the uuid package. */
async function referenceV5(name: string, namespace: string): Promise<string> {
  const ns = Uint8Array.from(namespace.replaceAll('-', '').match(/../g) ?? [], (h) =>
    Number.parseInt(h, 16),
  );
  const data = new Uint8Array([...ns, ...new TextEncoder().encode(name)]);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-1', data)).slice(0, 16);
  hash[6] = ((hash[6] ?? 0) & 0x0f) | 0x50;
  hash[8] = ((hash[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...hash].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

describe('childId', () => {
  it('REQ-CON-007 REQ-ENG-004 matches the committed golden values', () => {
    expect(golden.namespace).toBe(SPUR_ID_NAMESPACE);
    for (const c of golden.cases) {
      expect(childIdName(c.parentId, c.stage as Stage, c.index)).toBe(c.name);
      expect(childId(c.parentId, c.stage as Stage, c.index)).toBe(c.id);
    }
  });

  it('REQ-CON-007 golden values equal an independent RFC 9562 UUIDv5 computation', async () => {
    for (const c of golden.cases) {
      expect(await referenceV5(c.name, SPUR_ID_NAMESPACE)).toBe(c.id);
    }
  });

  it('REQ-CON-007 is a valid UUIDv5 and stable across calls', () => {
    const id = childId(PARENT, 'parsed', 3);
    expect(uuidV5Schema.safeParse(id).success).toBe(true);
    expect(childId(PARENT, 'parsed', 3)).toBe(id);
  });

  it('REQ-ENG-004 differs when any input differs', () => {
    const base = childId(PARENT, 'parsed', 1);
    expect(childId(OTHER, 'parsed', 1)).not.toBe(base);
    expect(childId(PARENT, 'translated', 1)).not.toBe(base);
    expect(childId(PARENT, 'parsed', 2)).not.toBe(base);
    expect(childId(PARENT, 'parsed', 11)).not.toBe(childId(PARENT, 'parsed', 1));
  });

  it('REQ-CON-007 treats an upper-case parent id like its lower-case form', () => {
    expect(childId(PARENT.toUpperCase(), 'sent', 0)).toBe(childId(PARENT, 'sent', 0));
  });

  it('REQ-CON-007 rejects a non-UUID parent, an unknown stage and a bad index', () => {
    expect(() => childId('not-a-uuid', 'parsed', 0)).toThrow(
      expect.objectContaining({ code: 'INTERNAL' }),
    );
    expect(() => childId(PARENT, 'bogus' as Stage, 0)).toThrow(
      expect.objectContaining({ code: 'INTERNAL' }),
    );
    for (const index of [-1, 1.5, Number.NaN]) {
      expect(() => childId(PARENT, 'parsed', index)).toThrow(
        expect.objectContaining({ code: 'INTERNAL' }),
      );
    }
  });
});

describe('newId', () => {
  it('REQ-CON-007 REQ-CON-006 returns a UUIDv7 whose timestamp equals the injected clock', () => {
    const iso = '2026-12-21T10:11:12.345Z';
    const id = newId(fixedClock(iso));
    expect(uuidV7Schema.safeParse(id).success).toBe(true);
    expect(uuidV7Time(id)).toBe(Date.parse(iso));
  });

  it('REQ-CON-007 returns distinct ids for the same instant', () => {
    const clock = fixedClock('2026-01-01T00:00:00.000Z');
    const ids = new Set(Array.from({ length: 100 }, () => newId(clock)));
    expect(ids.size).toBe(100);
  });

  it('REQ-CON-006 rejects an invalid clock time', () => {
    expect(() => newId({ now: () => new Date(Number.NaN) })).toThrow(
      expect.objectContaining({ code: 'INTERNAL' }),
    );
  });

  it('REQ-CON-007 uuidV7Time rejects a non-v7 id', () => {
    expect(() => uuidV7Time(childId(PARENT, 'parsed', 0))).toThrow(
      expect.objectContaining({ code: 'INTERNAL' }),
    );
  });

  it('REQ-CON-007 id schemas accept UUIDs and reject other strings', () => {
    expect(idSchema.safeParse(PARENT).success).toBe(true);
    expect(idSchema.safeParse('123').success).toBe(false);
    expect(uuidV7Schema.safeParse(childId(PARENT, 'parsed', 0)).success).toBe(false);
  });
});
