import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { Narration } from '../../../tools/docs-site/src/landing/narration.ts';
import {
  CAMERA,
  cameraPlan,
  FOCUS,
  FULL_FRAME,
  type LineRecord,
  recordProblems,
  transformFor,
} from '../e2e/landing/camera.ts';
import { narrationProblems } from '../e2e/landing/checks.ts';
import {
  ENCODING,
  FFMPEG_INSTALL,
  ffmpegMissing,
  ffmpegVersion,
  loudnessCheckArgs,
  loudnessMeasureArgs,
  loudnessProblems,
  muxArgs,
  parseEbur128,
  parseLoudnorm,
  videoPassArgs,
  voiceEncodeArgs,
} from '../e2e/landing/encode.ts';
import { loadNarration, narrationSteps } from '../e2e/landing/narration.ts';
import { lengthProblems, PACING, voiceTrack, waitAfterAction } from '../e2e/landing/pacing.ts';
import { CLIPS, SCRIPTED_STEPS, VIEWPORT } from '../e2e/landing/shot-list.ts';

// WP-1006: the pure parts of the narrated capture (apps/web/e2e/landing): the narration as the
// clip list's source, the camera plan and its limits, pacing, the voice track, and the FFmpeg
// check and arguments. The capture itself runs locally through `pnpm landing:clips`.

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const narrationOf = (id: string) => loadNarration(id).narration;
const sample: Narration = {
  clip: 'build-route',
  voice: 'kokoro/af_heart',
  lines: [
    { step: 'a', say: 'One.', focus: 'routes-header' },
    { step: 'b', say: 'Two.', focus: 'routes-header' },
    { step: 'c', say: 'Three.', focus: 'route-form-head' },
    { step: 'd', say: 'Four.', focus: FULL_FRAME },
  ],
};

describe('WP-1006 deliverable 3 and 4: the narration is the clip list', () => {
  it('REQ-WEB-020 WP-1006 AC4 every clip has its narration, and each scripted step a line, in order', () => {
    const narrations = new Map(CLIPS.map((clip) => [clip.id, narrationOf(clip.id)]));
    expect(narrationProblems(CLIPS, narrations, SCRIPTED_STEPS)).toEqual([]);
    for (const clip of CLIPS) {
      expect(clip.steps).toEqual(narrationSteps(clip.id));
      const lines = narrationOf(clip.id).lines;
      expect(lines.length, clip.id).toBeGreaterThanOrEqual(4);
      expect(lines.length, clip.id).toBeLessThanOrEqual(8);
      expect(clip.viewport).toEqual(VIEWPORT);
    }
  });

  it('REQ-WEB-020 WP-1006 AC4 WCAG 1.2.5 a silent step, an unscripted line or another order fails', () => {
    const [first] = CLIPS;
    if (first === undefined) throw new Error('no clip');
    const narration = narrationOf(first.id);
    const steps = SCRIPTED_STEPS[first.id] ?? [];
    expect(narrationProblems([first], new Map(), { [first.id]: steps })).toEqual([
      `clip ${first.id}: no narration file narration/${first.id}.yaml`,
    ]);
    const map = new Map([[first.id, narration]]);
    expect(narrationProblems([first], map, { [first.id]: [...steps, 'extra'] })).toEqual([
      `clip ${first.id}: the scripted step extra has no narration line`,
    ]);
    expect(narrationProblems([first], map, { [first.id]: steps.slice(1) })).toEqual([
      `clip ${first.id}: the narration line ${steps[0]} has no scripted step`,
    ]);
    expect(narrationProblems([first], map, { [first.id]: [...steps].reverse() })).toEqual([
      `clip ${first.id}: the narration lines are not in the scripted steps' order`,
    ]);
    expect(() => loadNarration('no-such-clip')).toThrow(/no-such-clip\.yaml/);
  });

  it('REQ-WEB-021 WP-1006 AC4 no narration line holds a planning id', () => {
    for (const clip of CLIPS) {
      for (const line of narrationOf(clip.id).lines) {
        expect(line.say).not.toMatch(/\b(?:WP-\d{3,4}[a-z]?|Q-\d+|CR-\d+)\b/);
      }
    }
  });
});

