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

## The grammar panes

Beside the canvas, the **Input grammar** pane on the left lists every segment, group and field of
the mapping's input grammar, and the **Output grammar** pane on the right lists those of its output
grammar. They show the whole grammar, not only the fields the mapping already uses, so you can map
a field the script has never touched. In a new, empty mapping, the panes are where you start.

- Open a segment or group to see its fields, or type in the search box to find a field by its id
  or title. Point at or focus a field to see its documentation: title, usage, description and code
  meanings, the same text the Code tab shows when you hover a path.
- Below each tree, the pane lists the paths the mapping reads or writes, with their step. Select
  one to find it in the tree. A path the grammar does not know is marked "not in the grammar".
- In the output pane, a field marked `usage: required` that no step writes yet says "required, not
  written". The marker clears as soon as a mapping line writes the field.

**Dragging a field.** Drag a field from the input pane onto an output field on the canvas, or onto a
field in the output pane, to add a mapping line. A drop on an output pane field goes where a drop on
that field's node on the canvas would go: into the step that sets it, even inside a loop such as
`for each SG25`. A field no step sets yet joins the step that writes its record, if there is one
(in a loop, that loop's step), or gets a new step. A field that a step already sets asks first, as
described in "Dropping on a mapped field" below. When a field, or the record of an unset field, is
written in more than one step, the pane cannot tell which one you mean: the drop is refused, and
the status line says to drop on the field's node on the canvas, or to choose where in the **Add a
mapping line** form.

**Without dragging.** Select a field in the input pane (click it, or press Enter or Space on it),
then select an output field in the output pane, and press `M` in either pane. This maps the two
fields, the same as `M` on the canvas and the **Add a mapping line** form, which the selections
also fill in.

**Filtering the input.** When you select an input segment or field, the **Filter** editor below the
input pane lets you pick one of the segment's fields and a value, with the code meanings the grammar
lists, such as `NAD[3035=BY]` for the buyer's NAD. **Apply filter** fills the "Only where" box of
the next mapping line, so the line reads only the segment with that qualifier. The filter stays when
you then select a field of that segment as the input field, and is cleared when you select a field
of another segment.

While the Visual tab is open, the mapping takes the studio's full width and the test cases and
output move below it, so the panes sit on either side of the canvas on laptop and desktop screens.
**Test cases and output beside the canvas**, next to the Mapping heading, puts those columns back
beside the mapping; press it again to give the canvas the room. When the canvas area is too narrow
for three columns, the panes sit below the canvas, input on the left and output on the right. When
only one column fits, they are stacked below the canvas and start closed: open either one by its
title. Viewers and Operators can browse both panes and read the documentation, but they cannot drag
fields or map them, and the filter editor is not shown.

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
after it writes the field. Viewers and Operators cannot drop fields, so they never see the
dialog.

## Function palette

Above the canvas, the **Functions** palette lists every function the canvas can add, in three
groups. Drop one on a mapping line and it wraps the value that line writes: the old value becomes
the function's input, inside the same step.

| Function | What it prints | Where it can be dropped |
| --- | --- | --- |
| Format a date | `ctx.fmt.date(value, 'CCYYMMDD', 'ISO')`, with the two formats you pick | An edge or an output field |
| Round a decimal | `ctx.fmt.decimal(value, 2)`, with the places you type | An edge or an output field |
| Pad text | `ctx.fmt.pad(value, 10, '0')`, with the length, pad character and side you choose | An edge or an output field |
| Look up a code | `ctx.codes.lookup('units', value)`, with the code list and column you pick | An edge or an output field |
| Look up a code in reverse | `ctx.codes.reverse('units', value)` | An edge or an output field |
| Look up a code that must exist | `ctx.codes.require('units', value)`; the run fails when the code is not in the list | An edge or an output field |
| Next counter number | `ctx.counters.next('orders')`, with the key, padding and reset you choose | An output field only |
| Read saved state | `ctx.state.get('orders', value)`, with the namespace you type | An edge or an output field |

**Dropping on an edge** wraps exactly the input that edge stands for. For example, drop **Format a
date** on the edge from `DTM[C507.2005=137] · C507.2380` into `fmt.date`, and only that read goes
inside the new call. Edges into a variable work the same way, and wrap the variable's value. While
you drag a function, each edge that can take it shows a round drop zone at its middle.

**Dropping on an output field** wraps the field's whole value. **Next counter number** takes no
input, so it becomes the field's value instead. A field a step already sets asks first, as
described in "Dropping on a mapped field" above. On an edge it is refused, and the status line says
why.

While you drag, the targets that can take the function are highlighted and the rest are dimmed.
Point at a dimmed target and it says why it can't take the function, for example "ctx.fmt.date
takes text, and that value is a number." A value that may be missing gets `?? ''` where the
function needs text, such as the key of a code lookup. A decimal read becomes text for **Round a
decimal**.

After a drop, a small form opens. It has the function's settings, the input it will wrap and the
line it will print. Nothing changes until you press **Insert**; **Cancel** or Escape leaves the
draft as it was. **Next counter number** and **Read saved state** are order-bound, so the form
also says which step they run in, for example "Order-bound (counter orders): it runs in step 4, in
step order." The function always runs in the step it was dropped on, and every other step keeps
its text and its place.

**Without dragging.** Each function has an **Insert…** button. It starts place mode, and the status
line says so. Then click or tap an output field on the canvas, or move to one with the arrow keys
and press Enter. The form then asks which input to wrap: the whole value, or one of its inputs.
Escape leaves place mode. The palette's buttons are in the tab order, so the whole palette works
from the keyboard. Viewers and Operators don't see the palette.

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
steps in the code view (the Code tab). Viewers and Operators see no grips and no **Move to**.

Moving a step changes only where its text is in the script: the step keeps its text and comments,
and every other line stays as it was. Saving runs the test cases, as any other edit does.

## Tidying the layout

The canvas lays nodes out by kind: inputs on the left, output fields on the right. You can move
nodes to make a large mapping easier to read. There are three ways to move a node, and each moves
it on a grid:

- **Drag it.** Drag the body of a node to where you want it. The step number at the top of a node
  is not for this: dragging it moves the step (see "Reordering steps" above).
- **Move node buttons.** The focused node shows four arrow buttons, **Move node left**, **up**,
  **down** and **right**. Click or tap a node to focus it, then press a button to move the node
  one grid step.
- **Shift and an arrow key.** On a focused node, Shift with an arrow key moves the node one grid
  step. The arrow keys alone still move between nodes.

Each move is announced in the canvas's status line, for example "Moved node Step 4, output field:
header · orderDate".

Positions are saved in the script itself, in one `spur-layout` comment at the end of the script,
after the default export:

```ts
/* spur-layout v1 {"nodes":{"3f0c…":[840,88]},"sum":"9a1b…"} */
```

The comment holds only node keys and numbers, never your field names or values. Because it is part
of the script, the layout is shared with everyone who opens the mapping, kept with each version,
and carried in config bundles. Moving a node is a change to the draft like any other: it marks the
draft unsaved, shows in the Code tab and in the diff when you publish, and you save and publish it
as usual. Saving still runs the test cases. The runtime ignores the comment, so moving nodes never
changes what a mapping does. A node with no saved position takes its place in the computed layout.

**Reset layout**, next to the **Keyboard shortcuts** button, puts every node back in the computed
layout and removes the comment. It asks first, since it changes the draft.

The Code tab shows the comment, and you can edit it there like any other text. If the comment
cannot be used, the canvas ignores it and says why in a warning above the canvas, then shows the
computed layout. This happens when the comment was edited by hand, is not valid, is too large, or
comes from a newer version of Spur. The Visual tab, the test cases and publishing all still work.
The next node move, or **Reset layout**, writes a new comment in its place. If the warning says
there is more than one `spur-layout` comment, or that the comment is not at the end of the script,
remove the extra comment in the Code tab: a move or a reset never deletes text you wrote.

Viewers and Operators see the saved layout, but cannot move nodes or reset the layout.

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
| Shift+arrow keys | Move the node one grid step on the canvas |
| ? | Show these shortcuts |

Ctrl and Cmd combinations are left to the browser and the screen reader. Each node has an
accessible name that states its step number, kind and path, and edits are announced.

## Viewers and Operators

Editing the canvas takes the Developer or Admin role. Viewers and Operators can open the Visual
tab, move between nodes and open them, but the canvas offers them no edits. An older version
opened from the history is read-only for every role.
