import { createHash } from 'node:crypto';
import { unzipSync, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  BUNDLE_FILES,
  BUNDLE_FORMAT_VERSION,
  BUNDLE_MAX_BYTES,
  BUNDLE_MAX_UNZIPPED_BYTES,
  type BundleContent,
  buildBundleArchive,
  bundleManifestSchema,
  canonicalJson,
  readBundleArchive,
} from '../src/config/bundle-archive.ts';
import { sha256OfBytes } from '../src/config/sha256.ts';
import * as domain from '../src/index.ts';

// WP-536 (SPEC-Q-571): the config bundle archive format, moved from `@spur/graphql` unchanged in
// behaviour. The import diff and the bundle resolvers stay in packages/graphql/test/bundles.test.ts.

const BUNDLE_A = '01940000-0000-7000-8000-00000000b001';
const BUNDLE_B = '01940000-0000-7000-8000-00000000b002';
const FIXED = '2026-12-22T10:00:00.000Z';

const content = (): BundleContent => ({
  partners: [
    { code: 'BIGBOX', name: 'Big Box', attributes: { z: 1, a: { y: 2, b: 3 } } },
    { code: 'RETAILCO', name: 'Retail Co' },
  ],
  partnerGroups: [],
  envelopeProfiles: [],
  channels: [{ code: 'AS2-IN', settings: { url: 'https://example.invalid' } }],
  routes: [],
  rules: [],
  grammars: [],
  mappings: [],
  codeLists: [],
});

/** Every entity file filled, with nesting, unicode and a mapping with versions and test cases. */
const fullContent = (): BundleContent => ({
  partners: [
    {
      code: 'BIGBOX',
      name: 'Big Box Größe',
      active: true,
      attributes: { acknowledgement: { kind: 'x12-997', outboundLeg: { route: 'R', seq: 1 } } },
    },
  ],
  partnerGroups: [{ code: 'RETAIL', name: 'Retail', members: ['BIGBOX'] }],
  envelopeProfiles: [{ code: 'X12-5010', standard: 'X12', settings: { isa: { id: 'SPUR' } } }],
  channels: [{ code: 'AS2-IN', kind: 'as2', settings: { url: 'https://example.invalid' } }],
  routes: [{ code: 'R', name: 'R', outbound: [{ seq: 1, channel: 'AS2-IN' }] }],
  rules: [{ code: 'RULE-1', priority: 10, when: { partner: 'BIGBOX' } }],
  grammars: [{ code: 'X12-850', body: { segments: ['BEG', 'PO1'] } }],
  mappings: [
    {
      code: 'M-850',
      versions: [{ version: 1, source: 'out = in;', sourceHash: 'a'.repeat(64) }],
      testCases: [{ name: 'one line' }],
    },
  ],
  codeLists: [{ code: 'UOM', entries: [{ code: 'EA', values: { label: 'Each' } }] }],
});

const meta = (bundleId: string, exportedAt: string) => ({
  bundleId,
  sourceTenant: 'acme',
  sourceEnv: 'local',
  exportedAt,
  scope: 'all' as const,
});

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const text = (bytes: Uint8Array | undefined) => Buffer.from(bytes ?? []).toString('utf8');
const utf8 = (value: unknown) => new Uint8Array(Buffer.from(JSON.stringify(value)));

/** An archive whose files are replaced after the manifest was built. */
function tampered(change: (files: Record<string, Uint8Array>) => void): Uint8Array {
  const files = unzipSync(buildBundleArchive(content(), meta(BUNDLE_A, FIXED)).bytes);
  change(files);
  return zipSync(files);
}

/** Sets the declared uncompressed size of one zip entry, in its local and central headers. */
function declareSize(zip: Uint8Array, name: string, size: number): Uint8Array {
  const out = new Uint8Array(zip);
  const view = new DataView(out.buffer);
  const nameBytes = Buffer.from(name);
  for (let i = 0; i + 46 < out.length; i++) {
    const sig = view.getUint32(i, true);
    const local = sig === 0x04034b50;
    const central = sig === 0x02014b50;
    if (!local && !central) continue;
    const nameAt = i + (local ? 30 : 46);
    const length = view.getUint16(i + (local ? 26 : 28), true);
    if (
      length === nameBytes.length &&
      nameBytes.equals(Buffer.from(out.subarray(nameAt, nameAt + length)))
    ) {
      view.setUint32(i + (local ? 22 : 24), size, true);
    }
  }
  return out;
}

