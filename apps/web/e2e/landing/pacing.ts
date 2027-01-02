// WP-1006 deliverable 4: pacing. Each step's action starts with its line; the next line waits for
// both the action and the line's reading time (SPEC-Q-1273), then the line's pause. A line in which
// the camera moves lasts at least the move and its hold. Pure, and unit tested
// (test/landing-clips.test.ts).
import { CAMERA } from './camera.ts';

export const PACING = {
  /** The clip opens on the full screen, and holds it before the first line. */
  openMs: 1_500,
  /** After the last line the camera returns to the full screen and holds it. */
  closeMs: CAMERA.moveMs + CAMERA.holdMs,
  /** The walkthrough's length: 30 to 90 seconds (CR-178 section 1 as Q-1273 amended it). */
  minClipMs: 30_000,
  maxClipMs: 90_000,
} as const;

/** How long the capture waits before the next line starts, once this line's action is done. */
export function waitAfterAction(input: {
  readMs: number;
  actionMs: number;
  pauseMs: number;
  moves: boolean;
}): number {
  const slot = Math.max(input.readMs, input.moves ? CAMERA.moveMs + CAMERA.holdMs : 0);
  return Math.max(0, slot - input.actionMs) + input.pauseMs;
}

/** Problems with a clip's measured length: 30 to 90 seconds (SPEC-Q-1273). */
export function lengthProblems(clip: string, durationMs: number): string[] {
  if (durationMs < PACING.minClipMs || durationMs >= PACING.maxClipMs) {
    return [
      `clip ${clip}: ${(durationMs / 1000).toFixed(1)} s is outside 30 to 90 s; adjust its captions`,
    ];
  }
  return [];
}
