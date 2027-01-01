import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  cacheDir,
  httpFetch,
  KOKORO_FILES,
  type PinnedFile,
  pinnedFile,
  sha256,
  VoiceFileError,
} from '../src/cache.ts';
import { buildLexicon, CMUDICT_FILE, lexiconYaml, parseCmudict } from '../src/cmudict.ts';
import { loadEngine, synthesise } from '../src/index.ts';
import {
  arpabetToIpa,
  assertVoiced,
  type Lexicon,
  lineToIpa,
  MissingWordsError,
  missingWords,
  parseLexicon,
  tokenize,
} from '../src/lexicon.ts';
import {
  type Feed,
  kokoroEngine,
  piperEngine,
  resample,
  type Session,
  splitIpa,
  UnknownSymbolError,
} from '../src/voices.ts';
import { CUE_LIMITS, CueError, chunks, cuesFor, timestamp, wrap, writeVtt } from '../src/vtt.ts';
import { wav } from '../src/wav.ts';

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'spur-voice-test-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const lexicon: Lexicon = {
  words: {
    how: { arpabet: 'HH AW1' },
    could: { arpabet: 'K UH1 D' },
    i: { arpabet: 'AY1' },
    know: { arpabet: 'N OW1' },
    spur: { arpabet: 'S P ER1', hand: true },
    routes: { arpabet: 'R UW1 T S' },
    question: { arpabet: 'K W EH1 S CH AH0 N' },
  },
};

describe('lexicon', () => {
  it('WP-1006 AC5 REQ-WEB-020 fails on every word missing from the lexicon, listing them all', () => {
    const lines = ['How could I know?', 'Spur routes each file, then tracks it.'];
    expect(missingWords(lexicon, lines)).toEqual(['each', 'file', 'it', 'then', 'tracks']);
    expect(() => assertVoiced(lexicon, lines)).toThrow(MissingWordsError);
    try {
      assertVoiced(lexicon, lines);
    } catch (error) {
      expect((error as MissingWordsError).words).toEqual(['each', 'file', 'it', 'then', 'tracks']);
      expect((error as Error).message).toContain('each, file, it, then, tracks');
    }
    expect(() => assertVoiced(lexicon, ['How could I know?'])).not.toThrow();
  });

  it('WP-1006 Q-1258 tokenizes words in lower case and keeps sentence punctuation', () => {
    expect(tokenize("Spur's KIT-CSV route, done.")).toEqual([
      { word: "spur's" },
      { word: 'kit' },
      { word: 'csv' },
      { word: 'route' },
      { mark: ',' },
      { word: 'done' },
      { mark: '.' },
    ]);
  });

  it('WP-1006 Q-1258 turns ARPAbet into the IPA of the model card example', () => {
    // The Kokoro ONNX model card's example spells "know" nˈoʊ, "question" kwˈɛstʃən, "born" bˈɔːɹn.
    expect(arpabetToIpa('N OW1')).toBe('nˈoʊ');
    expect(arpabetToIpa('K W EH1 S CH AH0 N')).toBe('kwˈɛstʃən');
    expect(arpabetToIpa('B AO1 R N')).toBe('bˈɔːɹn');
    expect(arpabetToIpa('L IY1 D')).toBe('lˈiːd');
    expect(arpabetToIpa('JH ER0 N IY2')).toBe('dʒɚnˌiː');
    expect(() => arpabetToIpa('QQ1')).toThrow(/unknown ARPAbet phone QQ1/);
    // Function words lose their stress; punctuation sits right after the word before it.
    expect(lineToIpa(lexicon, 'How could I know?')).toBe('hˈaʊ kʊd aɪ nˈoʊ?');
    expect(() => lineToIpa(lexicon, 'How now?')).toThrow(MissingWordsError);
  });

  it('WP-1006 Q-1258 parses lexicon.yaml and refuses a malformed entry', () => {
    expect(
      parseLexicon('words:\n  spur:\n    arpabet: S P ER1\n    hand: true\n').words.spur,
    ).toEqual({
      arpabet: 'S P ER1',
      hand: true,
    });
    expect(() => parseLexicon('words:\n  Spur:\n    arpabet: s p er\n', 'x.yaml')).toThrow(
      /x\.yaml/,
    );
  });
});

