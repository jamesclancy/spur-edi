// WP-1006 deliverable 2: `synthesise(lines, voice)` gives each narration line as mono 24 kHz PCM
// with its duration. The lexicon is checked for every line before any model loads, so a missing
// word fails before capture. Model files come from the pinned cache (cache.ts); with the cache
// filled, nothing is fetched.
import {
  cacheDir,
  type Fetcher,
  httpFetch,
  KOKORO_FILES,
  PIPER_FILES,
  type PinnedFile,
  pinnedFile,
} from './cache.ts';
import { assertVoiced, type Lexicon, lineToIpa } from './lexicon.ts';
import { openSession } from './onnx.ts';
import {
  type Engine,
  kokoroEngine,
  type PiperConfig,
  piperEngine,
  SAMPLE_RATE,
  type Session,
  type VoiceId,
} from './voices.ts';

export { cacheDir, httpFetch, KOKORO_FILES, PIPER_FILES } from './cache.ts';
export { assertVoiced, MissingWordsError, parseLexicon } from './lexicon.ts';
export { runtimeVersion } from './onnx.ts';
export { SAMPLE_RATE, VOICES, type VoiceId } from './voices.ts';
export { CUE_LIMITS, type TimedLine, writeVtt } from './vtt.ts';
export { wav } from './wav.ts';

export interface LineAudio {
  text: string;
  pcm: Float32Array;
  durationMs: number;
}

export interface VoiceOptions {
  lexicon: Lexicon;
  /** The cache folder; defaults to SPUR_VOICE_CACHE or ~/.cache/spur/voices. */
  dir?: string;
  /** Left out, files download on a cache miss; `null` keeps the run offline. */
  fetch?: Fetcher | null;
  /** Opens a model; tests pass a fake. */
  open?: (model: Uint8Array) => Promise<Session>;
  /** The pinned Kokoro files; tests pass their own. */
  kokoroFiles?: Record<keyof typeof KOKORO_FILES, PinnedFile>;
}

const json = <T>(bytes: Uint8Array) => JSON.parse(Buffer.from(bytes).toString('utf8')) as T;

/** The engine for a voice, its files from the pinned cache. */
export async function loadEngine(
  voice: VoiceId,
  options: Omit<VoiceOptions, 'lexicon'> = {},
): Promise<Engine> {
  const cache = {
    dir: options.dir ?? cacheDir(),
    ...(options.fetch === null ? {} : { fetch: options.fetch ?? httpFetch }),
  };
  const open = options.open ?? openSession;
  if (voice === 'kokoro/af_heart') {
    const files = options.kokoroFiles ?? KOKORO_FILES;
    const config = json<{ vocab: Record<string, number> }>(await pinnedFile(files.config, cache));
    const voiceFile = await pinnedFile(files.voice, cache);
    const session = await open(await pinnedFile(files.model, cache));
    return kokoroEngine(session, config.vocab, voiceFile);
  }
  const config = json<PiperConfig>(await pinnedFile(PIPER_FILES.config, cache));
  return piperEngine(await open(await pinnedFile(PIPER_FILES.model, cache)), config);
}

/** Each line spoken, in order, with its measured duration. */
export async function synthesise(
  lines: readonly string[],
  voice: VoiceId,
  options: VoiceOptions,
): Promise<LineAudio[]> {
  assertVoiced(options.lexicon, lines);
  const engine = await loadEngine(voice, options);
  const out: LineAudio[] = [];
  for (const text of lines) {
    const pcm = await engine.speak(lineToIpa(options.lexicon, text));
    out.push({ text, pcm, durationMs: Math.round((pcm.length / SAMPLE_RATE) * 1000) });
  }
  return out;
}
