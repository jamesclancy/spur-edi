// Usage: pnpm --filter @spur/landing-voice lexicon [--narration docs/landing/narration] [--cmudict <file>]
// WP-1006 deliverable 3 (Q-1258): rewrites docs/landing/narration/lexicon.yaml with an entry for
// every word the narration files use. Hand-written entries (`hand: true`) are kept and win; the
// rest come from the CMU Pronouncing Dictionary, downloaded once into the voice cache by its pinned
// SHA-256 unless --cmudict names a local copy. A word in neither is listed and the command fails:
// write it by hand with `hand: true` and rerun.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parse } from 'yaml';
import { cacheDir, httpFetch, pinnedFile } from '../cache.ts';
import { buildLexicon, CMUDICT_FILE, lexiconYaml, parseCmudict } from '../cmudict.ts';
import { parseLexicon, tokenize } from '../lexicon.ts';

const { values } = parseArgs({
  options: {
    narration: {
      type: 'string',
      default: fileURLToPath(new URL('../../../../docs/landing/narration', import.meta.url)),
    },
    cmudict: { type: 'string' },
  },
});
const dir = String(values.narration);
const lexiconPath = join(dir, 'lexicon.yaml');
const words = readdirSync(dir)
  .filter((name) => name.endsWith('.yaml') && name !== 'lexicon.yaml')
  .sort()
  .flatMap((name) => {
    const narration = parse(readFileSync(join(dir, name), 'utf8')) as { lines: { say: string }[] };
    return narration.lines.flatMap((line) =>
      tokenize(line.say).flatMap((t) => ('word' in t ? [t.word] : [])),
    );
  });
const hand = existsSync(lexiconPath)
  ? parseLexicon(readFileSync(lexiconPath, 'utf8'), lexiconPath).words
  : {};
const dict =
  values.cmudict === undefined
    ? Buffer.from(await pinnedFile(CMUDICT_FILE, { dir: cacheDir(), fetch: httpFetch }))
    : readFileSync(values.cmudict);
const { lexicon, missing } = buildLexicon(words, parseCmudict(dict.toString('utf8')), hand);
writeFileSync(lexiconPath, lexiconYaml(lexicon));
process.stdout.write(
  `lexicon: ${Object.keys(lexicon.words).length} words written to ${lexiconPath}\n`,
);
if (missing.length > 0) {
  process.stderr.write(
    `lexicon: no pronunciation for ${missing.join(', ')}; add each by hand with "hand: true"\n`,
  );
  process.exitCode = 1;
}