describe('CMUdict conversion', () => {
  it('WP-1006 Q-1258 keeps each word first pronunciation and skips alternates and comments', () => {
    const dict = parseCmudict(
      ';;; comment line\nread R IY1 D\nread(2) R EH1 D\nroute R UW1 T # a comment\n\n',
    );
    expect(dict.get('read')).toBe('R IY1 D');
    expect(dict.get('route')).toBe('R UW1 T');
    expect(dict.size).toBe(2);
  });

  it('WP-1006 Q-1258 builds the lexicon: hand entries win, CMUdict fills the rest, the rest is missing', () => {
    const dict = new Map([
      ['route', 'R UW1 T'],
      ['spur', 'S P ER1'],
    ]);
    const { lexicon: built, missing } = buildLexicon(['route', 'spur', 'edifact', 'route'], dict, {
      spur: { arpabet: 'S P ER1 R', hand: true },
      stale: { arpabet: 'S T EY1 L' },
    });
    expect(built.words).toEqual({
      route: { arpabet: 'R UW1 T' },
      spur: { arpabet: 'S P ER1 R', hand: true },
    });
    expect(missing).toEqual(['edifact']);
    const text = lexiconYaml(built);
    expect(text).toContain('SPEC-Q-1258');
    expect(text).toContain('Copyright (C) 1993-2015 Carnegie Mellon University');
    expect(parseLexicon(text)).toEqual(built);
    expect(CMUDICT_FILE.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('the pinned voice cache', () => {
  const file: PinnedFile = {
    name: 'model.onnx',
    url: 'https://models.example.com/model.onnx',
    sha256: sha256(Buffer.from('the model')),
    bytes: 9,
  };

  it('WP-1006 AC5 downloads once, then runs with no network request', async () => {
    const dir = temp();
    const fetched: string[] = [];
    const fetch = async (url: string) => {
      fetched.push(url);
      return new Uint8Array(Buffer.from('the model'));
    };
    expect(Buffer.from(await pinnedFile(file, { dir, fetch })).toString()).toBe('the model');
    expect(existsSync(join(dir, 'model.onnx'))).toBe(true);
    const blocked = async () => {
      throw new Error('network blocked');
    };
    expect(Buffer.from(await pinnedFile(file, { dir, fetch: blocked })).toString()).toBe(
      'the model',
    );
    expect(Buffer.from(await pinnedFile(file, { dir })).toString()).toBe('the model');
    expect(fetched).toEqual([file.url]);
  });

  it('WP-1006 AC5 refuses a file with the wrong SHA-256, downloaded or cached, naming it', async () => {
    const dir = temp();
    const bad = async () => new Uint8Array(Buffer.from('another model'));
    await expect(pinnedFile(file, { dir, fetch: bad })).rejects.toThrow(
      /model\.onnx: SHA-256 .* is not the pinned/,
    );
    expect(existsSync(join(dir, 'model.onnx'))).toBe(false);
    writeFileSync(join(dir, 'model.onnx'), 'tampered');
    await expect(pinnedFile(file, { dir })).rejects.toThrow(VoiceFileError);
  });

  it('WP-1006 AC5 fails an offline cache miss with the file name', async () => {
    await expect(pinnedFile(file, { dir: temp() })).rejects.toThrow(
      /model\.onnx: not in the voice cache .* downloads are off/,
    );
  });

  it('WP-1006 AC5 pins every model and voice file and keeps the cache outside the repository', () => {
    for (const pinned of Object.values(KOKORO_FILES)) {
      expect(pinned.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(pinned.url).toMatch(/\/resolve\/[0-9a-f]{40}\//);
    }
    expect(cacheDir({})).toMatch(/\.cache\/spur\/voices$/);
    expect(cacheDir({ SPUR_VOICE_CACHE: '/var/voices' })).toBe('/var/voices');
  });
});

/** A fake session that records its feeds and returns a second of silence per call. */
function fakeSession(samples = 24_000) {
  const feeds: Feed[] = [];
  const session: Session = {
    async run(feed) {
      feeds.push(feed);
      return new Float32Array(samples);
    },
  };
  return { session, feeds };
}

describe('the voices', () => {
  const vocab = { ' ': 16, '?': 6, a: 43, h: 50, ʊ: 135, ˈ: 156 };

  it('WP-1006 REQ-WEB-020 feeds Kokoro the padded ids, the style row for their count and the speed', async () => {
    const voiceFile = new Float32Array(256 * 8).map((_, i) => Math.floor(i / 256));
    const { session, feeds } = fakeSession();
    const engine = kokoroEngine(session, vocab, new Uint8Array(voiceFile.buffer));
    const pcm = await engine.speak('hˈaʊ?');
    expect(pcm.length).toBe(24_000);
    const feed = feeds[0];
    expect([...(feed?.input_ids?.data ?? [])]).toEqual([0n, 50n, 156n, 43n, 135n, 6n, 0n]);
    expect(feed?.input_ids?.dims).toEqual([1, 7]);
    expect(feed?.style?.dims).toEqual([1, 256]);
    expect(feed?.style?.data[0]).toBe(5);
    expect([...(feed?.speed?.data ?? [])]).toEqual([1]);
    await expect(engine.speak('x')).rejects.toThrow(UnknownSymbolError);
  });

  it('WP-1006 splits IPA longer than the context at sentence ends, then between words', () => {
    expect(splitIpa('ab. cd. ef', 6)).toEqual(['ab.', 'cd. ef']);
    expect(splitIpa('abc def ghi', 7)).toEqual(['abc def', 'ghi']);
    expect(splitIpa('ab', 510)).toEqual(['ab']);
  });

  it('WP-1006 runs the Piper fallback behind the same interface, resampled to 24 kHz', async () => {
    const { session, feeds } = fakeSession(22_050);
    const engine = piperEngine(session, {
      audio: { sample_rate: 22_050 },
      inference: { noise_scale: 0.667, length_scale: 1, noise_w: 0.333 },
      phoneme_id_map: { '^': [1], $: [2], h: [20], a: [14] },
    });
    const pcm = await engine.speak('ha');
    expect(pcm.length).toBe(24_000);
    expect([...(feeds[0]?.input?.data ?? [])]).toEqual([1n, 20n, 14n, 2n]);
    expect([...(feeds[0]?.input_lengths?.data ?? [])]).toEqual([4n]);
    expect(feeds[0]?.scales?.data[1]).toBe(1);
    expect(() =>
      piperEngine(session, {
        audio: { sample_rate: 22_050 },
        inference: { noise_scale: 0, length_scale: 1, noise_w: 0 },
        phoneme_id_map: {},
      }),
    ).toThrow(UnknownSymbolError);
    expect(resample(Float32Array.from([0, 1]), 24_000)).toEqual(Float32Array.from([0, 1]));
  });

  it('WP-1006 AC5 synthesises each line from a filled cache with no network request', async () => {
    const dir = temp();
    const bytes = {
      config: Buffer.from(
        JSON.stringify({
          vocab: {
            ' ': 16,
            '?': 6,
            h: 50,
            ˈ: 156,
            a: 43,
            ʊ: 135,
            k: 53,
            d: 46,
            ɪ: 102,
            n: 56,
            o: 57,
          },
        }),
      ),
      voice: Buffer.from(new Float32Array(256 * 4).buffer),
      model: Buffer.from('model'),
    };
    const files = {
      config: { ...KOKORO_FILES.config, sha256: sha256(bytes.config) },
      voice: { ...KOKORO_FILES.voice, sha256: sha256(bytes.voice) },
      model: { ...KOKORO_FILES.model, sha256: sha256(bytes.model) },
    };
    for (const key of ['config', 'voice', 'model'] as const) {
      writeFileSync(join(dir, files[key].name), bytes[key]);
    }
    const { session, feeds } = fakeSession(12_000);
    const opened: string[] = [];
    const open = async (model: Uint8Array) => {
      opened.push(Buffer.from(model).toString());
      return session;
    };
    const network = async (): Promise<Uint8Array> => {
      throw new Error('network blocked');
    };
    const lines = await synthesise(['How could I know?', 'How?'], 'kokoro/af_heart', {
      lexicon,
      dir,
      fetch: network,
      open,
      kokoroFiles: files,
    });
    expect(lines.map((l) => [l.text, l.durationMs])).toEqual([
      ['How could I know?', 500],
      ['How?', 500],
    ]);
    expect(opened).toEqual(['model']);
    expect(feeds).toHaveLength(2);
    // A word missing from the lexicon fails before any model file is read.
    await expect(
      synthesise(['Unknown words here.'], 'kokoro/af_heart', { lexicon, dir: temp(), fetch: null }),
    ).rejects.toThrow(MissingWordsError);
    // The fallback loads its config and model from the cache too.
    await expect(loadEngine('piper/en_US-ljspeech', { dir: temp(), fetch: null })).rejects.toThrow(
      /piper-en_US-ljspeech-high\.onnx\.json: not in the voice cache/,
    );
  });
});

describe('captions', () => {
  it('WP-1006 AC3 WCAG 1.2.2 wraps a cue on at most two lines of 42 characters', () => {
    expect(wrap('Routes decide where each file goes.')).toEqual([
      'Routes decide where each file goes.',
    ]);
    const two = wrap('The inbound leg names the channel the file arrives on, and its format.');
    expect(two).toHaveLength(2);
    for (const line of two ?? []) expect(line.length).toBeLessThanOrEqual(CUE_LIMITS.lineChars);
    expect(wrap('x'.repeat(43))).toBeUndefined();
  });

  it('WP-1006 AC3 splits a long line at clause boundaries, keeping every word in order', () => {
    const text =
      'The inbound leg names the channel the file arrives on, its format and its message type. We pick the kit channel, the CSV format and the kit order type.';
    const parts = chunks(text);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join(' ')).toBe(text);
    for (const part of parts) expect(wrap(part)).toBeDefined();
  });

  it('WP-1006 AC3 times cues from the measured audio, each 1 to 7 seconds', () => {
    const text =
      'The inbound leg names the channel the file arrives on, its format and its message type. We pick the kit channel, the CSV format and the kit order type.';
    const cues = cuesFor({ step: 'inbound-leg', text, startMs: 2_000, durationMs: 11_000 });
    expect(cues[0]?.startMs).toBe(2_000);
    expect(cues[cues.length - 1]?.endMs).toBe(13_000);
    expect(cues.map((c) => c.id)).toEqual(cues.map((_, i) => `inbound-leg.${i + 1}`));
    for (const cue of cues) {
      expect(cue.endMs - cue.startMs).toBeGreaterThanOrEqual(CUE_LIMITS.minMs);
      expect(cue.endMs - cue.startMs).toBeLessThanOrEqual(CUE_LIMITS.maxMs);
      expect(cue.lines.length).toBeLessThanOrEqual(2);
    }
    expect(cues.flatMap((c) => c.lines).join(' ')).toBe(text);
    // A short line still gets a cue of at least a second.
    const short = cuesFor({ step: 'done', text: 'Done.', startMs: 0, durationMs: 400 });
    expect(short).toEqual([{ id: 'done.1', startMs: 0, endMs: 1_000, lines: ['Done.'] }]);
  });

  it('WP-1006 AC3 splits a cue over 7 seconds between words and joins one under a second', () => {
    const slow = cuesFor({
      step: 'slow',
      text: 'We open the list of routes and look at it',
      startMs: 0,
      durationMs: 12_000,
    });
    expect(slow.length).toBeGreaterThan(1);
    for (const cue of slow) expect(cue.endMs - cue.startMs).toBeLessThanOrEqual(7_000);
    expect(slow.flatMap((c) => c.lines).join(' ')).toBe(
      'We open the list of routes and look at it',
    );
    const quick = cuesFor({
      step: 'quick',
      text: 'Yes. We open the Routes list and pick New route, then fill in the whole form at once, field by field.',
      startMs: 0,
      durationMs: 7_500,
    });
    expect(quick[0]?.lines.join(' ')).toMatch(/^Yes\. We/);
    for (const cue of quick) expect(cue.endMs - cue.startMs).toBeGreaterThanOrEqual(1_000);
    expect(chunks(`${'x'.repeat(30)} ${'y'.repeat(30)} ${'z'.repeat(30)}`)).toEqual([
      `${'x'.repeat(30)} ${'y'.repeat(30)}`,
      'z'.repeat(30),
    ]);
  });

  it('WP-1006 AC3 refuses a line whose cues cannot fit 1 to 7 seconds', () => {
    expect(() =>
      cuesFor({ step: 'slow', text: 'Supercalifragilistic.', startMs: 0, durationMs: 9_000 }),
    ).toThrow(CueError);
  });

  it('WP-1006 AC3 writes a WebVTT file with each cue under its step id', () => {
    expect(timestamp(3_723_456)).toBe('01:02:03.456');
    const vtt = writeVtt([
      { step: 'open-routes', text: 'We open the Routes list.', startMs: 500, durationMs: 1_800 },
      { step: 'close', text: 'We close the form.', startMs: 3_000, durationMs: 1_500 },
    ]);
    expect(vtt).toBe(
      'WEBVTT\n\nopen-routes.1\n00:00:00.500 --> 00:00:02.300\nWe open the Routes list.\n\nclose.1\n00:00:03.000 --> 00:00:04.500\nWe close the form.\n',
    );
  });
});

describe('downloads', () => {
  it('WP-1006 AC5 fetches a pinned file over HTTPS and names a failed answer', async () => {
    const real = globalThis.fetch;
    try {
      globalThis.fetch = (async () => new Response('bytes')) as typeof fetch;
      expect(Buffer.from(await httpFetch('https://models.example.com/a')).toString()).toBe('bytes');
      globalThis.fetch = (async () => new Response('no', { status: 404 })) as typeof fetch;
      await expect(httpFetch('https://models.example.com/a')).rejects.toThrow(
        'https://models.example.com/a: answered 404',
      );
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('wav', () => {
  it('WP-1006 writes mono 16-bit PCM with its sample rate', () => {
    const file = wav(Float32Array.from([0, 1, -1, 2]), 24_000);
    expect(file.toString('latin1', 0, 4)).toBe('RIFF');
    expect(file.readUInt32LE(24)).toBe(24_000);
    expect(file.readInt16LE(46)).toBe(32_767);
    expect(file.readInt16LE(48)).toBe(-32_767);
    expect(file.readInt16LE(50)).toBe(32_767);
  });
});

// The real model, when the cache holds it: a short line synthesised with no network at all.
const realCache =
  process.env.SPUR_VOICE_CACHE ?? join(process.env.HOME ?? '', '.cache/spur/voices');
const cached = Object.values(KOKORO_FILES).every((f) => existsSync(join(realCache, f.name)));

describe.skipIf(!cached)('the real voice (slow, needs a filled cache)', () => {
  it('WP-1006 AC5 REQ-WEB-020 speaks a line with Kokoro af_heart offline', async () => {
    const network = async () => {
      throw new Error('network blocked');
    };
    const engine = await loadEngine('kokoro/af_heart', { dir: realCache, fetch: network });
    const [line] = await synthesise(['How could I know?'], 'kokoro/af_heart', {
      lexicon,
      dir: realCache,
      fetch: null,
    });
    expect(engine.voice).toBe('kokoro/af_heart');
    expect(line?.durationMs).toBeGreaterThan(500);
    expect(line?.durationMs).toBeLessThan(4_000);
    const peak = Math.max(...(line?.pcm ?? []).map(Math.abs));
    expect(peak).toBeGreaterThan(0.05);
    expect(readFileSync(join(realCache, KOKORO_FILES.voice.name)).length).toBe(
      KOKORO_FILES.voice.bytes,
    );
  }, 120_000);
});