describe('WP-1006 AC7 the camera (CR-178 section 7)', () => {
  it('REQ-WEB-020 WP-1006 AC7 each line of each clip has a region whose text is at least 16 px at its scale', () => {
    for (const clip of CLIPS) {
      const narration = narrationOf(clip.id);
      const plan = cameraPlan(narration);
      expect(plan.problems, clip.id).toEqual([]);
      expect(plan.shots.map((s) => s.step)).toEqual(narration.lines.map((l) => l.step));
      for (const line of narration.lines) {
        const region = FOCUS[clip.id]?.[line.focus];
        expect(region, `${clip.id} ${line.focus}`).toBeDefined();
        if (region === undefined) continue;
        expect(region.scale).toBeGreaterThanOrEqual(1);
        expect(region.scale).toBeLessThanOrEqual(2);
        expect(region.scale * region.textPx, `${clip.id} ${line.focus}`).toBeGreaterThanOrEqual(
          CAMERA.minTextPx,
        );
      }
      // Each clip closes on the full screen.
      expect(narration.lines.at(-1)?.focus, clip.id).toBe(FULL_FRAME);
    }
  });

  it('WP-1006 AC7 a missing region, a scale outside 1 to 2 or text under 16 px fails the plan', () => {
    const regions = {
      [FULL_FRAME]: { scale: 1, textPx: 24 },
      'routes-header': { selector: 'main', scale: 2.5, textPx: 14 },
      'route-form-head': { selector: 'form', scale: 1.1, textPx: 14 },
    };
    expect(cameraPlan(sample, regions).problems).toEqual([
      'clip build-route step a: scale 2.5 is outside 1 to 2',
      'clip build-route step b: scale 2.5 is outside 1 to 2',
      'clip build-route step c: its text shows at 15.4 px; at least 16 px',
    ]);
    expect(
      cameraPlan({ ...sample, lines: [{ step: 'x', say: 'X.', focus: 'nowhere' }] }).problems,
    ).toEqual(['clip build-route step x: no focus region nowhere']);
    expect(cameraPlan({ ...sample, clip: 'unknown' }).problems).toEqual([
      'clip unknown: no focus regions',
    ]);
    expect(cameraPlan(sample, { 'routes-header': { scale: 1.2, textPx: 14 } }).problems).toEqual(
      expect.arrayContaining([
        'clip build-route: no full-frame region "screen" at scale 1',
        'clip build-route step a: the region routes-header has no selector',
      ]),
    );
  });

  it('WP-1006 AC7 the camera moves at most once per line, only when the region changes, from the full screen', () => {
    const plan = cameraPlan(sample);
    expect(plan.shots.map((s) => s.moves)).toEqual([true, false, true, true]);
  });

  it('WP-1006 AC7 the recorded lines fail on a region not found, a bad scale or two moves', () => {
    const line = (over: Partial<LineRecord>): LineRecord => ({
      step: 's',
      focus: 'routes-header',
      scale: 1.3,
      region: { x: 0, y: 0, width: 10, height: 10 },
      moves: 1,
      startMs: 0,
      durationMs: 1000,
      ...over,
    });
    expect(
      recordProblems('c', [line({}), line({ focus: FULL_FRAME, scale: 1, moves: 0 })]),
    ).toEqual([]);
    const { region: _region, ...noRegion } = line({});
    expect(recordProblems('c', [noRegion, line({ scale: 0.5 }), line({ moves: 2 })])).toEqual([
      'clip c step s: the focus region routes-header was not found on screen',
      'clip c step s: scale 0.5 is outside 1 to 2',
      'clip c step s: 2 camera moves in one line; at most one',
    ]);
  });

  it('WP-1006 AC7 the transform centres the region and keeps the zoomed view on the page', () => {
    const frame = { width: 1280, height: 800 };
    // A box in the middle: centred exactly.
    const middle = transformFor({ x: 540, y: 300, width: 200, height: 200 }, 2, frame);
    expect(middle).toEqual({ tx: -640, ty: -400, scale: 2 });
    expect(2 * 640 + middle.tx).toBe(640);
    // A box in the top left corner: clamped so no space outside the page shows.
    expect(transformFor({ x: 0, y: 0, width: 10, height: 10 }, 1.5, frame)).toEqual({
      tx: 0,
      ty: 0,
      scale: 1.5,
    });
    // Bottom right, scrolled: the zoomed view ends at the frame's edge.
    const corner = transformFor({ x: 1270, y: 1790, width: 10, height: 10 }, 2, frame, {
      x: 0,
      y: 1000,
    });
    expect(corner.tx).toBe(-1280);
    expect(2 * 1800 + corner.ty - 1000).toBe(800);
    expect(transformFor({ x: 1, y: 2, width: 3, height: 4 }, 1, frame)).toEqual({
      tx: 0,
      ty: 0,
      scale: 1,
    });
  });
});

