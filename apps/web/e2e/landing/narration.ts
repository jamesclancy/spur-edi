// WP-1006 deliverable 4: the clips' narration (docs/landing/narration), the one source of each
// clip's steps, captions, transcript and voice-over. The clip list takes its steps from here, and
// shots.ts voices the lines before any capture starts.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type Narration,
  narrationFile,
  narrationSha256,
  parseNarration,
  stepText,
} from '../../../../tools/docs-site/src/landing/narration.ts';

export const LANDING_DIR = fileURLToPath(new URL('../../../../docs/landing/', import.meta.url));

export interface LoadedNarration {
  narration: Narration;
  /** The file relative to docs/landing, and its SHA-256 for the manifest. */
  file: string;
  sha256: string;
}

/** A clip's narration; a file that does not parse fails with every problem. */
export function loadNarration(clip: string, dir = LANDING_DIR): LoadedNarration {
  const file = narrationFile(clip);
  const text = readFileSync(join(dir, file), 'utf8');
  const { narration, problems } = parseNarration(text, file);
  if (narration === undefined) throw new Error(problems.join('\n'));
  if (narration.clip !== clip) throw new Error(`${file}: names the clip ${narration.clip}`);
  return { narration, file, sha256: narrationSha256(text) };
}

/** The steps the clip list shows: each line's first sentence, in order. */
export const narrationSteps = (clip: string, dir = LANDING_DIR): string[] =>
  loadNarration(clip, dir).narration.lines.map(stepText);
