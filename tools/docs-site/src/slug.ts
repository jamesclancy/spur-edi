/**
 * Heading anchors (WP-901 deliverable 4): lower case, letters and digits kept, spaces and hyphens
 * folded into single hyphens, everything else dropped. A repeated slug on one page gets `-1`, `-2`
 * and so on, in document order, so anchors are stable for a given page text.
 */
export function slugify(text: string): string {
  const slug = text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/[\s-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug === '' ? 'section' : slug;
}

/** Hands out unique slugs for the headings of one page. */
export class Slugger {
  readonly #seen = new Map<string, number>();

  /**
   * Takes an explicit anchor (`{#id}`, WP-903) as is; false when the page already has it. A later
   * heading whose slug would collide gets a numbered one instead.
   */
  claim(id: string): boolean {
    if (this.#seen.has(id)) return false;
    this.#seen.set(id, 0);
    return true;
  }

  slug(text: string): string {
    const base = slugify(text);
    let count = this.#seen.get(base);
    if (count === undefined) {
      this.#seen.set(base, 0);
      return base;
    }
    let candidate: string;
    do {
      count += 1;
      candidate = `${base}-${count}`;
    } while (this.#seen.has(candidate));
    this.#seen.set(base, count);
    this.#seen.set(candidate, 0);
    return candidate;
  }
}
