// WP-1006 deliverable 2, AC5: the voice's model files, downloaded on first use into a local cache
// and checked against a SHA-256 pinned here. Only the published weights and data files are used
// (the inference clean room of CR-178 section 9); they are never committed.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export interface PinnedFile {
  /** The name in the cache folder. */
  name: string;
  /** Where the published file is, at a fixed revision. */
  url: string;
  sha256: string;
  bytes: number;
}

const KOKORO_REPO = 'https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve';
const KOKORO_REV = '1939ad2a8e416c0acfeecc08a694d14ef25f2231';
const KOKORO_CONFIG_REPO = 'https://huggingface.co/hexgrad/Kokoro-82M/resolve';
/** The weights repository whose config.json holds the phoneme vocabulary the model card names. */
const KOKORO_CONFIG_REV = 'f3ff3571791e39611d31c381e3a41a3af07b4987';
const PIPER_REPO = 'https://huggingface.co/rhasspy/piper-voices/resolve';
const PIPER_REV = '8d2c956a41f53fda9e69322732b123196795ab29';

/** Kokoro-82M v1.0, 8-bit ONNX (CR-178 section 9), the US voice af_heart and its vocabulary. */
export const KOKORO_FILES = {
  model: {
    name: 'kokoro-82m-v1.0-model_quantized.onnx',
    url: `${KOKORO_REPO}/${KOKORO_REV}/onnx/model_quantized.onnx`,
    sha256: 'fbae9257e1e05ffc727e951ef9b9c98418e6d79f1c9b6b13bd59f5c9028a1478',
    bytes: 92_361_116,
  },
  voice: {
    name: 'kokoro-82m-v1.0-af_heart.bin',
    url: `${KOKORO_REPO}/${KOKORO_REV}/voices/af_heart.bin`,
    sha256: 'd583ccff3cdca2f7fae535cb998ac07e9fcb90f09737b9a41fa2734ec44a8f0b',
    bytes: 522_240,
  },
  config: {
    name: 'kokoro-82m-config.json',
    url: `${KOKORO_CONFIG_REPO}/${KOKORO_CONFIG_REV}/config.json`,
    sha256: '5abb01e2403b072bf03d04fde160443e209d7a0dad49a423be15196b9b43c17f',
    bytes: 2_351,
  },
} as const satisfies Record<string, PinnedFile>;

/** The fallback: Piper's en_US-ljspeech (high) voice and its config, data only. */
export const PIPER_FILES = {
  model: {
    name: 'piper-en_US-ljspeech-high.onnx',
    url: `${PIPER_REPO}/${PIPER_REV}/en/en_US/ljspeech/high/en_US-ljspeech-high.onnx`,
    sha256: '5d4f08ba6a2a48c44592eed3ce56bf85e9de3dd4e20df90541ae68a8310c029a',
    bytes: 114_199_011,
  },
  config: {
    name: 'piper-en_US-ljspeech-high.onnx.json',
    url: `${PIPER_REPO}/${PIPER_REV}/en/en_US/ljspeech/high/en_US-ljspeech-high.onnx.json`,
    sha256: '7e1f4634af596d83cca997fb7a931ba80b70f8a316a2655ee69c55365e0ace14',
    bytes: 4_970,
  },
} as const satisfies Record<string, PinnedFile>;

/** The cache folder: SPUR_VOICE_CACHE, or ~/.cache/spur/voices (WP-1006 deliverable 2). */
export const cacheDir = (env: Readonly<Record<string, string | undefined>> = process.env) =>
  env.SPUR_VOICE_CACHE !== undefined && env.SPUR_VOICE_CACHE !== ''
    ? env.SPUR_VOICE_CACHE
    : join(homedir(), '.cache', 'spur', 'voices');

export const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

export type Fetcher = (url: string) => Promise<Uint8Array>;

export interface CacheOptions {
  dir: string;
  /** Downloads a file; left out, a cache miss fails (offline). */
  fetch?: Fetcher;
}

export class VoiceFileError extends Error {
  override name = 'VoiceFileError';
}

function checked(file: PinnedFile, bytes: Uint8Array, where: string): Uint8Array {
  const actual = sha256(bytes);
  if (actual !== file.sha256) {
    throw new VoiceFileError(
      `${file.name}: SHA-256 ${actual} from ${where} is not the pinned ${file.sha256}; refusing it`,
    );
  }
  return bytes;
}

/**
 * The bytes of a pinned file: from the cache when there, else downloaded once and kept. A file
 * whose hash differs from the pin is refused, wherever it came from.
 */
export async function pinnedFile(file: PinnedFile, options: CacheOptions): Promise<Uint8Array> {
  const path = join(options.dir, file.name);
  if (existsSync(path)) return checked(file, readFileSync(path), 'the cache');
  if (options.fetch === undefined) {
    throw new VoiceFileError(
      `${file.name}: not in the voice cache ${options.dir} and downloads are off; run once online`,
    );
  }
  const bytes = checked(file, await options.fetch(file.url), file.url);
  mkdirSync(dirname(path), { recursive: true });
  // Written beside the file first, so an interrupted download never leaves half a file.
  writeFileSync(`${path}.part`, bytes);
  renameSync(`${path}.part`, path);
  return bytes;
}

/** Downloads with the platform's fetch; a failed answer names the file. */
export const httpFetch: Fetcher = async (url) => {
  const response = await fetch(url);
  if (!response.ok) throw new VoiceFileError(`${url}: answered ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
};
