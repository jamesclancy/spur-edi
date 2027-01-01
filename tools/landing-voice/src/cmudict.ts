// WP-1006 deliverable 3, Q-1258: the lexicon's entries converted from the CMU Pronouncing
// Dictionary (BSD-2-Clause), plus hand-written entries for product words, marked as such. Only the
// words the narration uses are kept, so the committed lexicon stays small. The dictionary's
// licence notice is kept in the lexicon's header.
import { stringify } from 'yaml';
import type { PinnedFile } from './cache.ts';
import type { Lexicon } from './lexicon.ts';

const CMUDICT_REV = '74790861f652b15e4ac49015a90074ad62a27690';

/** The dictionary at a fixed commit, downloaded into the voice cache like the model files. */
export const CMUDICT_FILE: PinnedFile = {
  name: 'cmudict.dict',
  url: `https://raw.githubusercontent.com/cmusphinx/cmudict/${CMUDICT_REV}/cmudict.dict`,
  sha256: '81917843c7f44ce2b094ac63873c2c7a4cf802040792c455ba3ca406891c3d22',
  bytes: 3_618_488,
};

/**
 * The dictionary's words and their first pronunciation. A line is `word PH1 PH2 …`, with
 * `word(2)` for alternates (skipped), and `#` or a leading `;;;` for comments.
 */
export function parseCmudict(text: string): Map<string, string> {
  const words = new Map<string, string>();
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    if (line.startsWith(';;;')) continue;
    const m = /^([^\s(]+)(\(\d+\))?\s+(.+)$/.exec(line);
    if (m === null || m[2] !== undefined) continue;
    const word = (m[1] ?? '').toLowerCase();
    if (!words.has(word)) words.set(word, (m[3] ?? '').trim().replace(/\s+/g, ' '));
  }
  return words;
}

/**
 * The lexicon for a set of words: hand-written entries first (they win), then CMUdict. Words in
 * neither are returned as missing, for a hand-written entry.
 */
export function buildLexicon(
  words: readonly string[],
  cmudict: ReadonlyMap<string, string>,
  hand: Lexicon['words'],
): { lexicon: Lexicon; missing: string[] } {
  const entries: Lexicon['words'] = {};
  const missing: string[] = [];
  for (const word of [...new Set(words)].sort()) {
    const own = hand[word];
    const cmu = cmudict.get(word);
    if (own?.hand === true) entries[word] = { arpabet: own.arpabet, hand: true };
    else if (cmu !== undefined) entries[word] = { arpabet: cmu };
    else missing.push(word);
  }
  return { lexicon: { words: entries }, missing };
}

export const LEXICON_HEADER = `# The landing clips' pronunciation lexicon (docs/landing/narration). Regenerate it with
# pnpm --filter @spur/landing-voice lexicon after a narration edit; add a product word by hand with
# "hand: true". Entries without it are converted from the CMU Pronouncing Dictionary.
# SPEC-Q-1258: entries from CMUdict plus hand-written product words.
#
# The CMU Pronouncing Dictionary:
# Copyright (C) 1993-2015 Carnegie Mellon University. All rights reserved.
#
# Redistribution and use in source and binary forms, with or without
# modification, are permitted provided that the following conditions
# are met:
#
# 1. Redistributions of source code must retain the above copyright
#    notice, this list of conditions and the following disclaimer.
#    The contents of this file are deemed to be source code.
#
# 2. Redistributions in binary form must reproduce the above copyright
#    notice, this list of conditions and the following disclaimer in
#    the documentation and/or other materials provided with the
#    distribution.
#
# THIS SOFTWARE IS PROVIDED BY CARNEGIE MELLON UNIVERSITY \`\`AS IS'' AND
# ANY EXPRESSED OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO,
# THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR
# PURPOSE ARE DISCLAIMED.  IN NO EVENT SHALL CARNEGIE MELLON UNIVERSITY
# NOR ITS EMPLOYEES BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
# SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
# LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
# DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
# THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
# (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
# OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
`;

/** The lexicon file's text: the header, then the words in sorted order. */
export const lexiconYaml = (lexicon: Lexicon) =>
  `${LEXICON_HEADER}${stringify(lexicon, { lineWidth: 0, sortMapEntries: true })}`;
