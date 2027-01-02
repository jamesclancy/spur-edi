import { createHash } from 'node:crypto';
import { parse } from 'yaml';
import { z } from 'zod';

/**
 * The landing clips' caption sources, `docs/landing/captions/<clip-id>.yaml` (WP-1006 deliverable
 * 3, CR-178 section 6, Q-1273). One file per clip: its lines, each with the scripted step it goes
 * with, the caption text and the focus region the camera moves to. The clips are silent: the
 * capture script (apps/web/e2e/landing) takes the clip's steps from these files, paces each line
 * to its reading time and burns the captions into the picture; the landing build checks the
 * manifest against them and renders the transcript.
 */

export const CAPTIONS_DIR = 'captions';

/**
 * Reading pace (SPEC-Q-1273): a line stays on screen for its length at 15 characters a second, at
 * least 2 and at most 8 seconds, plus its pause.
 */
export const READING = { charsPerSecond: 15, minMs: 2_000, maxMs: 8_000 } as const;

/** The burned-in caption box: at most two rows of 50 characters (CR-178 section 3, Q-1273). */
export const CAPTION_BOX = { rowChars: 50, rows: 2 } as const;

const id = z.string().regex(/^[a-z0-9][a-z0-9-]*$/, {
  message: 'lower case letters, digits and hyphens',
});

const lineSchema = z.strictObject({
  /** The scripted step of the clip list the line goes with. */
  step: id,
  /** The caption, one or more sentences; its first sentence is the step's text. */
  text: z.string().trim().min(1),
  /** The clip's focus region the camera shows during the line. */
  focus: id,
  /** Extra time the line stays on screen after its reading time. */
  pauseAfterMs: z.int().min(0).max(5_000).optional(),
});

export const clipCaptionsSchema = z.strictObject({
  clip: id,
  /** CR-178 section 1: 4 to 8 captioned steps. */
  lines: z.array(lineSchema).min(4).max(8),
});

export type ClipCaptions = z.infer<typeof clipCaptionsSchema>;
export type CaptionLine = z.infer<typeof lineSchema>;

/** The file of a clip's captions, relative to the landing source folder. */
export const captionsFile = (clip: string) => `${CAPTIONS_DIR}/${clip}.yaml`;

export const captionsSha256 = (text: string | Buffer) =>
  createHash('sha256').update(text).digest('hex');

/** How long a line's caption needs on screen at the reading pace, before its pause. */
export function readingMs(text: string): number {
  const chars = text.replace(/\s+/g, ' ').trim().length;
  const ms = Math.round((chars * 1_000) / READING.charsPerSecond);
  return Math.min(READING.maxMs, Math.max(READING.minMs, ms));
}

/**
 * A caption on at most two balanced rows of 50 characters; undefined when it cannot fit. Each
 * sentence of a line is shown on its own, so each must fit.
 */
export function wrapCaption(text: string): string[] | undefined {
  const words = text
    .trim()
    .split(/\s+/)
    .filter((w) => w !== '');
  const joined = words.join(' ');
  if (joined.length <= CAPTION_BOX.rowChars) return [joined];
  let best: string[] | undefined;
  for (let i = 1; i < words.length; i += 1) {
    const first = words.slice(0, i).join(' ');
    const second = words.slice(i).join(' ');
    if (first.length > CAPTION_BOX.rowChars || second.length > CAPTION_BOX.rowChars) continue;
    const spread = Math.abs(first.length - second.length);
    if (best === undefined || spread < Math.abs((best[0] ?? '').length - (best[1] ?? '').length)) {
      best = [first, second];
    }
  }
  return best;
}

/** Parses a captions file; every problem names the file and the key. */
export function parseCaptions(
  text: string,
  file: string,
): { captions?: ClipCaptions; problems: string[] } {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (error) {
    return { problems: [`${file}: not valid YAML: ${(error as Error).message}`] };
  }
  const parsed = clipCaptionsSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      problems: parsed.error.issues.map(
        (issue) => `${file}: ${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`,
      ),
    };
  }
  const captions = parsed.data;
  const problems: string[] = [];
  const expected = captionsFile(captions.clip);
  if (!file.endsWith(expected))
    problems.push(`${file}: clip ${captions.clip} belongs in ${expected}`);
  const steps = captions.lines.map((line) => line.step);
  for (const step of new Set(steps.filter((s, i) => steps.indexOf(s) !== i))) {
    problems.push(`${file}: step ${step} has more than one line; one line per step`);
  }
  for (const line of captions.lines) {
    for (const sentence of sentences(line.text)) {
      if (wrapCaption(sentence) === undefined) {
        problems.push(
          `${file}: ${line.step}: "${sentence}" does not fit two rows of ${CAPTION_BOX.rowChars} characters`,
        );
      }
    }
  }
  return problems.length > 0 ? { problems } : { captions, problems };
}

/** A line's sentences, as the claims register lists them. */
export const sentences = (text: string): string[] =>
  text
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(?<=[.!?])\s+(?=[A-Z`])/)
    .filter((s) => s !== '');

/** The step text the clip list shows for a line: its first sentence. */
export const stepText = (line: CaptionLine): string => sentences(line.text)[0] ?? line.text;

const PLANNING_ID = /\b(?:WP-\d{3,4}[a-z]?|Q-\d+|CR-\d+)\b/;
/** A code such as a partner, route or mapping code: capitals and digits joined by hyphens. */
const CODE = /\b[A-Z][A-Z0-9]*(?:[-_][A-Z0-9]+)+\b/g;
/** An ASC X12 transaction set by number: the kit's only X12 set is its invented ZZ1 (ADR-012). */
const X12_SET = /\b(?:X12|transaction set)\s+(\d{3})\b|\b(?:810|850|855|856|997|999)\b/i;

/**
 * The captions are page text (CR-178 section 6): besides the wording check the build runs on every
 * source, a line names no planning id, no code outside the starter kit (kit codes start KIT- or
 * are its invented grammar ZZ_DEMO_ORDER) and no ASC X12 transaction set (ADR-012, Q-1095).
 */
export function captionTextProblems(file: string, captions: ClipCaptions): string[] {
  const problems: string[] = [];
  for (const line of captions.lines) {
    const where = `${file}: ${line.step}`;
    if (PLANNING_ID.test(line.text)) problems.push(`${where}: names a planning id`);
    for (const m of line.text.matchAll(CODE)) {
      if (!m[0].startsWith('KIT-') && !m[0].startsWith('ZZ_')) {
        problems.push(`${where}: ${m[0]} is not a starter kit code; captions use kit data only`);
      }
    }
    const set = X12_SET.exec(line.text);
    if (set !== null) problems.push(`${where}: names the X12 transaction set ${set[1] ?? set[0]}`);
  }
  return problems;
}

/** Caption sentences that have no entry in the claims register (REQ-WEB-021). */
export function unclaimedSentences(
  file: string,
  captions: ClipCaptions,
  claims: ReadonlySet<string>,
): string[] {
  return captions.lines.flatMap((line) =>
    sentences(line.text)
      .filter((s) => !claims.has(s))
      .map((s) => `${file}: ${line.step}: "${s}" has no entry in claims.yaml`),
  );
}
