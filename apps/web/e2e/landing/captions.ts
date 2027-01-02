// WP-1006 deliverable 4: the clips' captions (docs/landing/captions), the one source of each clip's
// steps, burned-in captions and transcript. The clip list takes its steps from here, the capture
// paces each line to its reading time, and shots.ts burns the lines into the picture.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type ClipCaptions,
  captionsFile,
  captionsSha256,
  parseCaptions,
  stepText,
} from '../../../../tools/docs-site/src/landing/captions.ts';

export const LANDING_DIR = fileURLToPath(new URL('../../../../docs/landing/', import.meta.url));

export interface LoadedCaptions {
  captions: ClipCaptions;
  /** The file relative to docs/landing, and its SHA-256 for the manifest. */
  file: string;
  sha256: string;
}

/** A clip's captions; a file that does not parse fails with every problem. */
export function loadCaptions(clip: string, dir = LANDING_DIR): LoadedCaptions {
  const file = captionsFile(clip);
  const text = readFileSync(join(dir, file), 'utf8');
  const { captions, problems } = parseCaptions(text, file);
  if (captions === undefined) throw new Error(problems.join('\n'));
  if (captions.clip !== clip) throw new Error(`${file}: names the clip ${captions.clip}`);
  return { captions, file, sha256: captionsSha256(text) };
}

/** The steps the clip list shows: each line's first sentence, in order. */
export const captionSteps = (clip: string, dir = LANDING_DIR): string[] =>
  loadCaptions(clip, dir).captions.lines.map(stepText);
