// WP-921 drag to reorder steps, the pure part (REQ-WEB-022, REQ-WEB-007): the drop places and
// "Move to" choices of a step come from the graph library's moveTargets, a node or row maps to
// the place it stands for, the status line messages, the new shortcut, and the guide's keyboard
// table (AC8).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  isEditFailure,
  isParseFailure,
  listSteps,
  type MappingGraph,
  moveStep,
  moveTargets,
} from '@spur/mapping-graph';
import { parseMapping } from '@spur/mapping-graph/parse';
import { describe, expect, it } from 'vitest';
import { graphToCanvas } from '../src/lib/mappings/canvas';
import { commandFor, SHORTCUTS } from '../src/lib/mappings/canvas-a11y';
import {
  blockedMessage,
  cancelMessage,
  missedMessage,
  movedMessage,
  overMessage,
  parseAt,
  refusedMessage,
  startMessage,
  stepMoves,
  targetIndex,
} from '../src/lib/mappings/canvas-moves';
import { SECTION_10_SAMPLE, sampleMapping } from './fixtures/section-10-sample';

const graphOf = (source: string): MappingGraph => {
  const g = parseMapping(source);
  if (isParseFailure(g)) throw new Error(g.reason);
  return g;
};
const graph = graphOf(SECTION_10_SAMPLE);
const canvas = graphToCanvas(graph);

describe('WP-921 deliverable 1 the drop places come from moveTargets', () => {
  it('WP-921 AC2 REQ-WEB-022 every step of the section 10 example: choices are the allowed set, refusals keep the reason', () => {
    for (const { at, number } of listSteps(graph)) {
      const targets = moveTargets(graph, at);
      const moves = stepMoves(graph, canvas, at);
      expect(moves.number).toBe(number);
      expect(moves.choices.map((c) => c.to)).toEqual(targets.allowed);
      expect([...moves.refused]).toEqual(targets.refused.map((r) => [r.to, r.reason]));
      expect(moves.blocked === undefined).toBe(targets.allowed.length > 0);
    }
  });

  it('WP-921 deliverable 4 a choice says where the step lands: before the step it passes going up, after it going down', () => {
    // Step 3, ctx.setBusinessRef(po), may go below the header write (step 4).
    const moves = stepMoves(graph, canvas, [2]);
    expect(moves.choices).toEqual([{ to: 3, label: "After step 4: out.set('header', { …" }]);
    // Step 4 may go above the business reference.
    expect(stepMoves(graph, canvas, [3]).choices).toEqual([
      { to: 2, label: 'Before step 3: ctx.setBusinessRef(po);' },
    ]);
  });

  it('WP-921 AC3 a step with no place says why: the return, and moves off for scripts with code', () => {
    const ret = stepMoves(graph, canvas, [5]);
    expect(ret.choices).toEqual([]);
    expect(ret.blocked).toBe('A return or continue step does not move');
    const off = graphOf(sampleMapping('csv-orders-to-edifact'));
    const offCanvas = graphToCanvas(off);
    expect(offCanvas.movesOff).toBeDefined();
    expect(stepMoves(off, offCanvas, [0]).blocked).toBe(offCanvas.movesOff);
    // The only step of a body has nowhere to go.
    const single = graphOf(
      SECTION_10_SAMPLE.replace(/ {6}const lin[\s\S]*?\n {6}\}\);\n/, "      ctx.log.info('x');\n"),
    );
    const loop = listSteps(single).find((s) => s.step.kind === 'loop')?.at as number[];
    expect(stepMoves(single, graphToCanvas(single), [...loop, 0]).blocked).toBe(
      'It is the only step here',
    );
    expect(stepMoves(graph, canvas, [99]).blocked).toBe('There is no step there');
  });

  it('WP-921 AC3 with several refusals the nearest place gives the reason', () => {
    let checked = 0;
    for (const source of [SECTION_10_SAMPLE, sampleMapping('orders-skip-and-fail')]) {
      const g = graphOf(source);
      const c = graphToCanvas(g);
      for (const { at } of listSteps(g)) {
        const { allowed, refused } = moveTargets(g, at);
        if (allowed.length > 0 || refused.length < 2) continue;
        const from = at.at(-1) as number;
        const nearest = refused.reduce((a, b) =>
          Math.abs(b.to - from) < Math.abs(a.to - from) ? b : a,
        );
        expect(stepMoves(g, c, at).blocked).toBe(nearest.reason);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(0);
  });
});

