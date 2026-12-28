# Spike: visual mapping on top of mapping scripts (WP-710)

Status: findings for the spec owner, 2026-12-28. Answers the questions of Q-747. Section 2 keeps a
visual mapper out of v1; this report informs whether one enters v1.2.

## Summary

- **Yes, a visual mapping can live entirely as a TypeScript mapping script.** The prototype in
  `tools/visual-mapping-spike` parses a mapping into a graph and prints the graph back into a
  script. For all four WP-207 sample mappings (the three AC1 asks for, plus `x12-demo-to-xml`), the
  printed script compiles with `compileMapping`. It also passes every one of the folder's test
  cases, unchanged, through `runMappingTests` and the QuickJS sandbox. There is no second runtime
  and no second stored format (Q-747 point 1).
- **Most of what mappings do day to day can be shown.** The covered constructs are path reads,
  output writes, loops over groups, guards that fail or skip, code lists, counters, `fmt` and
  context values. Anything the graph has no node for stays as verbatim code. Behaviour is proven
  to survive the round trip on the four samples and on the regression shapes in finding 2, not on
  every valid script; the known limits are listed there.
- **The grammar already provides what the editor needs.** The WP-206 lookups (`listCompletions`,
  `pathDocs`, `fieldDocs`) give the input and output trees and the documentation for every node.
- **Recommendation:** build it in v1.2 as a second view of the mapping studio, with the script as
  the source of truth. Estimate: **7 work packages**, and no frozen contract changes.

## Method

The prototype is not product code. It is private, has no build and is never deployed.

| File | What it does |
| --- | --- |
| `src/parse.ts` | Script to graph. Uses the TypeScript compiler API on the module's `export default defineMapping({ from, to, map(inn, ctx) { … } })`. |
| `src/emit.ts` | Graph to script. Deterministic printer. |
| `src/model.ts` | The graph: ordered steps (`bind`, `loop`, `guard`, `effect`, `return`, `continue`, `code`) over expressions (`lit`, `ref`, `call`, `object`, `array`, `not`, `binary`, `template`, `code`). |
| `src/flow.ts` | Graph to React Flow nodes and edges. Reads, context values and constants feed functions, then variables, loops and guards, then output fields. |
| `src/docs.ts` | Grammar documentation for read and target nodes. |
| `src/ui/` | The dev-only page (`pnpm --filter @spur/visual-mapping-spike dev`): pick a sample, see the graph and the printed script. |

Fixtures: the WP-207 sample folders in `packages/test-fixtures/mappings/samples/`. They are the
section 10 example fixtures that carry test cases (SPEC-Q-953). They are read in place and never
changed.

## 1. Round trip

| Sample | Steps | Code-only steps | Code-only expressions | Cases passed |
| --- | --- | --- | --- | --- |
| `edifact-orders-to-json` (section 10 example) | 10 | 0 | 0 | 3 of 3 |
| `orders-skip-and-fail` | 10 | 0 | 0 | 3 of 3 |
| `csv-orders-to-edifact` | 24 | 1 (`segments += 2;`) | 0 | 2 of 2 |
| `x12-demo-to-xml` | 13 | 0 | 2 (`state.get<string>`, an object with a spread) | 2 of 2 |

`test/round-trip.test.ts` proves, for each sample:

- the printed script compiles;
- it passes the folder's cases;
- parsing the printed script gives the same graph, and printing that graph gives the same text
  (a fixed point).

Findings:

1. **Stored as script, derived as graph.** Nothing besides the script needs storing. The graph is
   parsed again whenever the editor opens. Node positions can be computed (the prototype lays out
   columns by node kind), so no layout has to be stored either. If hand-placed positions are
   wanted later, a trailing `/* spur-visual: {…} */` comment carries them inside the script,
   which compiles unchanged.
