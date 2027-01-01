// WP-1006 deliverable 2 and 3, AC5: text to phonemes is a lookup in the committed lexicon
// (docs/landing/narration/lexicon.yaml); no eSpeak NG and no phonemizer package. Entries are
// ARPAbet, as the CMU Pronouncing Dictionary writes them (Q-1258), and a table of our own turns
// them into the IPA symbols the voice models take. A word the lexicon lacks fails the whole run,
// naming every missing word at once.
import { parse } from 'yaml';
import { z } from 'zod';

const ARPABET = /^(?:[A-Z]{1,2}[012]?)(?: [A-Z]{1,2}[012]?)*$/;

const entrySchema = z.strictObject({
  arpabet: z.string().regex(ARPABET, { message: 'ARPAbet phones separated by single spaces' }),
  /** True for a product word written by hand, not taken from CMUdict (Q-1258). */
  hand: z.literal(true).optional(),
});

export const lexiconSchema = z.strictObject({
  words: z.record(z.string().regex(/^[a-z0-9][a-z0-9']*$/), entrySchema),
});

export type Lexicon = z.infer<typeof lexiconSchema>;

/** Parses lexicon.yaml; a problem names the file and the entry. */
export function parseLexicon(text: string, file = 'lexicon.yaml'): Lexicon {
  const parsed = lexiconSchema.safeParse(parse(text));
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${file}: ${i.path.join('.')}: ${i.message}`);
    throw new Error(issues.join('\n'));
  }
  return parsed.data;
}

/** Punctuation the voice keeps: it shapes the pauses and the pitch at the end of a sentence. */
export const PUNCTUATION = [',', '.', '!', '?', ';', ':'] as const;

export type Token = { word: string } | { mark: string };

/**
 * A narration line as words and punctuation. Words are looked up in lower case; hyphens, slashes
 * and other symbols separate words and are not spoken.
 */
export function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  for (const m of text.matchAll(/[A-Za-z0-9]+(?:'[A-Za-z]+)?|[,.!?;:]/g)) {
    const value = m[0];
    if ((PUNCTUATION as readonly string[]).includes(value)) tokens.push({ mark: value });
    else tokens.push({ word: value.toLowerCase() });
  }
  return tokens;
}

/** The words of the lines the lexicon lacks, sorted and each once. */
export function missingWords(lexicon: Lexicon, lines: readonly string[]): string[] {
  const missing = new Set<string>();
  for (const line of lines) {
    for (const token of tokenize(line)) {
      if ('word' in token && !Object.hasOwn(lexicon.words, token.word)) missing.add(token.word);
    }
  }
  return [...missing].sort();
}

export class MissingWordsError extends Error {
  override name = 'MissingWordsError';
  readonly words: readonly string[];
  constructor(words: readonly string[]) {
    super(
      `${words.length} word(s) missing from docs/landing/narration/lexicon.yaml: ${words.join(', ')}; add them (pnpm --filter @spur/landing-voice lexicon) before any capture`,
    );
    this.words = words;
  }
}

/** Fails, listing every missing word, when the lexicon cannot voice all the lines. */
export function assertVoiced(lexicon: Lexicon, lines: readonly string[]): void {
  const missing = missingWords(lexicon, lines);
  if (missing.length > 0) throw new MissingWordsError(missing);
}

/**
 * ARPAbet to IPA (our own table from the two alphabets' definitions). Vowels follow the American
 * symbols the Kokoro model card's example uses: diphthongs as two letters, long vowels with ː, the
 * reduced r-coloured vowel as ɚ, and ʧ written as t plus ʃ.
 */
const VOWELS: Record<string, { stressed: string; unstressed: string }> = {
  AA: { stressed: 'ɑː', unstressed: 'ɑ' },
  AE: { stressed: 'æ', unstressed: 'æ' },
  AH: { stressed: 'ʌ', unstressed: 'ə' },
  AO: { stressed: 'ɔː', unstressed: 'ɔ' },
  AW: { stressed: 'aʊ', unstressed: 'aʊ' },
  AY: { stressed: 'aɪ', unstressed: 'aɪ' },
  EH: { stressed: 'ɛ', unstressed: 'ɛ' },
  ER: { stressed: 'ɜːɹ', unstressed: 'ɚ' },
  EY: { stressed: 'eɪ', unstressed: 'eɪ' },
  IH: { stressed: 'ɪ', unstressed: 'ɪ' },
  IY: { stressed: 'iː', unstressed: 'i' },
  OW: { stressed: 'oʊ', unstressed: 'oʊ' },
  OY: { stressed: 'ɔɪ', unstressed: 'ɔɪ' },
  UH: { stressed: 'ʊ', unstressed: 'ʊ' },
  UW: { stressed: 'uː', unstressed: 'u' },
};

const CONSONANTS: Record<string, string> = {
  B: 'b',
  CH: 'tʃ',
  D: 'd',
  DH: 'ð',
  F: 'f',
  G: 'ɡ',
  HH: 'h',
  JH: 'dʒ',
  K: 'k',
  L: 'l',
  M: 'm',
  N: 'n',
  NG: 'ŋ',
  P: 'p',
  R: 'ɹ',
  S: 's',
  SH: 'ʃ',
  T: 't',
  TH: 'θ',
  V: 'v',
  W: 'w',
  Y: 'j',
  Z: 'z',
  ZH: 'ʒ',
};

/** The primary and secondary stress marks, written just before the stressed vowel. */
const STRESS: Record<string, string> = { '1': 'ˈ', '2': 'ˌ', '0': '' };

/** One word's ARPAbet as IPA. */
export function arpabetToIpa(arpabet: string): string {
  return arpabet
    .split(' ')
    .map((phone) => {
      const m = /^([A-Z]+)([012])?$/.exec(phone);
      const base = m?.[1] ?? '';
      const vowel = VOWELS[base];
      if (vowel !== undefined) {
        const stress = m?.[2] ?? '0';
        return `${STRESS[stress] ?? ''}${stress === '0' ? vowel.unstressed : vowel.stressed}`;
      }
      const consonant = CONSONANTS[base];
      if (consonant === undefined) throw new Error(`unknown ARPAbet phone ${phone}`);
      return consonant;
    })
    .join('');
}

/**
 * Short function words spoken without stress in running speech (our own list), as the model
 * card's example speaks "could", "I", "if" and "they".
 */
export const UNSTRESSED = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'but',
  'by',
  'can',
  'could',
  'for',
  'from',
  'has',
  'have',
  'i',
  'if',
  'in',
  'is',
  'it',
  "it's",
  'its',
  'of',
  'on',
  'or',
  'our',
  'that',
  'the',
  'their',
  'them',
  'then',
  'they',
  'this',
  'to',
  'was',
  'we',
  'were',
  'with',
  'you',
  'your',
]);

/**
 * A line as IPA: words separated by spaces, punctuation right after the word before it, as in
 * the model card's example ("nˈoʊ? ɪts").
 */
export function lineToIpa(lexicon: Lexicon, text: string): string {
  assertVoiced(lexicon, [text]);
  let out = '';
  for (const token of tokenize(text)) {
    if ('mark' in token) out += token.mark;
    else {
      const entry = lexicon.words[token.word];
      if (entry === undefined) throw new MissingWordsError([token.word]);
      const ipa = arpabetToIpa(entry.arpabet);
      const spoken = UNSTRESSED.has(token.word) ? ipa.replace(/[ˈˌ]/g, '') : ipa;
      out += `${out === '' ? '' : ' '}${spoken}`;
    }
  }
  return out;
}
