import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  type ClipCaptions,
  READING,
  readingMs,
} from '../../../tools/docs-site/src/landing/captions.ts';
import {
  CAMERA,
  cameraPlan,
  FOCUS,
  FULL_FRAME,
  type LineRecord,
  recordProblems,
  transformFor,
} from '../e2e/landing/camera.ts';
import { captionSteps, loadCaptions } from '../e2e/landing/captions.ts';
import { captionProblems } from '../e2e/landing/checks.ts';
import {
  FFMPEG_INSTALL,
  ffmpegMissing,
  ffmpegVersion,
  videoPassArgs,
} from '../e2e/landing/encode.ts';
import {
  assDocument,
  assTime,
  captionCues,
  OVERLAY,
  overlayProblems,
  type TimedCaption,
} from '../e2e/landing/overlay.ts';
import { lengthProblems, PACING, waitAfterAction } from '../e2e/landing/pacing.ts';
import { CLIPS, SCRIPTED_STEPS, VIEWPORT } from '../e2e/landing/shot-list.ts';

// WP-1006: the pure parts of the captioned capture (apps/web/e2e/landing): the captions as the
// clip list's source, the camera plan and its limits, reading-pace timing, the burned-in caption
// overlay, and the FFmpeg check and arguments. The capture itself runs locally through
// `pnpm landing:clips`.

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const captionsOf = (id: string) => loadCaptions(id).captions;
const sample: ClipCaptions = {
  clip: 'build-route',
  lines: [
    { step: 'a', text: 'One.', focus: 'routes-header' },
    { step: 'b', text: 'Two.', focus: 'routes-header' },
    { step: 'c', text: 'Three.', focus: 'route-form-head' },
    { step: 'd', text: 'Four.', focus: FULL_FRAME },
  ],
};

describe('WP-1006 deliverable 3 and 4: the captions are the clip list', () => {
  it('REQ-WEB-020 WP-1006 AC4 every clip has its captions, and each scripted step a line, in order', () => {
    const all = new Map(CLIPS.map((clip) => [clip.id, captionsOf(clip.id)]));
    expect(captionProblems(CLIPS, all, SCRIPTED_STEPS)).toEqual([]);
    for (const clip of CLIPS) {
      expect(clip.steps).toEqual(captionSteps(clip.id));
      const lines = captionsOf(clip.id).lines;
      expect(lines.length, clip.id).toBeGreaterThanOrEqual(4);
      expect(lines.length, clip.id).toBeLessThanOrEqual(8);
      expect(clip.viewport).toEqual(VIEWPORT);
    }
  });

  it('REQ-WEB-020 WP-1006 AC4 an uncaptioned step, an unscripted line or another order fails', () => {
    const [first] = CLIPS;
    if (first === undefined) throw new Error('no clip');
    const captions = captionsOf(first.id);
    const steps = SCRIPTED_STEPS[first.id] ?? [];
    expect(captionProblems([first], new Map(), { [first.id]: steps })).toEqual([
      `clip ${first.id}: no captions file captions/${first.id}.yaml`,
    ]);
    const map = new Map([[first.id, captions]]);
    expect(captionProblems([first], map, { [first.id]: [...steps, 'extra'] })).toEqual([
      `clip ${first.id}: the scripted step extra has no caption line`,
    ]);
    expect(captionProblems([first], map, { [first.id]: steps.slice(1) })).toEqual([
      `clip ${first.id}: the caption line ${steps[0]} has no scripted step`,
    ]);
    expect(captionProblems([first], map, { [first.id]: [...steps].reverse() })).toEqual([
      `clip ${first.id}: the caption lines are not in the scripted steps' order`,
    ]);
    expect(() => loadCaptions('no-such-clip')).toThrow(/no-such-clip\.yaml/);
  });

  it('REQ-WEB-021 WP-1006 AC4 no caption line holds a planning id', () => {
    for (const clip of CLIPS) {
      for (const line of captionsOf(clip.id).lines) {
        expect(line.text).not.toMatch(/\b(?:WP-\d{3,4}[a-z]?|Q-\d+|CR-\d+)\b/);
      }
    }
  });
});

