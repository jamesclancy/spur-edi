import { SpurError } from '@spur/domain';
import type { FieldAddress, Path, PathFilter, PathStep } from './ast.ts';

/** Renders a field address in its canonical text form. */
export function printFieldAddress(address: FieldAddress): string {
  const repeat = address.repeat === undefined ? '' : `[${address.repeat}]`;
  const sub = address.sub === undefined ? '' : `.${address.sub}`;
  return `${address.field}${repeat}${sub}`;
}

/** Renders a path in canonical text form; `parsePath(printPath(p))` equals `p`. */
export function printPath(path: Path): string {
  return path.steps.map(printStep).join('/');
}

function printStep(step: PathStep): string {
  const filters = step.filters.map(printFilter).join('');
  const index = step.index === undefined ? '' : `[${step.index}]`;
  return `${step.name}${filters}${index}`;
}

function printFilter(filter: PathFilter): string {
  return `[${printFieldAddress(filter.address)}${filter.op}${printLiteral(filter.value)}]`;
}

// SPEC-Q-079: bare when the parser reads it back unchanged, otherwise quoted.
function printLiteral(value: string): string {
  if (value !== '' && !value.includes(']') && !/^['"=]/.test(value)) return value;
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes('"')) return `"${value}"`;
  throw new SpurError('MAPPING_ERROR', 'A path literal cannot hold both quote characters');
}
