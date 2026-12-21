export type {
  FieldAddress,
  FilterOperator,
  Path,
  PathFilter,
  PathIndex,
  PathStep,
} from './ast.ts';
export {
  BoundedCache,
  clearPathCache,
  compileFieldAddress,
  compilePath,
  type FieldAddressInput,
  PATH_CACHE_LIMIT,
  type PathInput,
} from './cache.ts';
export { parseFieldAddress } from './field-address.ts';
export { getField, MAX_FIELD_REPEAT, setField } from './fields.ts';
export { addPath, applyFields, removePath, setPath, type TreeFields } from './mutate.ts';
export { nodePath } from './node-path.ts';
export { parsePath } from './parse.ts';
export { printFieldAddress, printPath } from './print.ts';
export { count, filterMatches, type Selected, select, selectEntries, selectOne } from './select.ts';
