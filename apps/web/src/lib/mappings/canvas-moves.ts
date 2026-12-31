// Drag to reorder steps (WP-921, REQ-WEB-022): where a step may go, as the canvas, the step list
// and the "Move to" menu offer it, and what the status line says (REQ-WEB-007, WCAG 2.5.7). The
// places come from the graph library's moveTargets: this file holds no copy of the move rule.
// Pure data; components/mappings/use-step-drag.ts and the canvas wire it to the DOM.
import {
  listSteps,
  type MappingGraph,
  moveTargets,
  type StepPath,
  stepAt,
} from '@spur/mapping-graph';
import type { Canvas } from './canvas';

/** One place of the "Move to" menu: the index of the step's body and how it reads. */
export interface MoveChoice {
  to: number;
  /** `Before step 3: ctx.setBusinessRef(po);` going up, `After step 7: …` going down. */
  label: string;
}

/** Where the step at `at` may go, and why it may not go anywhere else. */
export interface StepMoves {
  at: StepPath;
  /** The step's number in printed order. */
  number: number;
  /** The allowed places, in body order. */
  choices: MoveChoice[];
  /** Each refused index of the body, with the library's reason. */
  refused: ReadonlyMap<number, string>;
  /** Why the step has no place at all (moves off, a return, the only step), else undefined. */
  blocked?: string;
}

const same = (a: StepPath, b: StepPath) => a.length === b.length && a.every((x, i) => x === b[i]);

/** The drop places of a step, from `moveTargets`, labelled with the steps they pass. */
export function stepMoves(graph: MappingGraph, canvas: Canvas, at: StepPath): StepMoves {
  const row = canvas.steps.find((s) => same(s.at, at));
  const from = at.at(-1) as number;
  const scope = at.slice(0, -1);
  const targets = moveTargets(graph, at);
  const choices = targets.allowed.map((to): MoveChoice => {
    const passed = canvas.steps.find((s) => same(s.at, [...scope, to]));
    const where = to < from ? 'Before' : 'After';
    return { to, label: `${where} step ${passed?.number}: ${passed?.text}` };
  });
  const refused = new Map(targets.refused.map((r) => [r.to, r.reason]));
  const moves: StepMoves = { at, number: row?.number ?? 0, choices, refused };
  if (choices.length > 0) return moves;
  // The nearest refused place is the one Up or Down would try, so its reason is the useful one.
  const nearest = [...targets.refused].sort(
    (a, b) => Math.abs(a.to - from) - Math.abs(b.to - from),
  )[0];
  const blocked =
    canvas.movesOff ??
    nearest?.reason ??
    (stepAt(graph, at) ? 'It is the only step here' : 'There is no step there');
  return { ...moves, blocked };
}

/**
 * The place a node or row of the step at `over` stands for when the step at `at` is dragged: its
 * index, when it is a step of the same body (the step's own index included), else null.
 */
export function targetIndex(at: StepPath, over: StepPath): number | null {
  if (over.length !== at.length) return null;
  const scope = at.length - 1;
  for (let i = 0; i < scope; i++) if (over[i] !== at[i]) return null;
  return over[scope] as number;
}

/** A `data-drop-at` value (`4.1`) as a step path, or null. */
export function parseAt(value: string | null | undefined): StepPath | null {
  if (!value) return null;
  const parts = value.split('.').map(Number);
  return parts.every((n) => Number.isInteger(n) && n >= 0) ? parts : null;
}

/** A reason as the end of a sentence: one full stop. */
const sentence = (reason: string) => `${reason.replace(/\.$/, '')}.`;

export const startMessage = (m: StepMoves): string =>
  `Moving step ${m.number}. ${m.choices.length} place${m.choices.length === 1 ? '' : 's'} allowed. Press Escape to cancel.`;

/** Where a drop on place `to` would land, or why it would not (empty for the step's own place). */
export function overMessage(m: StepMoves, to: number): string {
  const choice = m.choices.find((c) => c.to === to);
  if (choice) {
    return `Drop to move step ${m.number} ${choice.label.charAt(0).toLowerCase()}${choice.label.slice(1)}.`;
  }
  const reason = m.refused.get(to);
  return reason === undefined ? '' : `Step ${m.number} cannot go there: ${sentence(reason)}`;
}

/** The result: the step's number before and after the move. */
export function movedMessage(m: StepMoves, moved: MappingGraph, to: number): string {
  const now = [...m.at.slice(0, -1), to];
  const step = listSteps(moved).find((s) => same(s.at, now));
  return `Moved step ${m.number} to step ${step?.number}.`;
}

/** A drop on a refused place: the library's reason. */
export const refusedMessage = (m: StepMoves, to: number): string =>
  `Not moved: ${sentence(m.refused.get(to) ?? 'the step cannot move there')}`;

export const missedMessage = (m: StepMoves): string =>
  `Not moved: drop step ${m.number} on a highlighted step.`;

export const cancelMessage = (m: StepMoves): string =>
  `Move cancelled. Step ${m.number} stays where it was.`;

export const blockedMessage = (m: StepMoves): string =>
  `Step ${m.number} cannot move: ${sentence(m.blocked ?? '')}`;
