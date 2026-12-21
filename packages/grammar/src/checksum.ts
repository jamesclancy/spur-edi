// Checksums for effective grammars (REQ-GRM-003). Pure TypeScript, so the package needs neither a
// Node module nor Web Crypto typings and stays usable in the browser editor (REQ-CON-002).

/**
 * Canonical JSON: object keys sorted by code unit, arrays in order, no whitespace. `undefined`
 * members are dropped, as JSON.stringify does.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v ?? null)).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function utf8(text: string): number[] {
  const out: number[] = [];
  for (const char of text) {
    // Lone surrogates encode as U+FFFD, as TextEncoder does.
    const raw = char.codePointAt(0) ?? 0;
    const cp = raw >= 0xd800 && raw <= 0xdfff ? 0xfffd : raw;
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    else
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 63),
        0x80 | ((cp >> 6) & 63),
        0x80 | (cp & 63),
      );
  }
  return out;
}

/** Big-endian 32-bit words from hex. */
function words(hex: string): DataView {
  const view = new DataView(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < hex.length; i += 8)
    view.setUint32(i / 2, Number.parseInt(hex.slice(i, i + 8), 16));
  return view;
}

// FIPS 180-4: initial hash value, and the round constants (cube roots of the first 64 primes).
const H0 = '6a09e667bb67ae853c6ef372a54ff53a510e527f9b05688c1f83d9ab5be0cd19';
const K = words(
  '428a2f9871374491b5c0fbcfe9b5dba53956c25b59f111f1923f82a4ab1c5ed5d807aa9812835b01243185be550c7dc372be5d7480deb1fe9bdc06a7c19bf174e49b69c1efbe47860fc19dc6240ca1cc2de92c6f4a7484aa5cb0a9dc76f988da983e5152a831c66db00327c8bf597fc7c6e00bf3d5a7914706ca635114292967' +
    '27b70a852e1b21384d2c6dfc53380d13650a7354766a0abb81c2c92e92722c85a2bfe8a1a81a664bc24b8b70c76c51a3d192e819d6990624f40e3585106aa07019a4c1161e376c082748774c34b0bcb5391c0cb34ed8aa4a5b9cca4f682e6ff3748f82ee78a5636f84c878148cc7020890befffaa4506cebbef9a3f7c67178f2',
);

const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));

/** SHA-256 (FIPS 180-4) of the UTF-8 bytes of `text`, as lower-case hex. */
export function sha256Hex(text: string): string {
  const bytes = utf8(text);
  const msg = new DataView(new ArrayBuffer(Math.ceil((bytes.length + 9) / 64) * 64));
  bytes.forEach((b, i) => {
    msg.setUint8(i, b);
  });
  msg.setUint8(bytes.length, 0x80);
  msg.setUint32(msg.byteLength - 8, Math.floor(bytes.length / 2 ** 29));
  msg.setUint32(msg.byteLength - 4, bytes.length * 8);
  const h = words(H0);
  const w = new DataView(new ArrayBuffer(256));
  const W = (i: number): number => w.getUint32(i * 4);
  for (let block = 0; block < msg.byteLength; block += 64) {
    for (let i = 0; i < 64; i++) {
      if (i < 16) {
        w.setUint32(i * 4, msg.getUint32(block + i * 4));
        continue;
      }
      const s0 = rotr(W(i - 15), 7) ^ rotr(W(i - 15), 18) ^ (W(i - 15) >>> 3);
      const s1 = rotr(W(i - 2), 17) ^ rotr(W(i - 2), 19) ^ (W(i - 2) >>> 10);
      w.setUint32(i * 4, W(i - 16) + s0 + W(i - 7) + s1);
    }
    let [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0, g = 0, hh = 0] = Array.from(
      { length: 8 },
      (_, i) => h.getUint32(i * 4),
    );
    for (let i = 0; i < 64; i++) {
      const t1 =
        hh +
        (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) +
        ((e & f) ^ (~e & g)) +
        K.getUint32(i * 4) +
        W(i);
      const t2 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
      [hh, g, f, e, d, c, b, a] = [g, f, e, (d + t1) | 0, c, b, a, (t1 + t2) | 0];
    }
    [a, b, c, d, e, f, g, hh].forEach((v, i) => {
      h.setUint32(i * 4, h.getUint32(i * 4) + v);
    });
  }
  return Array.from({ length: 8 }, (_, i) =>
    h
      .getUint32(i * 4)
      .toString(16)
      .padStart(8, '0'),
  ).join('');
}
