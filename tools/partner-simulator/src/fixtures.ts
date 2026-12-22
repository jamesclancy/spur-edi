import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  BigboxConfig,
  ChaosConfig,
  FlatfileConfig,
  PersonaConfig,
  RetailcoConfig,
} from './config.ts';
import { bigboxDocument } from './personas/bigbox.ts';
import { chaosDocuments } from './personas/chaos.ts';
import { flatfileDocument } from './personas/flatfile.ts';
import { retailcoDocument } from './personas/retailco.ts';

export interface SampleFile {
  persona: PersonaConfig['persona'];
  /** The shape the persona declares for it (AC6). */
  shape: 'edifact' | 'x12' | 'csv';
  name: string;
  text: string;
}

export interface FixturePersonas {
  retailco: RetailcoConfig;
  bigbox: BigboxConfig;
  flatfile: FlatfileConfig;
  chaos: ChaosConfig;
}

/**
 * The sample documents the personas send in a run with `seed`, through the same generators the
 * runs use. The flaky-session file is left out: it is large and only its size matters.
 */
export function sampleFiles(personas: FixturePersonas, seed: string): SampleFile[] {
  const chaos = chaosDocuments(personas.chaos, seed);
  const sample =
    (persona: SampleFile['persona'], shape: SampleFile['shape']) =>
    (doc: { name: string; text: string }): SampleFile => ({
      persona,
      shape,
      name: doc.name,
      text: doc.text,
    });
  return [
    sample('retailco', 'edifact')(retailcoDocument(personas.retailco, seed, 0)),
    sample('bigbox', 'x12')(bigboxDocument(personas.bigbox, seed, 0)),
    sample('flatfile', 'csv')(flatfileDocument(personas.flatfile, seed, 0)),
    ...[chaos.separators, chaos.duplicate, ...chaos.reused, chaos.slow].map(
      sample('chaos', 'edifact'),
    ),
  ];
}

/** Writes the samples to `<out>/<persona>/<name>`; returns the paths written. */
export async function writeSampleFiles(
  files: readonly SampleFile[],
  out: string,
): Promise<string[]> {
  const written: string[] = [];
  for (const f of files) {
    await mkdir(join(out, f.persona), { recursive: true });
    const path = join(out, f.persona, f.name);
    await writeFile(path, f.text, 'latin1');
    written.push(path);
  }
  return written;
}