2. **Unknown code is kept, not rejected.** A statement or expression with no graph shape becomes a
   `code` node holding its exact source text. The editor shows it as a grey box that only the code
   view edits. The printer is precedence-aware: each expression has a precedence level, and it
   adds parentheses only where a context needs them (a call target, an operand, an argument).
   The parser drops parentheses that its precedence table calls redundant, and keeps them around
   an optional chain (`(a?.b).c()` ends the chain, `a?.b.c()` does not) and around a comma
   expression (`f((x, y))` passes one argument). The table is not complete; two known gaps are
   listed below.

   **What is proven.** For the four samples, and for the shapes in `test/regressions.test.ts`, the
   script as written and as printed give the same outputs and errors on the same input, and the
   printed text is a fixed point. The regression shapes are optional chains as call targets,
   parenthesised optional chains, comma expressions in arguments and arrays, number-literal call
   targets, mixed `!`, `||`, `&&`, `??`, `+` and `typeof` grouping, and a `continue` guard that
   skips loop items. This is not a proof for every valid script.

   **Known limits.**
   - Comments are lost in the places listed in finding 4.
   - A step's note is re-indented, so a multi-line block comment loses its inner indentation.
   - A string literal is re-quoted, which changes the text but never the value.
   - A number literal is reprinted in decimal (`0x10` becomes `16`).
   - No sample case takes the samples' own `continue` branches; only the regression test covers
     them.
   - Parentheses that matter are dropped in two known shapes, which change behaviour:
     - `(new Date).toISOString()` prints as `new Date.toISOString()`, because an argument-less
       `new` is ranked as binding as tightly as a member access;
     - `(a?.b!).c()` prints as `a?.b!.c()`, because an optional chain wrapped in `!` is not
       recognised as an optional chain.
   - Shapes outside the samples and regressions (for example `a?.[0].f()`, labelled loops,
     destructuring) are untested. Most of them fall back to code, but v1.2 needs a property test
     that generates scripts and compares behaviour, not only text.
3. **Formatting changes on the first visual save.** The printer has its own style: objects one
   field per line, braces on guards. A script written by hand therefore shows a whitespace diff
   in the studio's "diff to published" the first time it is saved from the visual view. Behaviour
   and test results do not change. v1.2 should print only the steps the user changed and copy the
   source text of untouched steps (the parser already has their spans).
4. **Comments.** Comments above a statement survive as step notes, and comments inside a code node
   survive verbatim. Comments elsewhere inside expressions, and after the last statement of a
   block, are lost. v1.2 needs the span-preserving printer of finding 3 to keep them.
5. **Order matters, so the graph keeps it.** `setBusinessRef` (Q-770), counter call indexes
   (REQ-SCR-007), state reads after writes, and guards before writes all depend on statement
   order. The graph is therefore an ordered list of steps whose values are dataflow trees, not a
   free dataflow graph. The canvas shows it as a dataflow picture, but each step keeps its place
   in the order.
6. **Safety.** Parsing and printing run in the browser on the tenant's own draft. Nothing is
   evaluated. Compiling, the sandbox and the test bench are exactly today's (REQ-SCR-001 to 011),
   so the escape suite (REQ-SCR-015) covers visual mappings without change.

## 2. Construct coverage

"Representable": the editor can show and edit it as nodes. "Partly representable": common forms are
nodes, and the rest stay code nodes. "Code-only": always a code node.

