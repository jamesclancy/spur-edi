# The visual mapping canvas

The mapping studio has two tabs over one draft: **Code**, the TypeScript editor, and **Visual**, a
canvas that shows the same mapping as an ordered graph. They are two views of the same text. The
script stays the only stored form of a mapping: the graph is never saved. Spur works it out from
the script each time and writes your canvas edits back into the script.

## Code and Visual over one draft

- Opening the Visual tab parses the draft in the browser. The parser loads only when you first
  open the tab, so pages that never show the canvas do not download it.
- An edit on the canvas changes the script at once; the Code tab shows it. An edit in the Code tab
  reaches the canvas after a short pause in typing.
- A canvas edit rewrites only the steps it touches. Every other line keeps its text, layout and
  comments byte for byte, so saving from the Visual tab without changes gives no diff to the
  published version.
- Either tab marks the draft unsaved, and leaving the studio with unsaved changes asks first.
- Saving runs the test cases, as it does from the Code tab, and publishing still needs every case
  to pass. See [versions, test cases and publishing](index.md#versions-test-cases-and-publishing).

If the script cannot be shown as a graph, the Visual tab says why and where, for example "The
Visual tab is unavailable: … (line 12, column 5). The Code tab still works." This happens when the
script has a syntax error, or when it is not one `defineMapping` default export. Nothing in the
draft is lost.

## What the canvas shows

Each statement of `map` is a step, numbered in source order. Order is behaviour: counter numbers,
business references and state reads depend on it, so steps never move unless you move them. Each
step shows as nodes joined by edges that mean "feeds":

- **read** nodes for input fields (`ORDER/HDR · orderNumber`), and **context** nodes for run
  values such as the route code, the partner codes, the envelope control reference and `now()`;
- **function** nodes for `ctx.fmt`, `ctx.codes`, `ctx.counters.next` and `ctx.state` calls;
- **variable** nodes for `const` and `let` bindings, and **loop** nodes for
  `for (const … of …)` loops, labelled like `for each ORDER/LIN`;
- **guard** nodes for an `if` with no `else` whose body is one `return` or `continue`, such as
  `if (!hdr) return ctx.fail('NO_HEADER', '…')`;
- **action** nodes for `ctx.log`, `ctx.setBusinessRef` and `ctx.emit`, and **return** nodes;
- **target** nodes for output fields (`header · orderNumber`).

Nodes whose effect depends on their step order, such as counter calls, state writes, business
references and emits, are marked.

## What stays code

The canvas edits only what it has a shape for. Anything else is a **code node**: the statement or
expression shown as its text, read-only on the canvas. Pressing Enter on a code node opens its line
in the Code tab. Typical code nodes are:

- arrow functions and callbacks, spreads, assignments and optional chains;
- other loops, such as `for (let i = 1; i <= lines; i++)`;
- bindings with a type, such as `let total: Decimal | null = null`;
- an `if` with an `else`, or with more than one statement in its body.

Imports and helper functions written above `export default` are kept as they are. Hooks and shared
`@lib` modules always stay code: the canvas shows mappings only.

In the cookbook, [dates, times and decimals](recipes/dates-and-decimals/index.md) has a counting
loop and a typed binding. On the canvas those steps are code nodes, and its other steps are
editable.

## Dropping on a mapped field

Dropping an input field on an output field adds a mapping line. Connecting a read node's handle to
an output field does the same, and so do `M` and the **Add a mapping line** form. When no step sets
that field yet, the line is added at once. When a step already sets it, the canvas stops and asks
before it changes anything. For example, if step 4 of a mapping writes `orderNumber: po` and you
drop `BGM · 1004` on `header · orderNumber`, the status line says "header · orderNumber is already
mapped in step 4: choose replace or combine" and a dialog opens.
The dialog shows the current value (`po`), the new value (`inn.value('BGM', '1004')`) and, for each
choice, the line it will write:

| Choice | What it does | The line it writes |
| --- | --- | --- |
| Replace the current value | The new value replaces the old one | ``orderNumber: inn.value('BGM', '1004'),`` |
| Combine: use the first that is present | Keeps the current value, and uses the new one only when the current one is missing | ``orderNumber: po ?? inn.value('BGM', '1004'),`` |
| Combine: join as text | Writes both as one text, with the separator you type between them (one space unless you change it; it may be empty) | ``orderNumber: `${po ?? ''} ${inn.value('BGM', '1004') ?? ''}`,`` |

"Use the first that is present" suits a fallback, such as a buyer's code when the delivery party's
code is missing. "Join as text" suits values that belong together, such as two lines of a name.
A missing value counts as empty text when joined, so it never prints as `undefined`. The separator
is always text: whatever you type, even a backtick or `${`, is written as part of the text.

The choices are radio buttons, each described by the line it writes. The confirm button says
**Replace** or **Combine** to match the choice. Press it, or Enter, to apply the choice. **Cancel**
or Escape leaves the draft exactly as it was, and the status line says "Not changed." Focus goes
back to the output field you dropped on, or to the form. The status line then says what changed.

If the current value holds an order-bound call, such as a counter or a state read, the replace
choice warns that the call would be removed, for example "Replacing removes counter orders from the
current value: that call no longer runs." Combining keeps the current value, so it keeps the call.
Either way, every other step keeps its text and its place.

Some drops are refused before the dialog opens, with the reason in the status line. That happens
when the field's own value holds other fields (a composite or repeats), when a step inside a loop
passes its fields as an expression, when the new value uses a name that is not visible there, or
when the mapping writes more than one output document. Change those steps in the Code tab. Outside
a loop, a step that passes its fields as an expression is left as it is, and a separate line right
after it writes the field. Users with the Viewer role cannot drop fields, so they never see the
dialog.

## Reordering steps

Order is behaviour, so the canvas moves a step only to places where the mapping still does the
same thing. There are three ways to move a step, and each offers the same places:

- **Drag it.** On the canvas, drag the step number at the top of any of its nodes. In the
  **Step order** list, drag the grip at the start of its row. While you drag, the places the step
  may go are highlighted and the rest are dimmed. In the list, a line shows where the step will
  land. Drop on a highlighted step to move there. Drop anywhere else, or press Escape, and nothing
  changes.
- **Move to.** Each row of the step list has a **Move to** button. Its menu lists only the allowed
  places, such as "Before step 3: …" or "After step 7: …". Pick one with a click or a tap, or with
  the arrow keys and Enter. Clicking a step number on the canvas opens the same menu, and so does
  `T` on a focused node.
- **Up and Down.** The row buttons, or Alt+Up and Alt+Down on a node, move the step one place.

A step moves only within its own body: steps in a loop stay in that loop, and steps outside it
stay outside. A place is not offered when the move would change what a run does:

- a variable stays before every step that uses it;
- a `return` or `continue` step does not move, and no step moves past one;
- a step does not swap places with an order-bound step it depends on, such as two counter calls,
  a state write and a later read, or a guard and a step that may fail.

Point at a dimmed row while dragging and it says why the step cannot go there. Each step you start
to drag, each place you point at, and each move or refusal is announced in the canvas's status
line for screen readers. After a move, focus follows the step.

When a script has code steps, or names or calls the canvas can't check, moves are off for the whole
script: the step list says so, the grips start no drag, and **Move to** is disabled. Reorder those
steps in the code view (the Code tab). Users with the Viewer role see no grips and no **Move to**.

Moving a step changes only where its text is in the script: the step keeps its text and comments,
and every other line stays as it was. Saving runs the test cases, as any other edit does.

## Keyboard

Everything the canvas does with a mouse can be done from the keyboard. Tab to the canvas, then use
these keys on a node. The **Keyboard shortcuts** button, or `?`, lists them in the studio.

| Keys | Action |
| --- | --- |
| Down or Right arrow | Next node in step order |
| Up or Left arrow | Previous node in step order |
| Home | First node |
| End | Last node |
| Enter | Open the node's step in the step list (its actions), or a code node in the Code tab |
| Space | Select an input field node as the input, or an output field node as the output |
| M | Map the selected input field to the selected output field |
| Delete or Backspace | Remove the node's step |
| Alt+Up arrow | Move the node's step up |
| Alt+Down arrow | Move the node's step down |
| T | Open the "Move to" menu of the node's step |
| ? | Show these shortcuts |

Ctrl and Cmd combinations are left to the browser and the screen reader. Each node has an
accessible name that states its step number, kind and path, and edits are announced.

## Viewers

Users with the Viewer role can open the Visual tab, move between nodes and open them, but the canvas
offers them no edits.
