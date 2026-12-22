import { SpurError } from '@spur/domain';

/** An EDIFACT data element representation such as `an..35`, `n3` or `a1`. */
export interface Representation {
  /** Character class: `a` letters, `n` numeric, `an` any. */
  kind: 'a' | 'n' | 'an';
  /** Fixed length (`an3`) or maximum length (`an..3`). */
  max: number;
  fixed: boolean;
  text: string;
}

const REPR = /^(an|a|n)(\.\.)?(\d+)$/;

export function parseRepresentation(text: string): Representation {
  const match = REPR.exec(text.trim());
  if (match === null) {
    throw new SpurError('PARSE_SYNTAX', `unknown EDIFACT representation "${text}"`);
  }
  return {
    kind: match[1] as Representation['kind'],
    max: Number(match[3]),
    fixed: match[2] === undefined,
    text: match[0],
  };
}

export const isRepresentation = (text: string): boolean => REPR.test(text.trim());

/**
 * Grammar field type and lengths for a representation (section 9): `a` is `A`, `an` is `AN`
 * and `n` is `R`, a decimal with an explicit decimal mark (not the X12-style implied `N`).
 */
export function fieldShape(repr: Representation): {
  type: 'A' | 'AN' | 'R';
  min?: number;
  max: number;
} {
  const type = repr.kind === 'a' ? 'A' : repr.kind === 'an' ? 'AN' : 'R';
  return repr.fixed ? { type, min: repr.max, max: repr.max } : { type, max: repr.max };
}