describe('WP-1006 deliverable 4 and 5: pacing and the voice track', () => {
  it('REQ-WEB-020 WP-1006 the next line waits for both the action and the audio, then the pause', () => {
    expect(waitAfterAction({ audioMs: 6000, actionMs: 2000, pauseMs: 400, moves: false })).toBe(
      4400,
    );
    expect(waitAfterAction({ audioMs: 3000, actionMs: 5000, pauseMs: 400, moves: false })).toBe(
      400,
    );
    // A line with a camera move lasts at least the move and its 1.5 s hold.
    expect(waitAfterAction({ audioMs: 1200, actionMs: 0, pauseMs: 0, moves: true })).toBe(
      CAMERA.moveMs + CAMERA.holdMs,
    );
    // And every line at least a second, the shortest caption cue.
    expect(waitAfterAction({ audioMs: 300, actionMs: 0, pauseMs: 0, moves: false })).toBe(1000);
    expect(CAMERA.moveMs).toBeGreaterThanOrEqual(CAMERA.minMoveMs);
    expect(CAMERA.moveMs).toBeLessThanOrEqual(CAMERA.maxMoveMs);
    expect(PACING.closeMs).toBeGreaterThanOrEqual(CAMERA.moveMs + CAMERA.holdMs);
  });

  it('WP-1006 the voice track places each line at its measured offset and refuses an overlap', () => {
    const one = Float32Array.from([0.5, 0.5]);
    const track = voiceTrack(
      [
        { step: 'a', startMs: 0, pcm: one },
        { step: 'b', startMs: 1, pcm: one },
      ],
      3,
      2000,
    );
    expect([...track]).toEqual([0.5, 0.5, 0.5, 0.5, 0, 0]);
    expect(() =>
      voiceTrack(
        [
          { step: 'a', startMs: 0, pcm: Float32Array.from([1, 1, 1]) },
          { step: 'b', startMs: 1, pcm: one },
        ],
        5,
        1000 * 2,
      ),
    ).toThrow('step b starts before the line before it ends');
    expect(() => voiceTrack([{ step: 'a', startMs: 2, pcm: one }], 2, 1000)).toThrow(
      'step a runs past the end of the clip',
    );
  });

  it('REQ-WEB-020 WP-1006 AC1 a clip outside 45 to 90 seconds fails', () => {
    expect(lengthProblems('c', 60_000)).toEqual([]);
    expect(lengthProblems('c', 44_000)).toEqual([
      'clip c: 44.0 s is outside 45 to 90 s; adjust its narration',
    ]);
    expect(lengthProblems('c', 90_000)).toHaveLength(1);
  });
});

