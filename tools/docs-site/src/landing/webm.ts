/**
 * Reads what the landing build needs from a WebM clip's EBML structure (WP-1001 deliverable 4):
 * the document type, each track's type and codec, and the duration. It walks the element tree
 * without decoding any frame. Element ids are those of the published Matroska layout.
 */

export interface WebmTrack {
  /** 1 video, 2 audio, others as Matroska numbers them. */
  type: number;
  codec: string;
  /** An audio track's channel count and sampling frequency in Hz, when the file gives them. */
  channels?: number;
  sampleRate?: number;
}

export interface WebmInfo {
  docType: string;
  tracks: WebmTrack[];
  /**
   * The longer of the Info duration and the last block's timecode, in milliseconds, counting only
   * finite, non-negative values; undefined when neither gives one.
   */
  durationMs?: number;
  /** Info's Title, when the file has one. */
  title?: string;
  /** Info's MuxingApp and WritingApp, when present: what the encoder writes by default. */
  apps?: string[];
  /** Each SimpleTag's name and string value, in file order, when the file has tags. */
  tags?: { name: string; value: string }[];
}

const EBML = 0x1a45dfa3;
const DOC_TYPE = 0x4282;
const SEGMENT = 0x18538067;
const INFO = 0x1549a966;
const TIMECODE_SCALE = 0x2ad7b1;
const DURATION = 0x4489;
const TRACKS = 0x1654ae6b;
const TRACK_ENTRY = 0xae;
const TRACK_TYPE = 0x83;
const CODEC_ID = 0x86;
const AUDIO = 0xe1;
const SAMPLING_FREQUENCY = 0xb5;
const CHANNELS = 0x9f;
const CLUSTER = 0x1f43b675;
const CLUSTER_TIMECODE = 0xe7;
const BLOCK_GROUP = 0xa0;
const BLOCK = 0xa1;
const SIMPLE_BLOCK = 0xa3;
const TITLE = 0x7ba9;
const MUXING_APP = 0x4d80;
const WRITING_APP = 0x5741;
const TAGS = 0x1254c367;
const TAG = 0x7373;
const SIMPLE_TAG = 0x67c8;
const TAG_NAME = 0x45a3;
const TAG_STRING = 0x4487;

/** Master elements the walk enters; every other element is skipped whole. */
const MASTERS = new Set([
  EBML,
  SEGMENT,
  INFO,
  TRACKS,
  TRACK_ENTRY,
  AUDIO,
  CLUSTER,
  BLOCK_GROUP,
  TAGS,
  TAG,
  SIMPLE_TAG,
]);

/** A variable-length integer: its value (marker bit kept for ids), length and unknown-size flag. */
function vint(buf: Buffer, at: number, keepMarker: boolean) {
  const first = buf[at];
  if (first === undefined || first === 0) return undefined;
  const length = Math.clz32(first) - 23;
  if (length > 8 || at + length > buf.length) return undefined;
  let value = BigInt(keepMarker ? first : first & (0xff >> length));
  let allOnes = (first & (0xff >> length)) === 0xff >> length;
  for (let i = 1; i < length; i += 1) {
    const byte = buf[at + i] ?? 0;
    value = (value << 8n) | BigInt(byte);
    if (byte !== 0xff) allOnes = false;
  }
  return { value, length, unknown: allOnes };
}

function readUint(buf: Buffer): number {
  let value = 0;
  for (const byte of buf) value = value * 256 + byte;
  return value;
}

function readFloat(buf: Buffer): number | undefined {
  if (buf.length === 4) return buf.readFloatBE(0);
  if (buf.length === 8) return buf.readDoubleBE(0);
  return undefined;
}

/** Parses a WebM file, or returns why it is not one. */
export function readWebm(buf: Buffer): WebmInfo | { error: string } {
  const head = vint(buf, 0, true);
  if (head === undefined || Number(head.value) !== EBML) return { error: 'not an EBML file' };
  let docType = '';
  const tracks: WebmTrack[] = [];
  let scale = 1_000_000;
  let duration: number | undefined;
  let clusterTime = 0;
  let lastBlock: number | undefined;
  let title: string | undefined;
  const apps: string[] = [];
  const tags: { name: string; value: string }[] = [];
  const text = (data: Buffer) => data.toString('utf8').replace(/\0+$/, '');
  let at = 0;
  while (at < buf.length) {
    const id = vint(buf, at, true);
    if (id === undefined) return { error: `malformed element id at byte ${at}` };
    const size = vint(buf, at + id.length, false);
    if (size === undefined) return { error: `malformed element size at byte ${at}` };
    const start = at + id.length + size.length;
    const elementId = Number(id.value);
    if (MASTERS.has(elementId)) {
      if (elementId === TRACK_ENTRY) tracks.push({ type: 0, codec: '' });
      at = start;
      continue;
    }
    if (size.unknown) return { error: `element ${elementId.toString(16)} has an unknown size` };
    const end = start + Number(size.value);
    if (end > buf.length) return { error: `element ${elementId.toString(16)} runs past the end` };
    const data = buf.subarray(start, end);
    const track = tracks[tracks.length - 1];
    if (elementId === DOC_TYPE) docType = data.toString('latin1').replace(/\0+$/, '');
    else if (elementId === TIMECODE_SCALE) scale = readUint(data);
    else if (elementId === DURATION) duration = readFloat(data);
    else if (elementId === TRACK_TYPE && track !== undefined) track.type = readUint(data);
    else if (elementId === CODEC_ID && track !== undefined) {
      track.codec = data.toString('latin1').replace(/\0+$/, '');
    } else if (elementId === CHANNELS && track !== undefined) track.channels = readUint(data);
    else if (elementId === SAMPLING_FREQUENCY && track !== undefined) {
      const rate = readFloat(data);
      if (rate !== undefined) track.sampleRate = rate;
    } else if (elementId === CLUSTER_TIMECODE) clusterTime = readUint(data);
    else if (elementId === TITLE) title = text(data);
    else if (elementId === MUXING_APP || elementId === WRITING_APP) apps.push(text(data));
    else if (elementId === TAG_NAME) tags.push({ name: text(data), value: '' });
    else if (elementId === TAG_STRING) {
      const tag = tags[tags.length - 1];
      if (tag !== undefined) tag.value = text(data);
    } else if (elementId === SIMPLE_BLOCK || elementId === BLOCK) {
      const trackNumber = vint(data, 0, false);
      if (trackNumber !== undefined && data.length >= trackNumber.length + 2) {
        const time = clusterTime + data.readInt16BE(trackNumber.length);
        lastBlock = Math.max(lastBlock ?? 0, time);
      }
    }
    at = end;
  }
  if (!(scale > 0)) return { error: `timecode scale ${scale} is not a positive number` };
  const toMs = (ticks: number) => (ticks * scale) / 1_000_000;
  // A NaN, infinite or negative duration says nothing about the clip's length, so only finite,
  // non-negative values count; with none left the duration is unknown and the clip is refused.
  const candidates = [duration, lastBlock].filter(
    (v): v is number => v !== undefined && Number.isFinite(v) && v >= 0,
  );
  const info: WebmInfo = { docType, tracks };
  if (title !== undefined) info.title = title;
  if (apps.length > 0) info.apps = apps;
  if (tags.length > 0) info.tags = tags;
  if (candidates.length > 0) info.durationMs = toMs(Math.max(...candidates));
  return info;
}

