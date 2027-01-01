// WP-1006 deliverables 4 and 5: pacing and the voice track. Each step's action starts with its
// line; the next line waits for both the action and the audio, then the line's pause. A line in
// which the camera moves lasts at least the move and its hold. After the capture, the line audio
// is placed at the offsets the capture measured, into one track for FFmpeg to normalise and
// encode. Pure, and unit tested (test/landing-clips.test.ts).
import { CAMERA } from './camera.ts';

export const PACING = {
  /** The clip opens on the full screen, and holds it before the first line. */
  openMs: 1_500,
  /** After the last line the camera returns to the full screen and holds it. */
  closeMs: CAMERA.moveMs + CAMERA.holdMs,
  /** A caption cue lasts at least a second, so a line's slot does too. */
  minLineMs: 1_000,
  /** The narrated clip's target length (CR-178 section 1). */
  minClipMs: 45_000,
  maxClipMs: 90_000,
} as const;

/** How long the capture waits before the next line starts, once this line's action is done. */
export function waitAfterAction(input: {
  audioMs: number;
  actionMs: number;
  pauseMs: number;
  moves: boolean;
}): number {
  const slot = Math.max(
    input.audioMs,
    input.moves ? CAMERA.moveMs + CAMERA.holdMs : 0,
    PACING.minLineMs,
  );
  return Math.max(0, slot - input.actionMs) + input.pauseMs;
}

export interface PlacedLine {
  step: string;
  startMs: number;
  pcm: Float32Array;
}

/**
 * The voice track: each line's samples at its offset, silence between. Fails when two lines
 * overlap or a line runs past the clip, since that would put the voice out of step with the
 * picture.
 */
export function voiceTrack(
  lines: readonly PlacedLine[],
  totalMs: number,
  rate: number,
): Float32Array {
  const track = new Float32Array(Math.ceil((totalMs / 1000) * rate));
  let end = 0;
  for (const line of lines) {
    const start = Math.round((line.startMs / 1000) * rate);
    if (start < end) throw new Error(`step ${line.step} starts before the line before it ends`);
    if (start + line.pcm.length > track.length) {
      throw new Error(`step ${line.step} runs past the end of the clip`);
    }
    track.set(line.pcm, start);
    end = start + line.pcm.length;
  }
  return track;
}

/** Problems with a clip's measured length: CR-178's target of 45 to 90 seconds. */
export function lengthProblems(clip: string, durationMs: number): string[] {
  if (durationMs < PACING.minClipMs || durationMs >= PACING.maxClipMs) {
    return [
      `clip ${clip}: ${(durationMs / 1000).toFixed(1)} s is outside 45 to 90 s; adjust its narration`,
    ];
  }
  return [];
}
