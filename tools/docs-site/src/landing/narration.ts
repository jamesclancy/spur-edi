import { createHash } from 'node:crypto';
import { parse } from 'yaml';
import { z } from 'zod';

/**
 * The landing clips' narration sources, `docs/landing/narration/<clip-id>.yaml` (WP-1006
 * deliverable 3, CR-178 section 6). One file per clip: the voice and the lines, each with the
 * scripted step it goes with, what is said, and the focus region the camera moves to. The capture
 * script (apps/web/e2e/landing) takes the clip's steps from these files and voices the lines; the
 * landing build checks the captions and the manifest against them and renders the transcript.
 */

export const NARRATION_DIR = 'narration';
export const LEXICON_FILE = `${NARRATION_DIR}/lexicon.yaml`;
/** The voices the capture can use (CR-178 section 9): Kokoro's af_heart, Piper as the fallback. */
export const NARRATION_VOICES = ['kokoro/af_heart', 'piper/en_US-ljspeech'] as const;

const id = z.string().regex(/^[a-z0-9][a-z0-9-]*$/, {
  message: 'lower case letters, digits and hyphens',
});

const lineSchema = z.strictObject({
  /** The scripted step of the clip list the line goes with. */
  step: id,
  /** What the voice says, word for word the caption; its first sentence is the step's text. */
  say: z.string().trim().min(1),
  /** The clip's focus region the camera shows during the line. */
  focus: id,
  /** Silence after the line before the next one starts. */
  pauseAfterMs: z.int().min(0).max(5_000).optional(),
});

export const narrationSchema = z.strictObject({
  clip: id,
  voice: z.enum(NARRATION_VOICES),
  /** CR-178 section 1: 4 to 8 narrated steps. */
  lines: z.array(lineSchema).min(4).max(8),
});

export type Narration = z.infer<typeof narrationSchema>;
export type NarrationLine = z.infer<typeof lineSchema>;

/** The file of a clip's narration, relative to the landing source folder. */
export const narrationFile = (clip: string) => `${NARRATION_DIR}/${clip}.yaml`;

export const narrationSha256 = (text: string | Buffer) =>
  createHash('sha256').update(text).digest('hex');

/** Parses a narration file; every problem names the file and the key. */
export function parseNarration(
  text: string,
  file: string,
): { narration?: Narration; problems: string[] } {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (error) {
    return { problems: [`${file}: not valid YAML: ${(error as Error).message}`] };
  }
  const parsed = narrationSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      problems: parsed.error.issues.map(
        (issue) => `${file}: ${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`,
      ),
    };
  }
  const narration = parsed.data;
  const problems: string[] = [];
  const expected = narrationFile(narration.clip);
  if (!file.endsWith(expected))
    problems.push(`${file}: clip ${narration.clip} belongs in ${expected}`);
  const steps = narration.lines.map((line) => line.step);
  for (const step of new Set(steps.filter((s, i) => steps.indexOf(s) !== i))) {
    problems.push(`${file}: step ${step} has more than one line; one line per step`);
  }
  return problems.length > 0 ? { problems } : { narration, problems };
}

/** A line's sentences, as the claims register lists them. */
export const sentences = (text: string): string[] =>
  text
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(?<=[.!?])\s+(?=[A-Z`])/)
    .filter((s) => s !== '');

/** The step text the clip list shows for a line: its first sentence. */
export const stepText = (line: NarrationLine): string => sentences(line.say)[0] ?? line.say;

const PLANNING_ID = /\b(?:WP-\d{3,4}[a-z]?|Q-\d+|CR-\d+)\b/;
/** A code such as a partner, route or mapping code: capitals and digits joined by hyphens. */
const CODE = /\b[A-Z][A-Z0-9]*(?:[-_][A-Z0-9]+)+\b/g;
/** An ASC X12 transaction set by number: the kit's only X12 set is its invented ZZ1 (ADR-012). */
const X12_SET = /\b(?:X12|transaction set)\s+(\d{3})\b|\b(?:810|850|855|856|997|999)\b/i;

/**
 * The narration is page text (CR-178 section 6): besides the wording check the build runs on every
 * source, a line names no planning id, no code outside the starter kit (kit codes start KIT- or
 * are its invented grammar ZZ_DEMO_ORDER) and no ASC X12 transaction set (ADR-012, Q-1095).
 */
export function narrationTextProblems(file: string, narration: Narration): string[] {
  const problems: string[] = [];
  for (const line of narration.lines) {
    const where = `${file}: ${line.step}`;
    if (PLANNING_ID.test(line.say)) problems.push(`${where}: names a planning id`);
    for (const m of line.say.matchAll(CODE)) {
      if (!m[0].startsWith('KIT-') && !m[0].startsWith('ZZ_')) {
        problems.push(`${where}: ${m[0]} is not a starter kit code; narration uses kit data only`);
      }
    }
    const set = X12_SET.exec(line.say);
    if (set !== null) problems.push(`${where}: names the X12 transaction set ${set[1] ?? set[0]}`);
  }
  return problems;
}

/** Narration sentences that have no entry in the claims register (REQ-WEB-021). */
export function unclaimedSentences(
  file: string,
  narration: Narration,
  claims: ReadonlySet<string>,
): string[] {
  return narration.lines.flatMap((line) =>
    sentences(line.say)
      .filter((s) => !claims.has(s))
      .map((s) => `${file}: ${line.step}: "${s}" has no entry in claims.yaml`),
  );
}
