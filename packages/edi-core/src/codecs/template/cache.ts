// The parsed-template cache (REQ-GRM-003): one entry per grammar checksum, bounded by count and by
// an estimate of the memory the parsed templates hold, so hostile grammars from many tenants
// cannot fill a warm worker. The least recently used entry is evicted first.
import type { ParsedTemplate, TemplatePart, TemplatePathStep } from '@spur/grammar';

/** Most parsed templates kept. */
export const TEMPLATE_CACHE_LIMIT = 256;
/** Most estimated bytes the parsed templates may hold together: 32 MiB. */
export const TEMPLATE_CACHE_MAX_BYTES = 32 * 1024 * 1024;

// Conservative V8 costs: an object or array with its header and a few slots, and a string with
// its header and two bytes per code unit. Measured parsed templates stay below the estimate.
const OBJECT = 96;
const string = (s: string): number => 32 + 2 * s.length;

function steps(list: readonly TemplatePathStep[]): number {
  let bytes = OBJECT * 2; // the path and its steps array
  for (const step of list) {
    bytes += OBJECT * 2 + string(step.name);
    for (const f of step.filters) {
      bytes += OBJECT * 2 + string(f.address.field) + string(f.value);
      if (f.address.sub !== undefined) bytes += string(f.address.sub);
    }
  }
  return bytes;
}

/** Estimated bytes a parsed template holds; iterative, so deep nesting costs no stack. */
export function estimateTemplateBytes(template: ParsedTemplate): number {
  let bytes = OBJECT * 2;
  const pending: (readonly TemplatePart[])[] = [template.parts];
  for (let parts = pending.pop(); parts !== undefined; parts = pending.pop()) {
    bytes += OBJECT;
    for (const part of parts) {
      bytes += OBJECT;
      if (part.kind === 'text') {
        bytes += string(part.text);
        continue;
      }
      bytes += steps(part.path.steps);
      if (part.kind !== 'each') {
        bytes += OBJECT + string(part.field.field);
        if (part.field.sub !== undefined) bytes += string(part.field.sub);
      }
      if (part.kind !== 'value') pending.push(part.body);
    }
  }
  return bytes;
}

/** A least-recently-used cache bounded by entry count and by estimated bytes. */
export class TemplateCache {
  readonly #entries = new Map<string, { template: ParsedTemplate; bytes: number }>();
  readonly #limit: number;
  readonly #maxBytes: number;
  #bytes = 0;

  constructor(limit = TEMPLATE_CACHE_LIMIT, maxBytes = TEMPLATE_CACHE_MAX_BYTES) {
    this.#limit = limit;
    this.#maxBytes = maxBytes;
  }

  get size(): number {
    return this.#entries.size;
  }

  /** Estimated bytes held by the cached templates. */
  get bytes(): number {
    return this.#bytes;
  }

  getOrCreate(key: string, create: () => ParsedTemplate): ParsedTemplate {
    const hit = this.#entries.get(key);
    if (hit !== undefined) {
      this.#entries.delete(key);
      this.#entries.set(key, hit);
      return hit.template;
    }
    const template = create();
    const bytes = estimateTemplateBytes(template);
    // A template larger than the whole budget is used once and not kept.
    if (bytes > this.#maxBytes) return template;
    this.#entries.set(key, { template, bytes });
    this.#bytes += bytes;
    while (this.#entries.size > this.#limit || this.#bytes > this.#maxBytes) {
      const [oldest, entry] = this.#entries.entries().next().value as [string, { bytes: number }];
      this.#entries.delete(oldest);
      this.#bytes -= entry.bytes;
    }
    return template;
  }

  clear(): void {
    this.#entries.clear();
    this.#bytes = 0;
  }
}
