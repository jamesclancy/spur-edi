// WP-1006 deliverable 4 and AC7 (CR-178 section 7): the clips' camera. Zoom is done during capture
// with a CSS transform on the page, so the browser redraws text at the zoomed size. Each narration
// line names a focus region, defined once per clip below; the camera eases to it when the line
// starts (at most one move per line, 500 to 900 ms, then a hold of at least 1.5 s), and the clip
// opens and closes on the full screen. The pure parts here are unit tested
// (test/landing-clips.test.ts); capture.spec.ts applies them in the browser.
import type { Narration } from '../../../../tools/docs-site/src/landing/narration.ts';
import type { Viewport } from './shot-list.ts';

export const CAMERA = {
  moveMs: 700,
  minMoveMs: 500,
  maxMoveMs: 900,
  holdMs: 1_500,
  minScale: 1,
  maxScale: 2,
  /** Any text a line refers to is at least this tall in the 1280 px frame. */
  minTextPx: 16,
} as const;

/** The region that shows the whole frame, unzoomed. */
export const FULL_FRAME = 'screen';

export interface FocusRegion {
  /** A Playwright selector for the part of the screen the line is about; none for the full frame. */
  selector?: string;
  /** The zoom while the region is shown. */
  scale: number;
  /** The CSS px size of the text the line refers to there, before zoom. */
  textPx: number;
}

const screen: FocusRegion = { scale: 1, textPx: 24 };

/**
 * Each clip's focus regions. Console body text is 14 px (CR-178 section 7), so a region whose
 * text is body text zooms to at least 1.15; node and lineage text is 12 px.
 */
export const FOCUS: Readonly<Record<string, Readonly<Record<string, FocusRegion>>>> = {
  'build-route': {
    [FULL_FRAME]: screen,
    'routes-header': { selector: 'role=button[name="New route"]', scale: 1.4, textPx: 14 },
    'route-form-head': {
      selector: '[role=dialog][data-state=open] >> role=textbox >> nth=0',
      scale: 1.35,
      textPx: 14,
    },
    'route-form-inbound': {
      selector: '[role=dialog][data-state=open] >> role=group[name="Inbound legs 1"]',
      scale: 1.2,
      textPx: 14,
    },
    'route-form-outbound': {
      selector: '[role=dialog][data-state=open] >> role=group[name="Outbound legs 1"]',
      scale: 1.2,
      textPx: 14,
    },
    'route-form-legs': { selector: '[role=dialog][data-state=open]', scale: 1.15, textPx: 14 },
  },
  'edit-mapping': {
    [FULL_FRAME]: screen,
    'mappings-list': { selector: 'main >> role=table', scale: 1.2, textPx: 14 },
    'mapping-studio-head': { selector: 'main >> h1', scale: 1.3, textPx: 24 },
    'mapping-tabs': { selector: 'role=tablist[name="Mapping views"]', scale: 1.5, textPx: 14 },
    'mapping-canvas': { selector: 'role=region[name="Mapping canvas"]', scale: 1.4, textPx: 12 },
  },
  'track-document': {
    [FULL_FRAME]: screen,
    'inbound-table': { selector: 'main >> role=table', scale: 1.2, textPx: 14 },
    'lineage-graph': { selector: '[data-testid="lineage-graph"]', scale: 1.4, textPx: 12 },
    'node-details': {
      selector: 'role=complementary[name="Node details"]',
      scale: 1.25,
      textPx: 14,
    },
  },
};

export interface CameraShot {
  step: string;
  focus: string;
  scale: number;
  /** Whether the camera moves when the line starts: the focus differs from the line before. */
  moves: boolean;
}

/**
 * The camera plan for a clip's narration: each line's region, scale and whether it moves. Any
 * problem (a missing region, a scale outside 1 to 2, text under 16 px) fails the capture.
 */
export function cameraPlan(
  narration: Narration,
  regions: Readonly<Record<string, FocusRegion>> | undefined = FOCUS[narration.clip],
): { shots: CameraShot[]; problems: string[] } {
  const problems: string[] = [];
  const shots: CameraShot[] = [];
  if (regions === undefined)
    return { shots, problems: [`clip ${narration.clip}: no focus regions`] };
  if (regions[FULL_FRAME]?.scale !== 1) {
    problems.push(`clip ${narration.clip}: no full-frame region "${FULL_FRAME}" at scale 1`);
  }
  let previous = FULL_FRAME;
  for (const line of narration.lines) {
    const where = `clip ${narration.clip} step ${line.step}`;
    const region = regions[line.focus];
    if (region === undefined) {
      problems.push(`${where}: no focus region ${line.focus}`);
      continue;
    }
    if (region.scale < CAMERA.minScale || region.scale > CAMERA.maxScale) {
      problems.push(`${where}: scale ${region.scale} is outside 1 to 2`);
    }
    if (region.scale * region.textPx < CAMERA.minTextPx) {
      problems.push(
        `${where}: its text shows at ${(region.scale * region.textPx).toFixed(1)} px; at least 16 px`,
      );
    }
    if (line.focus !== FULL_FRAME && region.selector === undefined) {
      problems.push(`${where}: the region ${line.focus} has no selector`);
    }
    shots.push({
      step: line.step,
      focus: line.focus,
      scale: region.scale,
      moves: line.focus !== previous,
    });
    previous = line.focus;
  }
  return { shots, problems };
}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * The page transform (`translate(tx, ty) scale(s)`, origin at the page's top left) that centres a
 * box, in page coordinates, in the frame at `scale`, while keeping the zoomed view inside the part
 * of the page the frame shows at `scroll`, so nothing outside the page comes into the frame.
 */
export function transformFor(
  box: Box,
  scale: number,
  frame: Viewport,
  scroll: { x: number; y: number } = { x: 0, y: 0 },
): { tx: number; ty: number; scale: number } {
  const axis = (centre: number, size: number, offset: number) => {
    const span = size / scale;
    const left = Math.min(Math.max(centre - span / 2, offset), offset + size - span);
    return offset - scale * left;
  };
  return {
    tx: axis(box.x + box.width / 2, frame.width, scroll.x),
    ty: axis(box.y + box.height / 2, frame.height, scroll.y),
    scale,
  };
}

/** What the capture recorded for one narration line (the manifest's camera evidence). */
export interface LineRecord {
  step: string;
  focus: string;
  scale: number;
  /** The region's box in page coordinates, when it is not the full frame. */
  region?: Box;
  /** Camera moves the capture made during the line. */
  moves: number;
  startMs: number;
  durationMs: number;
}

/** AC7: each recorded line has its region and a scale of 1 to 2, with at most one move. */
export function recordProblems(clip: string, lines: readonly LineRecord[]): string[] {
  return lines.flatMap((line) => {
    const where = `clip ${clip} step ${line.step}`;
    const problems: string[] = [];
    if (line.focus !== FULL_FRAME && line.region === undefined) {
      problems.push(`${where}: the focus region ${line.focus} was not found on screen`);
    }
    if (line.scale < CAMERA.minScale || line.scale > CAMERA.maxScale) {
      problems.push(`${where}: scale ${line.scale} is outside 1 to 2`);
    }
    if (line.moves > 1)
      problems.push(`${where}: ${line.moves} camera moves in one line; at most one`);
    return problems;
  });
}