describe('WP-536 the bundle archive module in @spur/domain', () => {
  it('REQ-API-009 SPEC-Q-571 the package index exports the archive functions', () => {
    expect(domain.buildBundleArchive).toBe(buildBundleArchive);
    expect(domain.readBundleArchive).toBe(readBundleArchive);
    expect(domain.canonicalJson).toBe(canonicalJson);
    expect(domain.BUNDLE_FORMAT_VERSION).toBe(1);
    expect(domain.BUNDLE_MAX_BYTES).toBe(64 * 1024 * 1024);
    expect(domain.BUNDLE_MAX_UNZIPPED_BYTES).toBe(256 * 1024 * 1024);
  });

  // Archive digests computed with `@spur/graphql`'s implementation on main before the move: the
  // moved module writes the same bytes (WP-536 AC1).
  it.each([
    [
      'the small fixture',
      content,
      {},
      'beecb78da9c52aae2bf911a3482ec008444e9b629af42a1185e5d47bec921236',
    ],
    [
      'the full fixture with warnings',
      fullContent,
      { danglingAckLegs: ['Q', 'BIGBOX'] },
      '4735bc588fa79812b6bcbd14feb4c3d2f383c6a8613e2bd52d0a486f0d1b1a7f',
    ],
  ])('REQ-API-009 AC1 %s builds the same bytes as before the move', (_, make, warnings, digest) => {
    const { bytes } = buildBundleArchive(make(), meta(BUNDLE_A, FIXED), warnings);
    expect(sha256(bytes)).toBe(digest);
  });

  it.each([
    ['the small fixture', content],
    ['the full fixture', fullContent],
  ])(
    'REQ-API-009 AC1 a bundle read from the domain module round-trips %s byte for byte',
    (_, make) => {
      const built = buildBundleArchive(make(), meta(BUNDLE_A, FIXED), { danglingAckLegs: ['Q'] });
      const read = readBundleArchive(built.bytes);
      if (!read.ok) throw new Error(read.message);
      expect(read.manifest).toEqual(built.manifest);
      expect(read.content).toEqual(JSON.parse(JSON.stringify(make())));
      const { formatVersion: _v, counts: _c, files: _f, warnings, ...again } = read.manifest;
      const rebuilt = buildBundleArchive(read.content, again, warnings);
      expect(Buffer.from(rebuilt.bytes).equals(Buffer.from(built.bytes))).toBe(true);
    },
  );

  it('Q-076 bundleManifestSchema accepts a built manifest and refuses another format version', () => {
    const { manifest } = buildBundleArchive(content(), meta(BUNDLE_A, FIXED));
    expect(bundleManifestSchema.parse(manifest)).toEqual(manifest);
    expect(bundleManifestSchema.safeParse({ ...manifest, formatVersion: 2 }).success).toBe(false);
    expect(BUNDLE_FORMAT_VERSION).toBe(1);
  });
});

