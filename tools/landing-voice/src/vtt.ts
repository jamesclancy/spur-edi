// WP-1006 deliverable 2, AC3: the clips' WebVTT captions. Cue text is each narration line word for
// word, split at a sentence or clause boundary into cues of at most two lines of 42 characters
// lasting 1 to 7 seconds (CR-178 section 3), timed from the measured audio. Each cue's id is its
// step and a part number, so the landing build can join the parts back into the line.

export const CUE_LIMITS = { lineChars: 42, lines: 2, minMs: 1_000, maxMs: 7_000 } as const;

export interface TimedLine {
  /** The narration step the line belongs to. */
  step: string;
  text: string;
  /** When the line's audio starts in the clip, and how long it lasts. */
  startMs: number;
  durationMs: number;
}

export interface Cue {
  id: string;
  startMs: number;
  endMs: number;
  lines: string[];
}

const words = (text: string) =>
  text
    .trim()
    .split(/\s+/)
    .filter((w) => w !== '');

/** The text on at most two lines of 42 characters, balanced; undefined when it cannot fit. */
export function wrap(text: string): string[] | undefined {
  const all = words(text);
  const joined = all.join(' ');
  if (joined.length <= CUE_LIMITS.lineChars) return [joined];
  let best: string[] | undefined;
  for (let i = 1; i < all.length; i += 1) {
    const first = all.slice(0, i).join(' ');
    const second = all.slice(i).join(' ');
    if (first.length > CUE_LIMITS.lineChars || second.length > CUE_LIMITS.lineChars) continue;
    const spread = Math.abs(first.length - second.length);
    if (best === undefined || spread < Math.abs((best[0]?.length ?? 0) - (best[1]?.length ?? 0))) {
      best = [first, second];
    }
  }
  return best;
}

/** Splits a text into chunks that each wrap, at clause boundaries first and then between words. */
export function chunks(text: string): string[] {
  const pieces = text
    .trim()
    .split(/(?<=[.!?;:,])\s+/)
    .flatMap((piece) => {
      if (wrap(piece) !== undefined) return [piece];
      const out: string[] = [];
      let current = '';
      for (const word of words(piece)) {
        const next = current === '' ? word : `${current} ${word}`;
        if (wrap(next) === undefined && current !== '') {
          out.push(current);
          current = word;
        } else current = next;
      }
      if (current !== '') out.push(current);
      return out;
    });
  const merged: string[] = [];
  for (const piece of pieces) {
    const last = merged[merged.length - 1];
    if (last !== undefined && wrap(`${last} ${piece}`) !== undefined) {
      merged[merged.length - 1] = `${last} ${piece}`;
    } else merged.push(piece);
  }
  return merged;
}

/** Splits a chunk in two at the word nearest its middle. */
function halve(text: string): [string, string] | undefined {
  const all = words(text);
  if (all.length < 2) return undefined;
  const mid = Math.max(1, Math.round(all.length / 2));
  return [all.slice(0, mid).join(' '), all.slice(mid).join(' ')];
}

/** Times chunks over a span in proportion to their length. */
function timed(parts: readonly string[], startMs: number, spanMs: number) {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  let at = startMs;
  return parts.map((text, i) => {
    const end =
      i === parts.length - 1 ? startMs + spanMs : at + Math.round((spanMs * text.length) / total);
    const cue = { text, startMs: at, endMs: end };
    at = end;
    return cue;
  });
}

export class CueError extends Error {
  override name = 'CueError';
}

/**
 * A line's cues. The span is the line's audio, at least a second long. A cue over 7 seconds is
 * split between words; one under a second is joined to a neighbour when the two still wrap.
 */
export function cuesFor(line: TimedLine): Cue[] {
  const span = Math.max(line.durationMs, CUE_LIMITS.minMs);
  let parts = chunks(line.text);
  for (let guard = 0; guard < 100; guard += 1) {
    const cues = timed(parts, line.startMs, span);
    const long = cues.findIndex((c) => c.endMs - c.startMs > CUE_LIMITS.maxMs);
    if (long >= 0) {
      const split = halve(parts[long] ?? '');
      if (split === undefined) break;
      parts = [...parts.slice(0, long), ...split, ...parts.slice(long + 1)];
      continue;
    }
    const short = cues.findIndex((c) => c.endMs - c.startMs < CUE_LIMITS.minMs);
    if (short >= 0 && parts.length > 1) {
      const at = short === 0 ? 0 : short - 1;
      const joined = `${parts[at]} ${parts[at + 1]}`;
      if (wrap(joined) !== undefined) {
        parts = [...parts.slice(0, at), joined, ...parts.slice(at + 2)];
        continue;
      }
    }
    const bad = cues.find(
      (c) => c.endMs - c.startMs < CUE_LIMITS.minMs || c.endMs - c.startMs > CUE_LIMITS.maxMs,
    );
    if (bad !== undefined) {
      throw new CueError(
        `step ${line.step}: the cue "${bad.text}" lasts ${bad.endMs - bad.startMs} ms, outside 1 to 7 s; reword the line`,
      );
    }
    return cues.map((c, i) => ({
      id: `${line.step}.${i + 1}`,
      startMs: c.startMs,
      endMs: c.endMs,
      lines: wrap(c.text) ?? [c.text],
    }));
  }
  throw new CueError(`step ${line.step}: the line cannot be split into cues of 1 to 7 s`);
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

/** A WebVTT timestamp, hh:mm:ss.ttt. */
export function timestamp(ms: number): string {
  const whole = Math.max(0, Math.round(ms));
  const h = Math.floor(whole / 3_600_000);
  const m = Math.floor(whole / 60_000) % 60;
  const s = Math.floor(whole / 1_000) % 60;
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(whole % 1_000, 3)}`;
}

/** The caption file for a clip's timed lines, in order. */
export function writeVtt(lines: readonly TimedLine[]): string {
  const cues = lines.flatMap(cuesFor);
  const body = cues
    .map((c) => `${c.id}\n${timestamp(c.startMs)} --> ${timestamp(c.endMs)}\n${c.lines.join('\n')}`)
    .join('\n\n');
  return `WEBVTT\n\n${body}\n`;
}
