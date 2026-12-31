/** Still image checks for the landing page (WP-1001 deliverable 3): PNG headers and safe SVGs. */

export interface Size {
  width: number;
  height: number;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The width and height from a PNG's IHDR chunk, or undefined when the file is not a PNG. */
export function pngSize(buf: Buffer): Size | undefined {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_MAGIC)) return undefined;
  if (buf.toString('latin1', 12, 16) !== 'IHDR') return undefined;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : undefined;
}

/** A URL that stays inside the SVG: empty or a fragment. */
const isLocalRef = (value: string) => value.trim() === '' || value.trim().startsWith('#');

/** An optional namespace prefix, such as `s:` or `xlink:`. */
const PREFIX = '(?:[A-Za-z_][\\w.-]*:)?';

/**
 * Problems that make an SVG unsafe to ship: script, foreignObject, any namespace-prefixed element
 * (a prefix can bind the SVG or XHTML namespace and so smuggle a script in), event attributes with
 * or without a prefix, an animation that rewrites a link, a DOCTYPE or entity, a reference outside
 * the file, or a style that imports or loads anything.
 */
export function svgProblems(file: string, svg: string): string[] {
  const problems: string[] = [];
  const add = (what: string) => problems.push(`${file}: SVG holds ${what}`);
  if (/<script[\s>/]/i.test(svg)) add('a script element');
  if (/<foreignObject[\s>/]/i.test(svg)) add('a foreignObject element');
  for (const match of svg.matchAll(/<([A-Za-z_][\w.-]*:[A-Za-z_][\w.-]*)/g)) {
    add(`a prefixed element (${match[1]}); write SVG elements without a namespace prefix`);
  }
  if (/<!DOCTYPE|<!ENTITY/i.test(svg)) add('a DOCTYPE or entity declaration');
  for (const match of svg.matchAll(new RegExp(`\\s(${PREFIX}on[a-z]+)\\s*=`, 'gi'))) {
    add(`an event attribute (${match[1]})`);
  }
  for (const match of svg.matchAll(
    new RegExp(`\\sattributeName\\s*=\\s*["'](${PREFIX}href)["']`, 'gi'),
  )) {
    add(`an animation of ${match[1]}`);
  }
  for (const match of svg.matchAll(
    new RegExp(`\\s(${PREFIX}href)\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'gi'),
  )) {
    const value = match[2] ?? match[3] ?? '';
    if (!isLocalRef(value)) add(`an external reference (${match[1]}="${value}")`);
  }
  for (const match of svg.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\)/gi)) {
    const value = match[1] ?? match[2] ?? match[3] ?? '';
    if (!isLocalRef(value)) add(`an external url(${value})`);
  }
  if (/@import/i.test(svg)) add('a style @import');
  return problems;
}

function attr(tag: string, name: string): string | undefined {
  return new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`)
    .exec(tag)
    ?.slice(1)
    .find((v) => v !== undefined);
}

/** The SVG's size from its root `width` and `height`, or from its `viewBox`. */
export function svgSize(svg: string): Size | undefined {
  const root = /<svg\b[^>]*>/i.exec(svg)?.[0];
  if (root === undefined) return undefined;
  const width = Number.parseFloat(attr(root, 'width') ?? '');
  const height = Number.parseFloat(attr(root, 'height') ?? '');
  if (width > 0 && height > 0) return { width: Math.round(width), height: Math.round(height) };
  const box = (attr(root, 'viewBox') ?? '')
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  const [, , w, h] = box;
  if (box.length === 4 && w !== undefined && h !== undefined && w > 0 && h > 0) {
    return { width: Math.round(w), height: Math.round(h) };
  }
  return undefined;
}

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };

/** The diagram's accessible name and description: its first `title` and `desc` elements. */
export function svgTitleDesc(svg: string): { title?: string; desc?: string } {
  const text = (name: string) =>
    new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, 'i')
      .exec(svg)?.[1]
      ?.replace(/\s+/g, ' ')
      .replace(/&(lt|gt|quot|apos|amp);/g, (_, e: string) => ENTITIES[e] ?? '')
      .trim();
  const result: { title?: string; desc?: string } = {};
  const title = text('title');
  const desc = text('desc');
  if (title) result.title = title;
  if (desc) result.desc = desc;
  return result;
}