describe('WP-1006 AC7 the camera (CR-178 section 7)', () => {
  it('REQ-WEB-020 WP-1006 AC7 each line of each clip has a region whose text is at least 16 px at its scale', () => {
    for (const clip of CLIPS) {
      const captions = captionsOf(clip.id);
      const plan = cameraPlan(captions);
      expect(plan.problems, clip.id).toEqual([]);
      expect(plan.shots.map((s) => s.step)).toEqual(captions.lines.map((l) => l.step));
      for (const line of captions.lines) {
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
      expect(captions.lines.at(-1)?.focus, clip.id).toBe(FULL_FRAME);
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
      cameraPlan({ ...sample, lines: [{ step: 'x', text: 'X.', focus: 'nowhere' }] }).problems,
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

describe('WP-1006 deliverable 4: pacing at reading speed (Q-1273)', () => {
  it('REQ-WEB-020 WP-1006 Q-1273 a line needs 15 characters a second, at least 2 and at most 8 seconds', () => {
    expect(READING).toEqual({ charsPerSecond: 15, minMs: 2_000, maxMs: 8_000 });
    expect(readingMs('x'.repeat(60))).toBe(4_000);
    expect(readingMs('Short.')).toBe(2_000);
    expect(readingMs('x'.repeat(300))).toBe(8_000);
    expect(readingMs('  two   spaces  ')).toBe(2_000);
  });

  it('REQ-WEB-020 WP-1006 the next line waits for both the action and the reading time, then the pause', () => {
    expect(waitAfterAction({ readMs: 6000, actionMs: 2000, pauseMs: 400, moves: false })).toBe(
      4400,
    );
    expect(waitAfterAction({ readMs: 3000, actionMs: 5000, pauseMs: 400, moves: false })).toBe(400);
    // A line with a camera move lasts at least the move and its 1.5 s hold.
    expect(waitAfterAction({ readMs: 1200, actionMs: 0, pauseMs: 0, moves: true })).toBe(
      CAMERA.moveMs + CAMERA.holdMs,
    );
    expect(CAMERA.moveMs).toBeGreaterThanOrEqual(CAMERA.minMoveMs);
    expect(CAMERA.moveMs).toBeLessThanOrEqual(CAMERA.maxMoveMs);
    expect(PACING.closeMs).toBeGreaterThanOrEqual(CAMERA.moveMs + CAMERA.holdMs);
  });

  it('REQ-WEB-020 WP-1006 AC1 Q-1273 a clip outside 30 to 90 seconds fails', () => {
    expect(lengthProblems('c', 60_000)).toEqual([]);
    expect(lengthProblems('c', 30_000)).toEqual([]);
    expect(lengthProblems('c', 29_000)).toEqual([
      'clip c: 29.0 s is outside 30 to 90 s; adjust its captions',
    ]);
    expect(lengthProblems('c', 90_000)).toHaveLength(1);
  });
});

describe('WP-1006 deliverable 5: the burned-in captions (Q-1273)', () => {
  const lines: TimedCaption[] = [
    {
      step: 'a',
      text: 'And what Spur delivered? Forty. It did what the file said.',
      startMs: 1_500,
    },
    { step: 'b', text: 'Search for them by name.', startMs: 9_000 },
  ];

  it('REQ-WEB-020 WP-1006 Q-1273 each line shows from its start to the next, a sentence at a time', () => {
    const cues = captionCues(lines, 14_000);
    expect(cues.map((c) => c.rows.join(' '))).toEqual([
      'And what Spur delivered?',
      'Forty.',
      'It did what the file said.',
      'Search for them by name.',
    ]);
    expect(cues[0]?.startMs).toBe(1_500);
    expect(cues[2]?.endMs).toBe(9_000);
    expect(cues[3]).toMatchObject({ startMs: 9_000, endMs: 14_000 });
    // Each sentence gets its length plus a second of reading: the one-word sentence still stays.
    expect((cues[1]?.endMs ?? 0) - (cues[1]?.startMs ?? 0)).toBeGreaterThan(1_500);
    expect(overlayProblems('c', lines, cues, 14_000)).toEqual([]);
  });

  it('REQ-WEB-020 WP-1006 Q-1273 every committed line fits the box and covers its whole step', () => {
    for (const clip of CLIPS) {
      const timed = captionsOf(clip.id).lines.map((line, i) => ({
        step: line.step,
        text: line.text,
        startMs: 1_500 + i * 7_000,
      }));
      const end = 1_500 + timed.length * 7_000 + PACING.closeMs;
      const cues = captionCues(timed, end);
      expect(overlayProblems(clip.id, timed, cues, end), clip.id).toEqual([]);
      for (const cue of cues) {
        expect(cue.rows.length).toBeLessThanOrEqual(2);
        for (const row of cue.rows) expect(row.length, row).toBeLessThanOrEqual(50);
      }
    }
  });

  it('WP-1006 Q-1273 a gap, a cue that does not match the line or markup characters fail', () => {
    const cues = captionCues(lines, 14_000);
    const shifted = cues.map((c, i) => (i === 3 ? { ...c, startMs: 9_500 } : c));
    expect(overlayProblems('c', lines, shifted, 14_000)).toEqual([
      'clip c step b: the caption does not cover the step from its start to the next',
    ]);
    const changed = cues.map((c, i) => (i === 1 ? { ...c, rows: ['Four.'] } : c));
    expect(overlayProblems('c', lines, changed, 14_000)).toEqual([
      "clip c step a: the caption is not the line's text word for word",
    ]);
    const long = [{ step: 'x', text: `${'word '.repeat(30).trim()}.`, startMs: 0 }];
    expect(overlayProblems('c', long, captionCues(long, 5_000), 5_000)).toEqual([
      expect.stringContaining('is over two rows of 50 characters'),
    ]);
    const markup = [{ step: 'y', text: 'A {b} c.', startMs: 0 }];
    expect(overlayProblems('c', markup, captionCues(markup, 5_000), 5_000)).toContain(
      'clip c step y: braces and backslashes are not allowed',
    );
  });

  it('REQ-WEB-020 WP-1006 Q-1273 the subtitle file draws an opaque lower-third box at the frame size', () => {
    expect(assTime(0)).toBe('0:00:00.00');
    expect(assTime(61_234)).toBe('0:01:01.23');
    const ass = assDocument(captionCues(lines, 14_000), VIEWPORT);
    expect(ass).toContain(`PlayResX: ${VIEWPORT.width}`);
    expect(ass).toContain(`PlayResY: ${VIEWPORT.height}`);
    // No automatic wrapping: the rows are ours. BorderStyle 3 is the opaque box; alignment 2 is
    // bottom centre.
    expect(ass).toContain('WrapStyle: 2');
    expect(ass).toContain(
      `Style: Caption,DejaVu Sans,38,&H00FFFFFF,&H00FFFFFF,&H00141414,&H00141414,0,0,0,0,100,100,0,0,3,12,0,2,80,80,44,1`,
    );
    expect(ass).toContain(
      'Dialogue: 0,0:00:09.00,0:00:14.00,Caption,,0,0,0,,Search for them by name.',
    );
    // White on #141414 is about 18:1, far above WCAG's 4.5:1, over either theme.
    expect(OVERLAY.box).toBe('&H00141414');
    const twoRows = captionCues(
      [
        {
          step: 'z',
          text: 'Read nodes pull fields from the input; target nodes fill in the output.',
          startMs: 0,
        },
      ],
      4_000,
    );
    expect(assDocument(twoRows, VIEWPORT)).toContain(
      'Read nodes pull fields from the input;\\Ntarget nodes fill in the output.',
    );
  });
});

describe('WP-1006 deliverable 5: FFmpeg (Q-1257)', () => {
  it('REQ-WEB-020 WP-1006 AC6 Q-1257 with no ffmpeg on PATH the script fails before capture with the install command', () => {
    expect(ffmpegMissing({ PATH: '' })).toBe(
      `no ffmpeg on PATH; the clips are encoded, with their captions burned in, by the system FFmpeg: install it with ${FFMPEG_INSTALL} and rerun`,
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

  it('REQ-WEB-020 WP-1006 AC1 Q-1273 VP9 two-pass with the captions burned in, no audio and no metadata', () => {
    const first = videoPassArgs('raw.webm', 'clip.webm', 1, 'log', 61_234, '/tmp/w/captions.ass');
    expect(first).toEqual(
      expect.arrayContaining([
        '-c:v',
        'libvpx-vp9',
        '-pass',
        '1',
        '-an',
        '-vf',
        'ass=/tmp/w/captions.ass',
      ]),
    );
    expect(first.slice(-3)).toEqual(['-f', 'null', '/dev/null']);
    expect(first).toContain('61.234');
    const second = videoPassArgs('raw.webm', 'clip.webm', 2, 'log', 61_234, '/tmp/w/captions.ass');
    expect(second.at(-1)).toBe('clip.webm');
    expect(second).toEqual(expect.arrayContaining(['-an', '-map_metadata', '-1', '-vf']));
    expect(second).not.toContain('libopus');
    expect(() => videoPassArgs('r', 'c', 2, 'l', 1, '/tmp/a:b/c.ass')).toThrow(
      /unsafe captions path/,
    );
  });
});