describe("WP-921 deliverable 2 and 3 a node or row stands for a place in the dragged step's body", () => {
  it('WP-921 AC2 only steps of the same body are places; their index is the place', () => {
    expect(targetIndex([2], [4])).toBe(4);
    expect(targetIndex([2], [2])).toBe(2);
    expect(targetIndex([2], [4, 1])).toBeNull();
    expect(targetIndex([4, 1], [4, 3])).toBe(3);
    expect(targetIndex([4, 1], [3])).toBeNull();
    expect(targetIndex([4, 1], [5, 3])).toBeNull();
  });

  it('WP-921 a data-drop-at value parses back to a step path', () => {
    expect(parseAt('4.1')).toEqual([4, 1]);
    expect(parseAt('0')).toEqual([0]);
    expect(parseAt('')).toBeNull();
    expect(parseAt(null)).toBeNull();
    expect(parseAt('a.1')).toBeNull();
  });
});

describe('WP-921 deliverable 5 the status line messages', () => {
  it('WP-921 AC5 REQ-WEB-007 start, target, result, refusal, miss and cancel are announced', () => {
    const moves = stepMoves(graph, canvas, [3]);
    expect(startMessage(moves)).toBe('Moving step 4. 1 place allowed. Press Escape to cancel.');
    expect(startMessage({ ...moves, choices: [...moves.choices, ...moves.choices] })).toBe(
      'Moving step 4. 2 places allowed. Press Escape to cancel.',
    );
    expect(overMessage(moves, 2)).toBe(
      'Drop to move step 4 before step 3: ctx.setBusinessRef(po);.',
    );
    const refusedAt = moveTargets(graph, [3]).refused[0];
    expect(overMessage(moves, refusedAt?.to as number)).toBe(
      `Step 4 cannot go there: ${refusedAt?.reason}.`,
    );
    expect(overMessage(moves, 3)).toBe('');
    const moved = moveStep(graph, [3], 2);
    if (isEditFailure(moved)) throw new Error(moved.reason);
    expect(movedMessage(moves, moved, 2)).toBe('Moved step 4 to step 3.');
    expect(refusedMessage(moves, refusedAt?.to as number)).toBe(`Not moved: ${refusedAt?.reason}.`);
    expect(refusedMessage(moves, 3)).toBe('Not moved: the step cannot move there.');
    expect(missedMessage(moves)).toBe('Not moved: drop step 4 on a highlighted step.');
    expect(cancelMessage(moves)).toBe('Move cancelled. Step 4 stays where it was.');
    const ret = stepMoves(graph, canvas, [5]);
    expect(blockedMessage(ret)).toBe(
      'Step 10 cannot move: A return or continue step does not move.',
    );
    // A reason that ends with a full stop keeps one.
    expect(blockedMessage({ ...ret, blocked: 'Moves are off.' })).toBe(
      'Step 10 cannot move: Moves are off.',
    );
  });
});

describe('WP-921 deliverable 4 the "Move to" shortcut', () => {
  it('WP-921 AC5 T opens the "Move to" menu of the focused node\'s step, listed in SHORTCUTS', () => {
    const key = (k: string) =>
      commandFor({ key: k, altKey: false, ctrlKey: false, metaKey: false });
    expect(key('t')).toBe('moveTo');
    expect(key('T')).toBe('moveTo');
    expect(SHORTCUTS.find((s) => s.command === 'moveTo')).toEqual({
      keys: 'T',
      command: 'moveTo',
      does: 'Open the "Move to" menu of the node\'s step',
    });
  });
});

describe('WP-921 deliverable 7 the guide describes reordering', () => {
  const guide = readFileSync(resolve(process.cwd(), '../../docs/guide/mappings/visual.md'), 'utf8');

  it("WP-921 AC8 the guide's keyboard table equals SHORTCUTS", () => {
    const keyboard = guide.split('## Keyboard')[1]?.split('\n## ')[0] ?? '';
    const rows = keyboard
      .split('\n')
      .filter((l) => l.startsWith('| ') && !l.startsWith('| Keys') && !l.startsWith('| ---'))
      .map((l) =>
        l
          .slice(2, -2)
          .split(' | ')
          .map((c) => c.trim()),
      );
    expect(rows).toEqual(SHORTCUTS.map((s) => [s.keys, s.does]));
  });

  it('WP-921 AC8 the guide has a "Reordering steps" section on dragging, "Move to" and moves off', () => {
    const section = guide.split('## Reordering steps')[1]?.split('\n## ')[0] ?? '';
    for (const words of ['drag', 'step list', 'Move to', 'Escape', 'code view', 'Viewer']) {
      expect(section, words).toContain(words);
    }
  });
});