describe('WP-536 the plain JavaScript SHA-256 of bundle files', () => {
  it('REQ-SEC-003 matches node:crypto at every padding boundary', () => {
    for (const length of [0, 1, 3, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1000, 70_000]) {
      const bytes = Uint8Array.from({ length }, (_, i) => (i * 31 + 7) & 0xff);
      expect(sha256OfBytes(bytes), `length ${length}`).toBe(sha256(bytes));
    }
    expect(sha256OfBytes(new TextEncoder().encode('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});

describe('WP-536 bundle serialization (moved from WP-522)', () => {
  it('REQ-SEC-003 canonicalJson sorts object keys at every level and keeps array order', () => {
    expect(canonicalJson({ b: [{ d: 1, c: 2 }], a: null, u: undefined })).toBe(
      '{\n  "a": null,\n  "b": [\n    {\n      "c": 2,\n      "d": 1\n    }\n  ]\n}\n',
    );
    expect(canonicalJson({ x: 1, y: 2 })).toBe(canonicalJson({ y: 2, x: 1 }));
  });

  it('REQ-API-008 two archives of the same content differ only in the manifest id and time', () => {
    const a = buildBundleArchive(content(), meta(BUNDLE_A, '2026-12-22T10:00:00.000Z'));
    const b = buildBundleArchive(content(), meta(BUNDLE_B, '2026-12-22T11:00:00.000Z'));
    const fa = unzipSync(a.bytes);
    const fb = unzipSync(b.bytes);
    expect(Object.keys(fa)).toEqual([...Object.values(BUNDLE_FILES), 'manifest.json']);
    for (const name of Object.values(BUNDLE_FILES)) expect(fa[name]).toEqual(fb[name]);
    const { bundleId: _a, exportedAt: _ta, ...restA } = a.manifest;
    const { bundleId: _b, exportedAt: _tb, ...restB } = b.manifest;
    expect(restA).toEqual(restB);
    // Same meta, same bytes: the zip carries no clock-dependent field.
    const again = buildBundleArchive(content(), meta(BUNDLE_A, '2026-12-22T10:00:00.000Z'));
    expect(Buffer.from(again.bytes).equals(Buffer.from(a.bytes))).toBe(true);
  });

  it('Q-076 the manifest has format version, counts and the SHA-256 of each file', () => {
    const { bytes, manifest } = buildBundleArchive(content(), meta(BUNDLE_A, FIXED));
    const files = unzipSync(bytes);
    expect(manifest).toMatchObject({
      formatVersion: 1,
      sourceTenant: 'acme',
      scope: 'all',
      counts: { partners: 2, channels: 1, routes: 0 },
    });
    expect(manifest.files['partners.json']).toBe(sha256(files['partners.json'] as Uint8Array));
    expect(JSON.parse(text(files['manifest.json']))).toEqual(manifest);
  });

  it('Q-380 dangling legs are written sorted into the manifest, and only when there are some', () => {
    const { bytes, manifest } = buildBundleArchive(content(), meta(BUNDLE_A, FIXED), {
      danglingAckLegs: ['Q', 'BIGBOX', 'Q'],
    });
    expect(manifest.warnings).toEqual({ danglingAckLegs: ['BIGBOX', 'Q'] });
    expect(JSON.parse(text(unzipSync(bytes)['manifest.json'])).warnings).toEqual({
      danglingAckLegs: ['BIGBOX', 'Q'],
    });
    for (const warnings of [undefined, {}, { danglingAckLegs: [] }]) {
      const built = buildBundleArchive(content(), meta(BUNDLE_A, FIXED), warnings);
      expect('warnings' in built.manifest).toBe(false);
      expect(text(unzipSync(built.bytes)['manifest.json'])).not.toContain('warnings');
      expect(
        Buffer.from(built.bytes).equals(
          Buffer.from(buildBundleArchive(content(), meta(BUNDLE_A, FIXED)).bytes),
        ),
      ).toBe(true);
    }
  });

  it('Q-380 a manifest with or without warnings reads back, format version 1', () => {
    const old = readBundleArchive(buildBundleArchive(content(), meta(BUNDLE_A, FIXED)).bytes);
    expect(old.ok && old.manifest.warnings).toBeUndefined();
    expect(old.ok && old.manifest.formatVersion).toBe(1);
    const warned = readBundleArchive(
      buildBundleArchive(content(), meta(BUNDLE_A, FIXED), { danglingAckLegs: ['Q'] }).bytes,
    );
    expect(warned.ok && warned.manifest).toMatchObject({
      formatVersion: 1,
      warnings: { danglingAckLegs: ['Q'] },
    });
  });
});

describe('WP-536 reading an uploaded bundle (moved from WP-522)', () => {
  it('Q-076 readBundleArchive reads an exported archive back', () => {
    const { bytes, manifest } = buildBundleArchive(content(), meta(BUNDLE_A, FIXED));
    const read = readBundleArchive(bytes);
    expect(read).toEqual({ ok: true, manifest, content: JSON.parse(JSON.stringify(content())) });
  });

  it.each([
    ['bytes that are not a zip', () => new Uint8Array([1, 2, 3]), 'not a zip archive'],
    [
      'a file changed after export',
      () => tampered((f) => (f['partners.json'] = utf8([{ code: 'EVIL' }]))),
      'partners.json does not match its manifest checksum',
    ],
    [
      'another format version',
      () =>
        tampered((f) => {
          const m = JSON.parse(text(f['manifest.json']));
          f['manifest.json'] = utf8({ ...m, formatVersion: 2 });
        }),
      'Unsupported bundle format version; expected 1',
    ],
    [
      'an invalid manifest of format version 1',
      () =>
        tampered((f) => {
          const m = JSON.parse(text(f['manifest.json']));
          f['manifest.json'] = utf8({ ...m, scope: 'some' });
        }),
      'The bundle manifest is invalid',
    ],
    [
      'a missing manifest',
      () => tampered((f) => delete f['manifest.json']),
      'The bundle has no readable manifest.json',
    ],
    [
      'a file outside the format',
      () => tampered((f) => (f['secrets.json'] = utf8({}))),
      'holds files that are not part of the format',
    ],
    [
      'a missing entity file',
      () => tampered((f) => delete f['routes.json']),
      'The bundle has no routes.json',
    ],
  ])('Q-076 readBundleArchive refuses %s', (_, bytes, message) => {
    const read = readBundleArchive(bytes());
    expect(read.ok).toBe(false);
    expect(read.ok ? '' : read.message).toContain(message);
  });

  it('Q-076 a manifest that starts with a byte order mark is unreadable, as before the move', () => {
    const read = readBundleArchive(
      tampered((f) => {
        f['manifest.json'] = new Uint8Array([0xef, 0xbb, 0xbf, ...(f['manifest.json'] ?? [])]);
      }),
    );
    expect(read).toEqual({ ok: false, message: 'The bundle has no readable manifest.json' });
  });

  it('Q-076 an entity file that is not a list of coded entities, or miscounted, is refused', () => {
    const replace = (name: string, value: unknown, count?: number) =>
      tampered((f) => {
        const bytes = utf8(value);
        f[name] = bytes;
        const m = JSON.parse(text(f['manifest.json']));
        m.files[name] = sha256(bytes);
        if (count !== undefined) m.counts.partners = count;
        f['manifest.json'] = utf8(m);
      });
    expect(readBundleArchive(replace('partners.json', [{ name: 'no code' }]))).toEqual({
      ok: false,
      message: 'partners.json is not a list of entities with codes',
    });
    expect(readBundleArchive(replace('partners.json', [{ code: 'ONE' }]))).toEqual({
      ok: false,
      message: 'partners.json does not match its manifest count',
    });
    expect(readBundleArchive(replace('partners.json', [{ code: 'ONE' }], 1)).ok).toBe(true);
  });
});

describe('WP-536 REQ-SEC-003 upload limits and integrity (moved from WP-522)', () => {
  it('SPEC-Q-217 a staged bundle over 64 MiB is refused before it is unpacked', () => {
    const read = readBundleArchive(new Uint8Array(BUNDLE_MAX_BYTES + 1));
    expect(read).toEqual({ ok: false, message: 'The bundle is too large' });
  });

  it('SPEC-Q-217 entries declaring more than 256 MiB in total are refused without inflating', () => {
    const bytes = buildBundleArchive(content(), meta(BUNDLE_A, FIXED)).bytes;
    const huge = declareSize(bytes, 'partners.json', BUNDLE_MAX_UNZIPPED_BYTES + 1);
    expect(readBundleArchive(huge)).toEqual({ ok: false, message: 'The bundle is too large' });
  });

  it('REQ-SEC-003 an entry that understates its size fails its checksum', () => {
    const bytes = buildBundleArchive(content(), meta(BUNDLE_A, FIXED)).bytes;
    const read = readBundleArchive(declareSize(bytes, 'partners.json', 10));
    expect(read).toEqual({
      ok: false,
      message: 'partners.json does not match its manifest checksum',
    });
  });

  it('SPEC-Q-217 a file that repeats an entity code is refused', () => {
    const repeated = { ...content(), partners: [{ code: 'BIGBOX' }, { code: 'BIGBOX' }] };
    const bytes = buildBundleArchive(repeated, meta(BUNDLE_A, FIXED)).bytes;
    expect(readBundleArchive(bytes)).toEqual({
      ok: false,
      message: 'partners.json repeats an entity code',
    });
  });
});
