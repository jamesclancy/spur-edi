# Partner onboarding

Most new partners look like one you already have: the same kind of channel, the same routes, the
same translation rules, only with other codes, identifiers and hosts. This page shows how to set up
the next partner like the last one, check that it is ready to go live, and tidy up what you no
longer use.

| Task | Who can do it |
| --- | --- |
| Clone an item, run the guided flow, archive and restore | Developer or Admin, without a partner scope |
| Set a channel secret | Admin |
| Read the go-live checklist | Every role |

To move finished configuration from a test environment to production, see
[Configuration promotion](promotion.md).

## Clone an item

A partner, channel or route page has a **Clone** button. It opens the create form filled from the
item, with the fields that must differ left empty for you. Saving creates a new item and opens its
page; the item you cloned is never changed.

What the clone leaves empty:

- **Partner:** code, name and identifiers. Groups and envelope profiles are not copied, and the
  copy is never the tenant's own partner.
- **Channel:** code, name, host, user and paths, together with pinned host keys and certificate
  fingerprints, which belong to the old host. Schedule, filename template and the other settings
  are copied.
- **Route:** code and name. The legs keep the same channels and partners until you change them;
  legs on an archived channel or partner are left out, and the form says how many.

Clone never copies a secret. The API never returns a stored secret, so there is nothing to copy:
a cloned channel starts with no secret, and an Admin sets it after saving (see
[Channels](channels/index.md)).

**Clone** is hidden on archived items and for members with a partner scope.

## New partner from a model partner

The guided flow copies a whole partner set-up in one go: the partner, its envelope profiles, the
routes and channels that serve it and the translation rules that name it. Start it from
**Config > Partners** with **New partner from a model**, or from a partner's page with
**New partner from this model**.

1. **Choose the model.** Search for the partner to copy and select its code.
2. **Review.** One page lists every field that must differ from the model, grouped by item: the
   partner's code, name and identifier values; the partner fields of each envelope profile (such
   as the receiver id); the code, name, host, user and paths of each channel; and the code and
   name of each route. For a channel, clear **Copy** to reuse the model's channel in the new routes
   instead of copying it. Translation rules are listed for information.
3. **Run.** Select **Create the partner and its items**. The flow runs one step per item, in a
   fixed order, and shows each step as **To do**, **Running**, **Done** or **Failed**, with an
   **Open** link to each item it made.
4. **Finish.** When every step is done, the page lists the channel secrets an Admin must set and
   checks which rule fires, then **Finish and open the partner** opens the new partner.

### The steps the flow runs

1. **Create the partner**: from the model's settings and attributes, with the code and name you
   entered.
2. **Add its identifiers**: the identifier values you entered. Only when the model has identifiers.
3. **Create the `<editype>` envelope profile**: one step per envelope profile of the model that is
   not archived, with the partner fields you entered in place of the model's.
4. **Create a channel like `<code>`**: one step per channel the copied routes use, unless you
   cleared **Copy** for it.
5. **Create a route like `<code>`**: one step per route with a leg that names the model. The new
   route names the new partner and the new channels and envelope profiles in place of the model's.
6. **Create a `<editype>` `<message type>` translation rule**: one step per rule that names the
   model as sender or receiver, naming the new partner instead.

A rule that reaches the model only through a partner group is not copied: the new partner is not a
member of the group, and a copy naming the same group would tie with the original. Add the new
partner to the group to use that rule.

### Retry, resume and undo

- **Retry.** A failed step shows the error next to it. Fix the cause, or select **Edit inputs** to
  change what you entered, then select **Retry**. The flow continues from the failed step; steps
  already done are not run again.
- **Resume.** The flow saves its progress in your browser after every step: the model, what you
  entered and the ids of the items it made, never a secret. If you leave the page, opening
  **New partner from a model** again takes you back to the unfinished flow; starting from another
  partner's page says "You have an unfinished flow" and offers **Resume it**. Before it uses saved progress, the flow checks that the saved items are the ones it made; if
  they are not, it refuses the progress and changes nothing. Progress is kept per user and tenant,
  in that browser only.
- **Archive what this flow created.** Archives every item the flow made so far, so you can start
  again cleanly. The model and its items are never touched.
- **Discard the saved progress** forgets the saved progress only; the items the flow made stay and
  can be archived on their own pages.

### Secrets: the hand-off to an Admin

The flow never copies, asks for or stores a secret. A Developer can run the whole flow; when it
ends, the section **Channel secrets for an Admin** lists each created channel whose type needs a
secret, with the secret fields it needs. An Admin opens each channel and sets its secret there with
**Set secret**. A channel that needs a secret cannot connect until it has one.

The section **Which rule fires** checks, for each copied rule, that the copied rule is the one that
fires for documents from the new partner, and says so when another rule fires instead.

## Go-live checklist

Each partner's page shows a read-only **Go-live checklist** with four items. Each item has a state
(**Done**, **Missing** or **Not applicable**), a sentence saying what the state means for this
partner, and a link to the screen that fixes it or shows it done.

| Item | What it checks | Links to |
| --- | --- | --- |
| Channels connected | Every active channel on the partner's active routes had a success in the last 7 days. Each channel is listed with its state. | **Open routes** (Config > Routes) when no channel serves the partner yet; **Open channel `<code>`** for the first channel without a recent success; **Open channels** (Config > Channels) when all are done. |
| Inbound test document translated | A test document from the partner was parsed and translated without error. Not applicable when no route receives from the partner. | **Open test documents** (Documents, filtered to the partner's test documents) when done or not applicable; **Open test errors** (Errors, filtered the same way) when test documents arrived but failed; **Open its translation rule** or **Open translations** (Config > Translations) when none has arrived. |
| Test documents exchanged | A test document went each way the partner's routes use: inbound, outbound or both. | **Open routes** when no active route serves the partner; **Open route `<code>`** for the route still missing a test document; **Open test documents** when done. |
| Test indicator off | No outbound leg to the partner still sends with the test indicator. Not applicable when no route sends to the partner. | **Open route `<code>`** for a leg that still sends with the test indicator; **Open routes** otherwise. |

Test documents are looked for over the whole retention period. A leg on an archived or inactive
channel does not count.

## A partner's documents

Above the checklist, each partner's page links to **View documents**, **View inbound files** and
**View outbound files**: the Documents, Inbound and Outbound screens, filtered to the partner. They
open with the screen's usual time range, the last 24 hours; choose a longer range there to see
older traffic. Every role sees these links.

## Archive and restore

When you stop working with a partner or replace a channel, archive the old item rather than leave
it in every list. Partners, partner groups, envelope profiles, channels, routes, translation rules,
grammars, mappings and code lists can be archived.

1. On the item, select **Archive**. A dialog shows **Where used**: every item that refers to this
   one, each with a link.
2. If an active item still refers to it, the dialog says so and the archive button stays disabled.
   Change or archive the referring items first. Archived referrers do not block.
3. Confirm. The item leaves lists, pickers and the running configuration. Traces still show it.

To see archived items again, tick **Show archived** above a list; archived items carry an
**Archived** badge. Open one and select **Restore** to bring it back.

Archived items are not exported in a config bundle. Importing a bundle that names an archived item
restores it, and the preview shows that as an update.
