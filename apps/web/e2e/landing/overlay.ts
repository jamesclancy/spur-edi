// WP-1006 deliverable 5 (SPEC-Q-1273): the captions burned into each silent clip. A line's caption
// is on screen from the moment its step starts until the next line starts (the last one until the
// clip ends), so every frame of a step carries its text. Each sentence of a line shows on its own,
// on at most two balanced rows of 50 characters, for a share of the line's time weighted by its
// length plus a second of reading. The cues become an ASS subtitle file that FFmpeg's libass draws
// onto the frames before the VP9 encode: a lower-third box of near-black (#141414) behind white
// DejaVu Sans, a contrast of about 18:1 over either console theme. Pure, and unit tested
// (test/landing-clips.test.ts); shots.ts writes the file and burns it in.
import {
  CAPTION_BOX,
  READING,
  sentences,
  wrapCaption,
} from '../../../../tools/docs-site/src/landing/captions.ts';
import type { Viewport } from './shot-list.ts';

/** One caption line as the capture timed it. */
export interface TimedCaption {
  step: string;
  text: string;
  startMs: number;
}

export interface Cue {
  step: string;
  startMs: number;
  endMs: number;
  rows: string[];
}

/** The box: 38 px text on an 800 px frame, about 11 px when a phone shows the clip 390 px wide. */
export const OVERLAY = {
  font: 'DejaVu Sans',
  fontPx: 38,
  /** Padding around the text inside the box, and the box's distance from the frame's bottom. */
  paddingPx: 12,
  marginBottomPx: 44,
  marginSidePx: 80,
  /** ASS colours are &HAABBGGRR, alpha 00 opaque. */
  text: '&H00FFFFFF',
  box: '&H00141414',
} as const;

/** The cues for a clip's lines, each line shown until the next starts and the last until `endMs`. */
export function captionCues(lines: readonly TimedCaption[], endMs: number): Cue[] {
  return lines.flatMap((line, index) => {
    const lineEnd = lines[index + 1]?.startMs ?? endMs;
    const parts = sentences(line.text);
    const weights = parts.map((part) => part.length + READING.charsPerSecond);
    const total = weights.reduce((sum, w) => sum + w, 0);
    let at = line.startMs;
    return parts.map((part, i) => {
      const end =
        i === parts.length - 1
          ? lineEnd
          : at + Math.round(((lineEnd - line.startMs) * (weights[i] ?? 0)) / total);
      const cue = { step: line.step, startMs: at, endMs: end, rows: wrapCaption(part) ?? [part] };
      at = end;
      return cue;
    });
  });
}

/**
 * Problems with a clip's cues: a line whose caption is not shown from its start to the next line's
 * start, a cue over two rows of 50 characters, text that is not the line's word for word, or a
 * character the subtitle format would read as markup.
 */
export function overlayProblems(
  clip: string,
  lines: readonly TimedCaption[],
  cues: readonly Cue[],
  endMs: number,
): string[] {
  const problems: string[] = [];
  lines.forEach((line, index) => {
    const where = `clip ${clip} step ${line.step}`;
    const own = cues.filter((cue) => cue.step === line.step);
    const lineEnd = lines[index + 1]?.startMs ?? endMs;
    if (own[0]?.startMs !== line.startMs || own.at(-1)?.endMs !== lineEnd) {
      problems.push(`${where}: the caption does not cover the step from its start to the next`);
    }
    for (const [i, cue] of own.entries()) {
      if (i > 0 && cue.startMs !== own[i - 1]?.endMs) {
        problems.push(`${where}: a gap between the sentences of its caption`);
      }
      if (cue.endMs <= cue.startMs) problems.push(`${where}: a caption with no time on screen`);
      if (
        cue.rows.length > CAPTION_BOX.rows ||
        cue.rows.some((r) => r.length > CAPTION_BOX.rowChars)
      ) {
        problems.push(`${where}: "${cue.rows.join(' ')}" is over two rows of 50 characters`);
      }
    }
    const shown = own.map((cue) => cue.rows.join(' ')).join(' ');
    if (shown !== line.text.replace(/\s+/g, ' ').trim()) {
      problems.push(`${where}: the caption is not the line's text word for word`);
    }
    if (/[{}\\]/.test(line.text)) problems.push(`${where}: braces and backslashes are not allowed`);
  });
  return problems;
}

/** A time as ASS writes it: H:MM:SS.cc. */
export function assTime(ms: number): string {
  const cs = Math.round(ms / 10);
  const h = Math.floor(cs / 360_000);
  const m = Math.floor((cs % 360_000) / 6_000);
  const s = Math.floor((cs % 6_000) / 100);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${h}:${pad(m)}:${pad(s)}.${pad(cs % 100)}`;
}

/** The ASS subtitle file for the cues, at the clip's frame size, with no automatic wrapping. */
export function assDocument(cues: readonly Cue[], viewport: Viewport): string {
  const o = OVERLAY;
  return [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${viewport.width}`,
    `PlayResY: ${viewport.height}`,
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    // BorderStyle 3 draws an opaque box, in the outline colour, padded by the outline width.
    `Style: Caption,${o.font},${o.fontPx},${o.text},${o.text},${o.box},${o.box},0,0,0,0,100,100,0,0,3,${o.paddingPx},0,2,${o.marginSidePx},${o.marginSidePx},${o.marginBottomPx},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...cues.map(
      (cue) =>
        `Dialogue: 0,${assTime(cue.startMs)},${assTime(cue.endMs)},Caption,,0,0,0,,${cue.rows.join('\\N')}`,
    ),
    '',
  ].join('\n');
}
