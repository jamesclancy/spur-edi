import type { FieldValidator } from '../codec.ts';
import type { CodeListLookup } from './code-lists.ts';
import { validateTree } from './validate-tree.ts';

export interface FieldValidatorOptions {
  readonly codeLists: CodeListLookup;
}

/**
 * The WP-110 validator as the `validateFields` hook of `parseDocument` and `serializeDocument`:
 * parse mode with the tree's source positions, serialize mode for output trees.
 */
export function createFieldValidator(options: FieldValidatorOptions): FieldValidator {
  return (tree, grammar, context = { mode: 'parse' }) =>
    validateTree(tree, grammar, {
      codeLists: options.codeLists,
      mode: context.mode,
      ...(context.positions === undefined ? {} : { positions: context.positions }),
    });
}
