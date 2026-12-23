# Sync Resolution UI — Design Record

The shipped UI contract for surfacing and resolving sync attention: the attention badges, the review and conflict views, and the resolution choices. This is a design record of the presentation layer. The [Sync Protocol](../../api/sync-protocol.md) owns the protocol semantics, cited here and never restated: what becomes a review or a conflict, and what a resolution does to the data (classification §SP-9/§SP-11, resolution §SP-16, declining §SP-18). The user-facing walkthrough is the [extension guide's Sync section](../../user/extension.md#sync), which the desktop guide adopts.

## One implementation

Both panels derive and render this UI from the shared [`sync-conflict-ui.js`](../../../packages/shared/sync-conflict-ui.js): pure functions from the durable sync state to plain data or HTML strings. The shared views fragment's resolution view (`#view-sync-workflow` in [`views.html`](../../../packages/shared/views/views.html)) hosts this UI, and each panel wires it through the module's stable `data-action` hooks. The parity is [Shared Core §SC-1](../../architecture/system/shared-core.md#the-parity-rule): what follows describes the one implementation both platforms run.

## Attention badges

- A badge shows what its item is now, not what the last cycle recorded: a review that a change here since has made a conflict reads **Conflict** (§SP-11, §SP-16). It is drawn with its list.
- The extension panel asks its worker for the projects held here to draw an item or the projects list. Where the worker does not give them, an item is not opened, one already shown that still needs resolving stays as it was drawn, and the projects list shows no badges; the panel says what it could not load. The desktop panel holds the projects itself.
- Two kinds, labeled **Review** and **Conflict**, distinguished by the same label and style modifier wherever they appear. Each badge's tooltip states the action it asks for.
- A recording that needs attention always shows its own badge on its row.
- A project row can carry up to three badges at once, one of each of these, in this order (among the rolled-up two, the conflict, the forced choice, reads ahead of the review):
  1. the project unit's own badge, when the project's name-and-metadata unit itself needs attention;
  2. one rolled-up recording-conflict badge, when any child recording is in conflict;
  3. one rolled-up recording-review badge.
- Activation: an own badge opens the resolution workflow for its unit. A rolled-up badge opens the project so the per-recording badges become visible (it stands for one or more recordings, not a single resolvable unit).

## What the last sync left out

- The panel says which recordings a cycle left out ([§SP-7](../../api/sync-protocol.md#sync-behavior)) in two places, in the words of the module's `leftOutText`: in the summary of a sync the person asked for, beside the count, and in a notice above the projects list (`role="status"`) after any sync, automatic ones included.
- Each line names one recording and its project, why it was left out, and what the person can do. The guide's [Recordings a sync leaves out](../../user/extension.md#recordings-a-sync-leaves-out) has the walkthrough.
- The notice is drawn from the durable sync state, where a cycle replaces the entries of each project it read, so an entry goes with the first cycle that reads its project and leaves nothing of it out, and after a cycle that could not read a project the notice names more than that cycle's summary. It is hidden while no sync server is set.
- It is not a badge: nothing in it waits for a decision.

## The review view

- Titled "Review incoming change". It shows the incoming version only (a review item stores only that side), summarized as the unit's name plus its active-view step list (for a recording), or, for a change to the name and metadata of a project held here, the incoming name and a line saying that accepting changes the project's name and metadata and leaves the recordings, each with its own badge; a project no longer held here shows its name and recording count.
- A review that a change here since the sync has made a conflict opens in the conflict view (§SP-11).
- Controls: **Accept** and **Decline**. Each is carried out only on the incoming version the view showed (§SP-16). The renderer can show an "Applied" status with both controls disabled, but the shipped panels never reach it: accepting clears the stored item and both panels leave the view.
- What the controls do to the data is protocol territory: accepting adopts the incoming version, for a project held here its name and metadata alone, while a project's deletion on the server and a project no longer held here are decided whole (§SP-10); declining dismisses exactly that incoming version (§SP-18).

## The conflict view

- Titled "Resolve conflict". It presents **Your version**, the unit as it is here when the view is drawn, and **Incoming version** side by side. The absent side of a delete-vs-change conflict reads "Deleted (no version on this side)".
- Controls: **Keep your version** and **Keep incoming version**, one per side.
- The module's shared builder translates the chosen side into the resolved state that §SP-16 describes: for a recording, an append-only superset of both sides; for a project present on both sides, the chosen side's own name and metadata. It is the single place a keep-local/keep-incoming choice becomes data, so the two platforms translate it identically. The retention guarantees the resolved state satisfies are §SP-16's.
- Where the two sides of a recording hold a step record with different contents, the view names those steps in a notice (`role="note"`, at most five by place, label and whether an earlier version, the rest counted). A keep that discards one of those versions asks first, with one question on both platforms that names what the choice discards; **Cancel** changes nothing (§SP-16).
- A choice is carried out only on the conflict the view showed; one that changed since, by a sync or by an edit here, while a question was open or not, is not resolved but drawn again, with a notice that it changed (§SP-16).

## Routing and the wrong-interface guard

- Opening a unit routes to the interface its stored item requires: a review can never open in the conflict interface or vice versa. The renderer redirects a request for the wrong one to the correct view, with a notice announced via `role="status"`. The shipped panels never make such a request (each opens the stored item's own interface), so the redirect is a capability of the renderer, not a behavior a user meets.
- A unit with no active deferral renders an empty state ("Nothing to resolve for this item."), which the shipped panels never show: opening such a unit, or a decision that finds its item gone, returns the panel to the view the item was opened from. A decision that could not be applied while its item is still stored redraws the item, with a notice: the item had changed since it was shown, or the version has no project here to go into. Where a sync that ends leaves nothing to resolve for the open item, both panels close it and say so ([What a sync does](../../user/extension.md#what-a-sync-does)).
- **Back** leaves the item unresolved and keeps its badge. Which events clear a stored review or conflict item (resolution, acceptance, decline, or a reclassification on a later sync) is protocol territory: classification and supersession §SP-9/§SP-11; resolution and declining §SP-16/§SP-18. This view renders a badge for every stored item, so a badge persists exactly as long as its item does.
