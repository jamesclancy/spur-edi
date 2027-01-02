/**
 * The landing page's size budget (WP-1001 deliverable 6). One constant, from the spec owner's
 * decision on Q-1162; the clip limits are CR-178 section 1's for captioned walkthroughs (at most 4, each
 * under 90 s and 6 MB, under 18 MB together). Every limit is "under": a file exactly at a limit is
 * over it. Sizes are in bytes, with 1 KB = 1,000 bytes.
 */
// SPEC-Q-1162 (clip limits changed by CR-178)
export const LANDING_BUDGET = {
  htmlBytes: 60_000,
  cssBytes: 20_000,
  stillBytes: 300_000,
  stillsPerThemeBytes: 2_000_000,
  stillsPerTheme: 12,
  clips: 4,
  clipBytes: 6_000_000,
  clipMs: 90_000,
  clipsTotalBytes: 18_000_000,
} as const;

export type Theme = 'light' | 'dark';

export interface StillUse {
  file: string;
  bytes: number;
  /** The themes that load it: both for a clip poster or the diagram, one side of a theme pair. */
  themes: readonly Theme[];
}

export interface ClipUse {
  file: string;
  bytes: number;
  durationMs: number;
}

export interface BudgetInput {
  html: { file: string; bytes: number };
  css: { file: string; bytes: number };
  stills: StillUse[];
  clips: ClipUse[];
}

export interface BudgetReport {
  lines: string[];
  problems: string[];
}

const kb = (bytes: number) => `${(bytes / 1000).toFixed(1)} KB`;
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** Checks every limit and reports each file's size, each clip's duration and the totals. */
export function checkBudget(input: BudgetInput, budget = LANDING_BUDGET): BudgetReport {
  const lines: string[] = [];
  const problems: string[] = [];
  const over = (file: string, what: string, value: string, limit: string) =>
    problems.push(`${file}: ${what} ${value} is over the budget (under ${limit})`);

  lines.push(
    `${input.html.file} ${kb(input.html.bytes)}`,
    `${input.css.file} ${kb(input.css.bytes)}`,
  );
  if (input.html.bytes >= budget.htmlBytes) {
    over(input.html.file, 'HTML size', kb(input.html.bytes), kb(budget.htmlBytes));
  }
  if (input.css.bytes >= budget.cssBytes) {
    over(input.css.file, 'CSS size', kb(input.css.bytes), kb(budget.cssBytes));
  }

  const unique = new Map(input.stills.map((still) => [still.file, still]));
  for (const still of unique.values()) {
    lines.push(`${still.file} ${kb(still.bytes)} (${still.themes.join(', ')})`);
    if (still.bytes >= budget.stillBytes) {
      over(still.file, 'still size', kb(still.bytes), kb(budget.stillBytes));
    }
  }
  for (const theme of ['light', 'dark'] as const) {
    const loaded = [...unique.values()].filter((still) => still.themes.includes(theme));
    const total = loaded.reduce((sum, still) => sum + still.bytes, 0);
    lines.push(`${theme} theme: ${loaded.length} stills, ${kb(total)}`);
    if (loaded.length > budget.stillsPerTheme) {
      over(`${theme} theme`, 'still count', String(loaded.length), `${budget.stillsPerTheme + 1}`);
    }
    if (total >= budget.stillsPerThemeBytes) {
      over(`${theme} theme`, 'stills total', kb(total), kb(budget.stillsPerThemeBytes));
    }
  }

  const clipTotal = input.clips.reduce((sum, clip) => sum + clip.bytes, 0);
  for (const clip of input.clips) {
    lines.push(`${clip.file} ${kb(clip.bytes)}, ${seconds(clip.durationMs)}`);
    if (clip.bytes >= budget.clipBytes) {
      over(clip.file, 'clip size', kb(clip.bytes), kb(budget.clipBytes));
    }
    // A duration that is not a finite, non-negative number cannot prove the clip is short enough.
    if (
      !(Number.isFinite(clip.durationMs) && clip.durationMs >= 0) ||
      clip.durationMs >= budget.clipMs
    ) {
      over(clip.file, 'clip duration', seconds(clip.durationMs), seconds(budget.clipMs));
    }
  }
  lines.push(`clips (both themes): ${input.clips.length}, ${kb(clipTotal)}`);
  if (input.clips.length > budget.clips) {
    const fifth = input.clips[budget.clips]?.file ?? 'clips';
    over(fifth, 'clip count', String(input.clips.length), `${budget.clips + 1}`);
  }
  if (clipTotal >= budget.clipsTotalBytes) {
    over('clips', 'clips total', kb(clipTotal), kb(budget.clipsTotalBytes));
  }
  return { lines, problems };
}
