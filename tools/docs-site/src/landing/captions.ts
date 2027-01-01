import type { Narration } from './narration.ts';

/**
 * The landing build's caption check (WP-1006 deliverable 7, AC3, WCAG 1.2.2): each clip's WebVTT
 * file parses, its cues follow its narration's lines in order, word for word, and each cue has at
 * most two lines of 42 characters and lasts 1 to 7 seconds (CR-178 section 3). The capture names
 * each cue `<step>.<part>`, so the parts of one line join back into it.
 */

export const CAPTION_LIMITS = { lineChars: 42, lines: 2, minMs: 1_000, maxMs: 7_000 } as const;

export interface VttCue {
  id: string;
  startMs: number;
  endMs: number;
  lines: string[];
}

const TIME = /^(?:(\d{2,}):)?(\d{2}):(\d{2})\.(\d{3})$/;

function ms(stamp: string): number | undefined {
  const m = TIME.exec(stamp.trim());
  if (m === null) return undefined;
  const [, h = '0', min = '0', s = '0', frac = '0'] = m;
  return ((Number(h) * 60 + Number(min)) * 60 + Number(s)) * 1_000 + Number(frac);
}

/** Parses the WebVTT subset the capture writes: a header, then cues with an id, times and text. */
export function parseVtt(text: string): { cues: VttCue[] } | { error: string } {
  const blocks = text
    .replace(/\r\n?/g, '\n')
    .trim()
    .split(/\n{2,}/);
  if (!/^WEBVTT(?:[ \t].*)?$/.test(blocks[0]?.split('\n')[0] ?? '')) {
    return { error: 'does not start with WEBVTT' };
  }
  const cues: VttCue[] = [];
  for (const block of blocks.slice(1)) {
    const [id = '', timing = '', ...lines] = block.split('\n');
    const times = /^(\S+)\s+-->\s+(\S+)/.exec(timing);
    const startMs = times === null ? undefined : ms(times[1] ?? '');
    const endMs = times === null ? undefined : ms(times[2] ?? '');
    if (id.includes('-->') || startMs === undefined || endMs === undefined) {
      return { error: `cue "${id}" has no id line followed by a timing line` };
    }
    cues.push({ id, startMs, endMs, lines });
  }
  return { cues };
}

const normal = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Problems with a clip's captions against its narration; each names the caption file. */
export function captionProblems(file: string, text: string, narration: Narration): string[] {
  const parsed = parseVtt(text);
  if ('error' in parsed) return [`${file}: not a WebVTT file: ${parsed.error}`];
  const problems: string[] = [];
  let previousEnd = 0;
  const lines: { step: string; text: string[] }[] = [];
  for (const cue of parsed.cues) {
    const where = `${file}: cue ${cue.id}`;
    const length = cue.endMs - cue.startMs;
    if (length < CAPTION_LIMITS.minMs || length > CAPTION_LIMITS.maxMs) {
      problems.push(`${where}: lasts ${length} ms; a cue lasts 1 to 7 s`);
    }
    if (cue.startMs < previousEnd) problems.push(`${where}: starts before the cue before it ends`);
    previousEnd = cue.endMs;
    if (cue.lines.length === 0 || cue.lines.length > CAPTION_LIMITS.lines) {
      problems.push(`${where}: has ${cue.lines.length} lines; 1 or 2`);
    }
    for (const line of cue.lines) {
      if (line.length > CAPTION_LIMITS.lineChars) {
        problems.push(`${where}: the line "${line}" is over 42 characters`);
      }
    }
    const step = /^(.+)\.\d+$/.exec(cue.id)?.[1];
    if (step === undefined) {
      problems.push(`${where}: the id is not <step>.<part>`);
      continue;
    }
    const last = lines[lines.length - 1];
    if (last?.step === step) last.text.push(...cue.lines);
    else lines.push({ step, text: [...cue.lines] });
  }
  const wanted = narration.lines.map((line) => ({ step: line.step, text: normal(line.say) }));
  const found = lines.map((line) => ({ step: line.step, text: normal(line.text.join(' ')) }));
  for (let i = 0; i < Math.max(wanted.length, found.length); i += 1) {
    const want = wanted[i];
    const got = found[i];
    if (want === undefined)
      problems.push(`${file}: cues for ${got?.step} follow the last narration line`);
    else if (got === undefined)
      problems.push(`${file}: no cue for the narration line ${want.step}`);
    else if (got.step !== want.step || got.text !== want.text) {
      problems.push(
        `${file}: cues for ${got.step} say "${got.text}", but narration line ${i + 1} (${want.step}) says "${want.text}"`,
      );
    }
  }
  return problems;
}
