// Bounds on the payload viewer's formatted output (WP-842, REQ-SEC-004). A partner file can nest
// thousands of levels deep; indentation stops growing at MAX_INDENT_DEPTH, and a formatter gives
// up with TOO_LARGE once its output would pass the budget, so Format can never hang the tab.

/**
 * Test seam: each formatter loop adds one step per iteration, so the tests can prove the work grows
 * linearly with the input by counting, not by timing it on a shared runner. Reset it before a call.
 */
export const work = { steps: 0 };

/** Deeper levels are indented as this one. */
export const MAX_INDENT_DEPTH = 32;

export const TOO_LARGE =
  'Formatting would make this payload too large to show, so it is shown as received';

const INDENTS = Array.from({ length: MAX_INDENT_DEPTH + 1 }, (_, depth) => '  '.repeat(depth));

/** Two spaces per level, up to MAX_INDENT_DEPTH levels. */
export const indent = (depth: number): string =>
  INDENTS[Math.max(0, Math.min(depth, MAX_INDENT_DEPTH))] as string;

/** Formatted output may be at most 4 times its input plus 64 KiB. */
export const outputBudget = (inputLength: number): number => inputLength * 4 + 64 * 1024;

/** Collects formatted text and refuses to grow past the budget for `inputLength`. */
export class Output {
  private readonly parts: string[] = [];
  private size = 0;
  private readonly budget: number;

  constructor(inputLength: number) {
    this.budget = outputBudget(inputLength);
  }

  /** Adds `text`; false once the output would pass the budget, and nothing more is kept. */
  push(text: string): boolean {
    this.size += text.length;
    if (this.size > this.budget) return false;
    this.parts.push(text);
    return true;
  }

  text(): string {
    return this.parts.join('');
  }
}
