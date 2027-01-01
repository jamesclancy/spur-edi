// WP-1006 deliverable 2: the voices, as Spur's own inference on ONNX Runtime. Written only from
// what the model cards and data files document and the ONNX graphs' own input and output
// signatures (the inference clean room of CR-178 section 9); no inference or text-to-phoneme code
// of these models was read.
//
// Kokoro-82M (the onnx-community model card): `input_ids` int64 [1, n+2], the phoneme ids from
// config.json's vocabulary with 0 at both ends, at most 510 ids; `style` float32 [1, 256], row n of
// the voice file read as float32 rows of 256; `speed` float32 [1]. Out: `waveform`, 24 kHz.
// Piper en_US-ljspeech (its .onnx.json and the graph): `input` int64 [1, n], `input_lengths`
// int64 [1], `scales` float32 [3]; out: `output` [1, 1, 1, samples] at the config's sample rate.
import { KOKORO_FILES, PIPER_FILES, type PinnedFile } from './cache.ts';

export const SAMPLE_RATE = 24_000;
/** The model card's context: 512 ids, less the two pads. */
export const KOKORO_MAX_IDS = 510;

export type VoiceId = 'kokoro/af_heart' | 'piper/en_US-ljspeech';
export const VOICES: readonly VoiceId[] = ['kokoro/af_heart', 'piper/en_US-ljspeech'];

/** The tensors an engine hands the runtime, as plain data so they test without it. */
export type Feed = Record<
  string,
  | { type: 'int64'; data: BigInt64Array; dims: number[] }
  | { type: 'float32'; data: Float32Array; dims: number[] }
>;

/** The part of an ONNX Runtime session the engines use. */
export interface Session {
  run(feed: Feed): Promise<Float32Array>;
}

export interface Engine {
  voice: VoiceId;
  /** The model file, for the manifest. */
  model: PinnedFile;
  /** One utterance of IPA as mono PCM at 24 kHz. */
  speak(ipa: string): Promise<Float32Array>;
}

/** Splits IPA at sentence ends into pieces of at most `max` symbols, for the model's context. */
export function splitIpa(ipa: string, max: number): string[] {
  const sentences = ipa.split(/(?<=[.!?])\s+/);
  const out: string[] = [];
  for (const sentence of sentences) {
    const last = out[out.length - 1];
    if (last !== undefined && [...`${last} ${sentence}`].length <= max) {
      out[out.length - 1] = `${last} ${sentence}`;
    } else if ([...sentence].length <= max) out.push(sentence);
    else {
      let current = '';
      for (const word of sentence.split(' ')) {
        const next = current === '' ? word : `${current} ${word}`;
        if ([...next].length > max && current !== '') {
          out.push(current);
          current = word;
        } else current = next;
      }
      out.push(current);
    }
  }
  return out.filter((p) => p !== '');
}

export class UnknownSymbolError extends Error {
  override name = 'UnknownSymbolError';
}

function ids(ipa: string, vocab: Readonly<Record<string, number>>, voice: string): number[] {
  return [...ipa].map((symbol) => {
    const id = vocab[symbol];
    if (id === undefined)
      throw new UnknownSymbolError(`${voice}: no id for the symbol "${symbol}"`);
    return id;
  });
}

const concat = (parts: readonly Float32Array[]) => {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

/** Kokoro with a voice file: float32 rows of 256, the row picked by the number of ids. */
export function kokoroEngine(
  session: Session,
  vocab: Readonly<Record<string, number>>,
  voiceFile: Uint8Array,
  speed = 1,
): Engine {
  const rows = new Float32Array(
    voiceFile.buffer.slice(voiceFile.byteOffset, voiceFile.byteOffset + voiceFile.byteLength),
  );
  const count = Math.floor(rows.length / 256);
  return {
    voice: 'kokoro/af_heart',
    model: KOKORO_FILES.model,
    async speak(ipa) {
      const parts: Float32Array[] = [];
      for (const piece of splitIpa(ipa, KOKORO_MAX_IDS)) {
        const tokens = ids(piece, vocab, 'kokoro');
        const row = Math.min(tokens.length, count - 1);
        parts.push(
          await session.run({
            input_ids: {
              type: 'int64',
              data: BigInt64Array.from([0, ...tokens, 0].map(BigInt)),
              dims: [1, tokens.length + 2],
            },
            style: {
              type: 'float32',
              data: rows.slice(row * 256, row * 256 + 256),
              dims: [1, 256],
            },
            speed: { type: 'float32', data: Float32Array.from([speed]), dims: [1] },
          }),
        );
      }
      return concat(parts);
    },
  };
}

/** Piper's voice config, the parts the engine reads. */
export interface PiperConfig {
  audio: { sample_rate: number };
  inference: { noise_scale: number; length_scale: number; noise_w: number };
  phoneme_id_map: Record<string, number[]>;
}

/** Linear resampling to 24 kHz, for a voice that speaks at another rate. */
export function resample(pcm: Float32Array, from: number, to = SAMPLE_RATE): Float32Array {
  if (from === to) return pcm;
  const out = new Float32Array(Math.round((pcm.length * to) / from));
  for (let i = 0; i < out.length; i += 1) {
    const x = (i * from) / to;
    const j = Math.floor(x);
    const a = pcm[j] ?? 0;
    const b = pcm[j + 1] ?? a;
    out[i] = a + (b - a) * (x - j);
  }
  return out;
}

/** Piper's en_US-ljspeech: the fallback behind the same interface. */
export function piperEngine(session: Session, config: PiperConfig): Engine {
  const vocab = Object.fromEntries(
    Object.entries(config.phoneme_id_map).map(([symbol, list]) => [symbol, list[0] ?? -1]),
  );
  const start = vocab['^'];
  const end = vocab.$;
  if (start === undefined || end === undefined) throw new UnknownSymbolError('piper: no ^ or $ id');
  const { noise_scale, length_scale, noise_w } = config.inference;
  return {
    voice: 'piper/en_US-ljspeech',
    model: PIPER_FILES.model,
    async speak(ipa) {
      // SPEC-Q-1261: the card and config name the start (^) and end ($) symbols but not how the
      // ids are framed; the conservative reading frames each utterance with them only.
      const sequence = [start, ...ids(ipa, vocab, 'piper'), end];
      const pcm = await session.run({
        input: {
          type: 'int64',
          data: BigInt64Array.from(sequence.map(BigInt)),
          dims: [1, sequence.length],
        },
        input_lengths: {
          type: 'int64',
          data: BigInt64Array.from([BigInt(sequence.length)]),
          dims: [1],
        },
        scales: {
          type: 'float32',
          data: Float32Array.from([noise_scale, length_scale, noise_w]),
          dims: [3],
        },
      });
      return resample(pcm, config.audio.sample_rate);
    },
  };
}