| Construct | Class | Reason |
| --- | --- | --- |
| `defineMapping` | representable | The root of the graph. The prototype requires the module to end with it, with `map` as a method. |
| `from / to` | representable | Literal message refs. The editor picks them from the tenant's grammars. |
| `map return` | partly representable | `return out` and `return [docs]` are return nodes. Conditional or computed returns are code. |
| `Doc.editype` | representable | A read-only context value of a document, shown as a context node. It is fixed by `from`, or by the `newDoc` target. |
| `Doc.messageType` | representable | A read-only context value, the same as `editype`. Branching on it needs an `if`, which is mostly code. |
| `Doc.one` | representable | A path selection (`SG2/NAD[3035=BY]`) that feeds a variable or a loop. |
| `Doc.all` | representable | The source of a loop node (`for each SG25`). |
| `Doc.count` | representable | A read node giving a number. Comparing it needs the operator nodes. |
| `Doc.value` | representable | A read node `path · field`, the commonest input. |
| `Doc.require` | representable | A read node marked required. It throws `FIELD_MISSING` like the script does. |
| `Doc.decimal` | partly representable | The read is a node. `Decimal` arithmetic on the result is method calls the graph does not model. |
| `Doc.add` | representable | Output path steps. The object's fields become one target node each (`lines/line · item`). |
| `Doc.set` | representable | Same as `add`, with update-or-create shown as a flag on the write. |
| `Doc.remove` | partly representable | An action node. Its effect depends on the writes before it, so it stays bound to its step order. |
| `DocNode.rec` | partly representable | A read of the record id. It is mostly used to dispatch on record type, which needs branches that are code. |
| `DocNode.get` | representable | A read node on a loop or variable node (`SG25/LIN · 1082`). |
| `DocNode.set` | partly representable | On an output node it is a target field. On an input node it mutates the input, which is code. |
| `DocNode.one` | representable | A relative path selection. |
| `DocNode.all` | representable | A nested loop source. |
| `DocNode.add` | representable | A relative output write, as in `sg.add('LIN', {...})`. |
| `DocNode.remove` | partly representable | An action node, order-bound, like `Doc.remove`. |
| `ctx.route` | representable | A context source node (`ctx.route.code`). |
| `ctx.partners` | representable | A context source node (`ctx.partners.from.code`). |
| `ctx.envelope` | representable | A context source node. Optional fields need a fallback (`??`) node. |
| `ctx.newDoc` | representable | The output root. A different target message type is a field of the node. |
| `ctx.emit` | partly representable | An action node with options. Fan-out with per-document business refs is order-bound and easy to misread on a canvas. |
| `ctx.chain` | partly representable | An action node. The chained translation's mapping is not visible from this graph. |
| `ctx.setBusinessRef` | representable | An action node fed by a value. The graph keeps its step order, which Q-770 depends on. |
| `ctx.codes.lookup` | representable | A function node. The list comes from a code-list picker. |
| `ctx.codes.reverse` | representable | A function node, the same as `lookup`. |
| `ctx.codes.require` | representable | A function node that fails on a miss. |
| `ctx.counters.next` | representable | A function node. Its call index depends on step order (REQ-SCR-007), which the graph keeps. |
| `ctx.state.get` | partly representable | A function node, but the type argument (`get<string>`) has no node and stays code in the prototype. |
| `ctx.state.set` | partly representable | An action node. Reading a value after writing it depends on order, and TTL options need a form. |
| `ctx.state.delete` | partly representable | An action node, order-bound like `state.set`. |
| `ctx.log.info` | representable | An action node with a message template. |
| `ctx.log.warn` | representable | An action node, the same as `info`. |
| `ctx.now` | representable | A context source node. |
| `ctx.fmt.date` | representable | A function node with format pickers. It is in the section 10 example. |
| `ctx.fmt.decimal` | representable | A function node with a places field. |
| `ctx.fmt.pad` | representable | A function node with length, character and side fields. |
| `ctx.skip` | representable | A guard node: a condition and a reason. |
| `ctx.fail` | representable | A guard node: a condition, a tenant code and a message template. |
| `defineHook` | code-only | Hooks are a different entry point (CR-030), each one small function. A form or the code view suits them better than a canvas. |
| `MessageTypes` | representable | The editor offers paths from the same grammar model the types come from. The printed script is still type-checked against them. |
| `@lib/*` | partly representable | Calling an imported function is a function node. Its body lives in another module and stays code. |
| `for…of` | representable | A loop node over a path, with the item as a scope. |
| `if` | partly representable | `if (cond) return/continue` is a guard node. Blocks, `else` and other statements are code. |
| `const / let` | partly representable | A `const` binding is a variable node. Reassigning a variable (`segments += 2`) is code. |
| `expressions` | partly representable | Literals, references, calls, `!`, `\|\|`, `&&`, `??`, `===`, `!==`, `+` and template literals are nodes. Ternaries, other arithmetic, spreads, arrows and type arguments are code. |
| `helper functions` | code-only | Local functions and closures (as in the `throws.ts` fixture) have no graph shape. Their call sites can be function nodes. |

## 3. Grammar structure and documentation