/**
 * A narrated clip's tracks (CR-178 section 2): exactly one VP9 video track and exactly one Opus
 * audio track, mono or stereo, at 48 kHz. SPEC-Q-1260: WebM only, with no MP4 second source.
 */
export const CLIP_VIDEO_CODEC = 'V_VP9';
export const CLIP_AUDIO_CODEC = 'A_OPUS';
export const CLIP_SAMPLE_RATE = 48_000;

/**
 * Problems with a clip: not WebM, not one VP9 video and one Opus audio track (mono or stereo,
 * 48 kHz), another track, or no duration.
 */
export function clipProblems(file: string, info: WebmInfo | { error: string }): string[] {
  if ('error' in info) return [`${file}: not a WebM file: ${info.error}`];
  const problems: string[] = [];
  if (info.docType !== 'webm') {
    problems.push(`${file}: not a WebM file: document type "${info.docType}"`);
  }
  const video = info.tracks.filter((t) => t.type === 1);
  const audio = info.tracks.filter((t) => t.type === 2);
  if (video.length !== 1) {
    problems.push(`${file}: has ${video.length} video tracks; a clip has exactly one (VP9)`);
  }
  if (audio.length !== 1) {
    problems.push(`${file}: has ${audio.length} audio tracks; a clip has exactly one (Opus)`);
  }
  for (const track of video) {
    if (track.codec !== CLIP_VIDEO_CODEC) {
      problems.push(`${file}: video codec ${track.codec || '(none)'} is not VP9`);
    }
  }
  for (const track of audio) {
    if (track.codec !== CLIP_AUDIO_CODEC) {
      problems.push(`${file}: audio codec ${track.codec || '(none)'} is not Opus`);
    }
    if (track.channels !== undefined && track.channels !== 1 && track.channels !== 2) {
      problems.push(`${file}: audio has ${track.channels} channels; mono or stereo only`);
    }
    if (track.sampleRate !== CLIP_SAMPLE_RATE) {
      problems.push(`${file}: audio sample rate ${track.sampleRate ?? 'unknown'} is not 48 kHz`);
    }
  }
  for (const track of info.tracks.filter((t) => t.type !== 1 && t.type !== 2)) {
    problems.push(
      `${file}: has a track of type ${track.type}; a clip holds one video and one audio track`,
    );
  }
  if (info.durationMs === undefined) problems.push(`${file}: duration unknown`);
  return problems;
}

/**
 * Tags an encoder writes by default (WP-1002 AC7): the encoder's name and each track's duration.
 * Anything else, such as a title or a comment, was added after recording.
 */
export const CLIP_DEFAULT_TAGS = ['ENCODER', 'DURATION'];

/** A value that names a file, a folder or an address: a slash, a backslash or an at sign. */
const PATH_LIKE = /[\\/@]/;

/** Metadata a landing clip must not carry: a title, a tag beyond the defaults, a path. */
export function clipMetadataProblems(file: string, info: WebmInfo | { error: string }): string[] {
  if ('error' in info) return [];
  const problems: string[] = [];
  if (info.title !== undefined) {
    problems.push(`${file}: has a title ("${info.title}"); clips carry only the encoder defaults`);
  }
  const tags = info.tags ?? [];
  for (const tag of tags) {
    if (!CLIP_DEFAULT_TAGS.includes(tag.name.toUpperCase())) {
      problems.push(`${file}: has a ${tag.name} tag; clips carry only the encoder defaults`);
    }
  }
  for (const value of [...(info.apps ?? []), ...tags.map((t) => t.value)]) {
    if (PATH_LIKE.test(value)) {
      problems.push(`${file}: metadata "${value}" looks like a path or an address`);
    }
  }
  return problems;
}