describe('WP-1006 deliverable 5: FFmpeg (Q-1257)', () => {
  it('REQ-WEB-020 WP-1006 AC6 Q-1257 with no ffmpeg on PATH the script fails before capture with the install command', () => {
    expect(ffmpegMissing({ PATH: '' })).toBe(
      `no ffmpeg on PATH; the clips are encoded and mixed with the system FFmpeg: install it with ${FFMPEG_INSTALL} and rerun`,
    );
    expect(ffmpegMissing({})).toMatch(/sudo apt install ffmpeg/);
    const dir = mkdtempSync(join(tmpdir(), 'spur-ffmpeg-'));
    temps.push(dir);
    writeFileSync(join(dir, 'ffmpeg'), '#!/bin/sh\n');
    chmodSync(join(dir, 'ffmpeg'), 0o755);
    expect(ffmpegMissing({ PATH: `/nonexistent:${dir}` })).toBeUndefined();
  });

  it('WP-1006 AC6 the manifest records the FFmpeg version line without the copyright', () => {
    expect(
      ffmpegVersion(
        'ffmpeg version 6.1.1-3ubuntu5 Copyright (c) 2000-2023 the FFmpeg developers\nbuilt with gcc',
      ),
    ).toBe('ffmpeg version 6.1.1-3ubuntu5');
    expect(() => ffmpegVersion('not ffmpeg')).toThrow(/printed no version/);
  });

  it('REQ-WEB-020 WP-1006 AC1 VP9 two-pass, Opus mono 48 kHz at -16 LUFS, and no metadata', () => {
    const first = videoPassArgs('raw.webm', 'video.webm', 1, 'log', 61_234);
    expect(first).toEqual(expect.arrayContaining(['-c:v', 'libvpx-vp9', '-pass', '1', '-an']));
    expect(first.slice(-3)).toEqual(['-f', 'null', '/dev/null']);
    expect(first).toContain('61.234');
    const second = videoPassArgs('raw.webm', 'video.webm', 2, 'log', 61_234);
    expect(second.at(-1)).toBe('video.webm');
    expect(second).toEqual(expect.arrayContaining(['-map_metadata', '-1']));
    expect(loudnessMeasureArgs('v.wav').join(' ')).toContain(
      'loudnorm=I=-16:TP=-2:LRA=11:print_format=json',
    );
    const measured = parseLoudnorm(
      'noise\n[Parsed_loudnorm_0 @ 0x1]\n{\n"input_i" : "-22.5",\n"input_tp" : "-6.1",\n"input_lra" : "4.2",\n"input_thresh" : "-33.0",\n"target_offset" : "0.3"\n}\n',
    );
    expect(measured.input_i).toBe('-22.5');
    const voice = voiceEncodeArgs('v.wav', measured, 'v.ogg');
    expect(voice.join(' ')).toContain('measured_I=-22.5:measured_TP=-6.1');
    expect(voice).toEqual(
      expect.arrayContaining(['-c:a', 'libopus', '-ac', '1', '-ar', '48000', '-b:a', '40k']),
    );
    expect(muxArgs('v.webm', 'v.ogg', 'c.webm')).toEqual(
      expect.arrayContaining([
        '-c',
        'copy',
        '-map_metadata',
        '-1',
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
      ]),
    );
    expect(loudnessCheckArgs('c.webm')).toContain('ebur128=peak=true');
    expect(() => parseLoudnorm('nothing')).toThrow('loudnorm printed no measurement');
    expect(() => parseLoudnorm('{"input_i": "-1"}')).toThrow('loudnorm printed no input_tp');
    expect(ENCODING.truePeakTarget).toBeLessThan(ENCODING.truePeakLimit);
  });

  it('REQ-WEB-020 WP-1006 AC1 the clip loudness is within 1 LU of -16 LUFS with a true peak under -1.5 dBTP', () => {
    const summary =
      '[Parsed_ebur128_0] Summary:\n\n  Integrated loudness:\n    I:         -16.3 LUFS\n    Threshold: -26.5 LUFS\n\n  True peak:\n    Peak:       -2.4 dBFS\n';
    const measured = parseEbur128(summary);
    expect(measured).toEqual({ loudnessLufs: -16.3, truePeakDbtp: -2.4 });
    expect(loudnessProblems('c.webm', measured)).toEqual([]);
    expect(loudnessProblems('c.webm', { loudnessLufs: -18, truePeakDbtp: -1 })).toEqual([
      'c.webm: loudness -18 LUFS is not within 1 LU of -16 LUFS',
      'c.webm: true peak -1 dBTP is not under -1.5 dBTP',
    ]);
    expect(parseEbur128(summary.replace('-16.3', '-inf')).loudnessLufs).toBe(
      Number.NEGATIVE_INFINITY,
    );
    expect(() => parseEbur128('no summary')).toThrow('ebur128 printed no summary');
  });
});