- **Trees.** The input and output trees come from the resolved grammars:
  - `listCompletions(grammar, prefix)` lists each node's children with their kind;
  - `pathDocs` checks a path, ignoring filters and indexes;
  - `fieldDocs` checks a field.

  These are the lookups the WP-511 Monaco providers use, so the canvas and the code view cannot
  disagree about what exists.
- **Documentation (REQ-GRM-018).** `src/docs.ts` attaches each read or target node's title and
  usage. Every read and target of the section 10 graph resolves, for example `BGM · 1004` is
  "Document reference" (`test/flow.test.ts`). A node whose path the grammar does not know
  gets no documentation, so the editor can flag it before compiling.
- **Required fields.** Output fields marked `usage: required` can show as unconnected target
  handles. The test bench's `USAGE_REQUIRED_NOT_SET` and `not-used` warnings (section 14) map onto
  the same nodes.
- **Filters.** Qualifier filters (`DTM[C507.2005=137]`, `NAD[3035=BY]`) need a small filter editor.
  It can offer the code meanings that `fieldDocs` returns when code lists are passed.
- **Typed paths (REQ-GRM-013).** The canvas does not need the generated types. They still
  type-check the printed script in the code view, which catches any path the editor got wrong.

## Estimate

A v1.2 visual mapper, as a second view of the mapping studio (WP-511, WP-528), with the script as
the only stored form:

| # | Work package | Scope |
| --- | --- | --- |
| 1 | Mapping graph library | Parser and printer as a package used by `apps/web` only, hardened from the prototype. Property tests: print and parse is a fixed point on every fixture, and generated mappings compile. |
| 2 | Span-preserving printer | Reprint only the steps that changed, and keep comments and the author's formatting (findings 3 and 4). |
| 3 | Grammar trees as handles | Input and output tree panes from `listCompletions`, with docs, required markers and the filter editor. |
| 4 | Canvas, part 1 | React Flow canvas: read, target, variable and loop nodes, and dragging a field onto a field to write a mapping line. |
| 5 | Canvas, part 2 | Function nodes (`fmt`, `codes`, `counters`, `state`, `log`), guards (`skip`, `fail`), and read-only code nodes. |
| 6 | Studio integration | Code and visual tabs over one draft, live sync with Monaco, unsaved-change handling, viewer read-only (REQ-WEB-004). |
| 7 | Accessibility and end-to-end | Keyboard editing of the graph, axe checks, and Playwright flows that build the section 10 example visually and publish it. |
| | Total | **7 work packages** |

## Frozen contracts

The recommended design changes **none**:

- the script stays the stored and published artifact (`mapping_version.source`);
- the graph is computed in the browser;
- the API and the SDK see an ordinary script.

Two alternatives would change frozen contracts, and this report recommends against both:

- **Storing the graph beside the source** (for example a `graph` JSON column, or a field in
  `MappingDraftInput` and `MappingVersion`). This changes `packages/db/schema` and
  `apps/api/schema.graphql`, and splits the truth between two forms.
- **A declarative mapping DSL in the SDK** (for example `ctx.map(from, to)` rules for the editor to
  emit). This changes `packages/mapping-sdk/index.d.ts` and adds a second way to write mappings
  that the sandbox has to support.

## Recommendation

Build the visual mapper in v1.2 as an optional view over the mapping script, following the design
above:

- the script stays the source of truth;
- code nodes are kept for anything the canvas cannot show;
- the grammar lookups that already exist are reused.

Hold off on hooks, `@lib` bodies and free-form code; they stay in Monaco. The spec owner decides
from this report (Q-747 point 3).

## Sources consulted

This repository only:

- specs: sections 2, 9, 10, 14 and 18; WP-206, WP-207, WP-511, WP-527, WP-528 and WP-710;
  ADR-009; Q-233, Q-747 and Q-770;
- packages: `packages/mapping-sdk`, `packages/script-runtime`, `packages/grammar` (typegen docs)
  and the sample mappings and grammars in `packages/test-fixtures` and `packages/grammar-packs`;
- docs of the approved dependencies TypeScript (compiler API), React Flow and Vite.

No third-party EDI translator, mapper or mapping was consulted.
