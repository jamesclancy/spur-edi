import { type Node, nodePath, parseTree, select } from '@spur/edi-core';
import { runGoldenCases } from '../src/index.ts';

// Sample golden suite (WP-101): the input is a tree as JSON; the expected tree is what parseTree
// accepts, and the expected output lists every node's REQ-GRM-004 path in document order.
runGoldenCases('tree', (input) => {
  const tree = parseTree(JSON.parse(input.toString('utf8')));
  const lines: string[] = [];
  const walk = (node: Node): void => {
    for (const child of node.c ?? []) {
      lines.push(`${nodePath(tree, child)} ${child.rec}`);
      walk(child);
    }
  };
  walk(tree);
  lines.push(`SG25/QTY[C186.6063=21] count ${select(tree, 'SG25/QTY[C186.6063=21]').length}`);
  return { tree, output: `${lines.join('\n')}\n` };
});
