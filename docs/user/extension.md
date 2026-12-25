# Chrome Extension — user guide

How to record and send workflows with the Docent Chrome extension. It needs Chrome 116 or later, or another Chromium-based browser of that version. To install a released build, use the Chrome Web Store badge on the [root README](../../README.md). To build and load the extension from source, see [Contributing → Development Setup](../../.github/CONTRIBUTING.md#chrome-extension).

## Create a project

1. Click the Docent icon. The side panel opens.
2. Click **+ New**, name the project and click **Create project**.
3. Click **+ New recording**, name it and click **Create & start recording**. Recording begins as the recording is created.

## Record steps

1. Perform the actions in the browser.
2. Give the step context: type narration in narration mode, or select action/validation in simple mode.
3. Click **Done this step** (labeled **Commit** in simple mode).
4. Repeat for each step.

Captured actions collect in the **Captured actions** list until you commit the step ([Pending actions](#pending-actions) gives the rules). For the full capture rules (what is recorded, and the actions the extension leaves out), see [Extension capture](../architecture/application/extension/capture-principles.md). If an action you took is missing from the recording, the [troubleshooting index](troubleshooting.md#capture) lists the usual causes.

### Paste and drop

The text you paste or drop into a field is not recorded. [Capture Principles CP-21](../architecture/system/capture-principles.md#distinguishing-action-from-effect) says why. What you did is:

- A paste is recorded as the key you pasted with (Ctrl+V, for example), or as a **paste into** line naming the field when you choose Paste in the browser's own menu.
- A drop is recorded as the drag.

While the page stays open, typing in that field is then recorded key by key, one line per key, and not as the field's text; in a password field it is still one masked entry. That holds also for a paste or a drop made while the recording is paused, which is itself not recorded.

A paste made before the extension started recording in that page, or in a page you have since reloaded, is not seen. Typing in that field is recorded as its text, pasted part included.

### Content that opens when you point at it

Resting the pointer on something is not recorded. When a menu opens because you point at it, click the element that opens it, on a spot where the click does nothing else, and then go on: the click is in the recording. This does not work for an element where every spot does something, or for a menu that closes when you click. In those cases use narration mode (**Recording mode** in Settings), and say in the step's narration what you pointed at.

## Pending actions

While you record, each captured action joins the **Captured actions** list as one of the recording's pending actions. They become part of a step only when you commit it, and they stay with the recording they were captured in until you commit or clear them:

| You do                                                                               | Pending actions                                                           |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| **Done this step** (**Commit** in simple mode)                                       | Committed into the step. The next step starts from an empty list.         |
| **Clear**                                                                            | Discarded, after a confirmation.                                          |
| **Pause**, then **Resume**                                                           | Preserved.                                                                |
| Leave the recording, close the panel, or open or create another recording or project | Kept in the recording they were captured in.                              |
| Delete the recording or its project                                                  | Deleted with it.                                                          |
| Restart the browser                                                                  | Kept in their recording (the reopened panel starts at the projects list). |

The commit button stays disabled while the list is empty. In narration mode it also needs narration text.

A project's list of recordings says which of them have captured actions in no step, and how many. When you open such a recording, a note above the list says how many were captured earlier. The next step you commit takes them all.

Closing the side panel does not stop capture. When you have opened the project and the recording again in the reopened panel, capture is still running, with the actions in the list.

Re-recording a step (the pencil icon) starts from an empty list, and the step keeps its place in the list. Actions already waiting for the next step are set aside and are back in the list once the re-record ends. Besides committing it:

- Canceling it, leaving the recording through the breadcrumb, or clicking the pencil of another step (which starts that step's re-record) discards the actions captured during it.
- **Clear** discards them too, and the re-record goes on.
- Closing the side panel ends it, but nothing captured is thrown away: its actions join the ones waiting for the next step.

### Side panels in two windows

Each browser window has its own side panel. Each panel works on the project and recording it shows: renaming, metadata, deleting, history and reordering act there. Capture is one per browser, though:

- Actions go to the recording last opened or created in any panel. Opening the one they already go to, or its project, changes nothing: capture goes on.
- Opening another recording stops capture until you press **Resume**. Opening another project, or creating one, stops capture until a recording is opened or created. The actions captured so far stay with the recording they were captured in.
- After another panel opens or creates another project or recording, this panel refuses **Resume**, **Done this step**, **Clear** and re-record with a message such as "Commit failed: Not the active recording". It refuses **Pause** the same way while the other panel is capturing.
- A refused action changes nothing, and the panel then shows its recording as paused.

To record into this panel's recording again, open it again from its project.

## Storage warning

The extension keeps projects and captured actions in the browser's storage, which has a quota of 10 MiB. A banner on every view warns before it runs out:

| Banner                                                                                | Appears                                                  | Capture                                                                                 |
| ------------------------------------------------------------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| "Storage is almost full — capture paused. Export or delete a project to free space."  | At 8 MiB in use                                          | Paused: an action you perform meanwhile is not captured. **Keep recording** resumes it. |
| "Storage is almost full — still recording. Export or delete a project to free space." | After you choose **Keep recording**                      | Running.                                                                                |
| "Storage is full — capture stopped. Export or delete a project to free space."        | When the browser refuses a write because storage is full | Stopped. **Keep recording** is not offered.                                             |

Docent never deletes anything to make room, so you make it yourself:

1. Commit the captured actions you want to keep. An export leaves them out, and deleting their recording or project deletes them. When you need none of them, **Clear** makes room too.
2. Export the projects you want a copy of.
3. Delete recordings or projects until the banner goes away.
4. Open your recording again and press **Resume**. Capture stopped when you left the recording to export or delete.

With a sync server, delete recordings rather than projects: a later sync brings a synced project back, and it fills the room again. A synced recording you delete is deleted on the server too. Part of its room comes free at once, and most of it over the next two syncs. [Delete a synced recording or project](#delete-a-synced-recording-or-project) says more.

If a commit fails because storage is full, make room with another recording or project first, and then commit. Leaving the recording throws away what a re-record has captured; [Pending actions](#pending-actions) says how to keep it. The [capture rules](../architecture/application/extension/capture-principles.md#storage-pressure) have the limits.

## Edit steps

| Control         | Action                                              |
| --------------- | --------------------------------------------------- |
| Click narration | View recorded actions for that step (read-only)     |
| Pencil icon     | Re-record: replace narration and actions for a step |
| Clock icon      | History: view all previous versions of a step       |
| Trash icon      | Delete (soft delete, history preserved)             |
| Drag            | Reorder steps                                       |

With the keyboard: press Tab to a step's text and Enter to view its recorded actions, and Alt+Up or Alt+Down to move the step one place up or down. To rename a project or a recording, click its title, or press Tab to it and Enter; a box asks for the new name.

A project and a recording each have a **Metadata** list of key and value rows. A value with a comma is saved as a list of its parts, and rows that share a key are saved as one list of all their values. A row is saved when you leave its field, and a row you have not edited keeps the value it was saved with. Changes a sync brings to the list show once you have left it and every row in it has a key; until then, saving a row changes that row alone.

## Export

Click **Export** on the project view to download a `.docent.json` file.

## Import

Click **Import** on the projects list and choose a `.docent.json` file that the Chrome extension exported. The extension and the desktop app cannot read each other's projects: open a file in the app that made it.

Before anything is stored, Docent checks that the file:

1. Is readable as JSON. Otherwise the import stops with "Could not read file — make sure it is a valid .docent.json".
2. Has a format version this Docent reads ([Import acceptance](../technical/session-format.md#import-acceptance) states which).
3. Holds at most 10 MiB of JSON, nested at most 64 levels deep.
4. Follows the extension's recording format.

A file that fails one of the last three is rejected with "Import failed: file does not match the Docent format." and the reason under it. Nothing is imported.

Importing a project that already exists creates a fresh copy. The copy gets a new project id and new recording ids, and its name gets the suffix " (copy)". The existing project is never overwritten or merged.

## Send

Dispatch recordings directly from the extension, with no terminal or Node.js.

### Configure the endpoint

1. Click the gear icon to open Settings.
2. Enter the **Dispatch endpoint** URL (`https://`; `http://` only for a loopback address such as `localhost`). The full policy is in [Dispatch — endpoint URL policy](../api/dispatch.md#endpoint-url-policy).
3. Optionally enter an **API key**, sent as `Authorization: Bearer <key>`.
4. Click **Save**.

Local endpoints (for example `http://localhost:3000`) are supported.

### Send a recording

1. Open a project.
2. Click **Send**. The button is enabled when an endpoint is configured, the project has recordings with steps, and the short cooldown after the previous send has passed.
3. If the project has multiple recordings, choose which to send (or **Send all**).
4. In the confirmation view, review the endpoint URL, recording name(s) and step count.
5. Click **Send** to dispatch. The full recording history is sent, then a success or error message shows.

## Sync

Sync keeps projects in step with a sync server, so recordings made on one machine appear on the others. It does so between Chrome extensions, or between desktop apps: the two cannot read each other's projects, and a sync skips those. The extension works with any server that implements the [Sync Protocol](../api/sync-protocol.md).

### Configure the sync server

1. Click the gear icon to open Settings.
2. Enter the **Sync server** URL (`https://`; `http://` only for a loopback address such as `localhost`).
3. Optionally enter an **API key**, sent as `Authorization: Bearer <key>`.
4. Click **Save**.

Saving a changed URL or API key invalidates the previous connection test and turns Auto-sync off; you can turn it on again once a fresh test has passed. Saving unchanged settings leaves the previous test valid. Saving with an empty URL removes the sync server and its API key.

### Test the connection

Click **Test connection** (enabled once a sync server URL is configured). The line below the button reads "Testing…" while the test runs, then one of:

| Status line                                                  | Meaning                                                            |
| ------------------------------------------------------------ | ------------------------------------------------------------------ |
| Connection OK.                                               | The server responded; Auto-sync can be enabled.                    |
| Authentication failed — check your API key, then test again. | The server rejected the credentials.                               |
| Server unreachable — check the address, then test again.     | The server could not be reached, or returned an unexpected status. |

A result belongs to the settings it was taken against. If you change the URL or API key, the status line disappears until you test again.

### Auto-sync

Turn on the **Auto-sync** toggle to sync automatically. You can enable it only when a sync server is configured and the connection test has passed for the current settings. Until then the toggle is disabled, and a hint under it says what is missing. While Auto-sync is on, Settings shows "Auto-sync active" and the manual Sync button is hidden.

Auto-sync runs in the background, with the side panel closed and across browser restarts. In the extension, a browser restart makes the stored API key unreadable ([Persistence](../architecture/system/persistence.md) says why). When the server needs the key, Auto-sync then turns itself off at its first sync: enter the key again and click **Save**, test the connection, and turn **Auto-sync** on again.

A sync follows the main recording events, with bursts of events folded together:

- committing a step;
- closing a recording (leaving its view; closing the side panel is not leaving it, and the backstop sync below carries what follows);
- creating or deleting a project or recording.

A backstop sync runs about once a minute. It also carries every other kind of edit and brings in other machines' changes. While you are recording, automatic syncs stay quiet. An authentication failure during an automatic sync turns Auto-sync off. Once a new connection test has passed, you can turn it on again.

### Reconciliation toggles

Two Settings toggles, both off by default, let a sync apply safe incoming changes without holding them for review:

- **Auto-accept updates** applies an incoming change to a recording you have not changed, when the change only extends that recording (same name and metadata). That includes another device's edits and deletions of existing steps: Docent records each as a new version. An edited step's earlier versions stay in its History view; a deleted step leaves the list, and its versions stay in the recording's history, which an export or a send carries.
- **Auto-accept deletions** applies a server-side deletion of a recording or project you have not changed.

Neither toggle ever resolves a conflict, and neither touches a recording that a side panel has open or that captured actions wait for ([Recordings a sync leaves out](#recordings-a-sync-leaves-out)). A toggle change takes effect from the next sync. It also covers items already waiting for your review: turn a toggle on and the next sync applies the matching undecided items. The exact rules are in the [Sync Protocol's reconcile phase](../api/sync-protocol.md#reconcile-phase).

### Manual sync

With Auto-sync off, the **Sync** button in the Projects list header runs one sync. It is enabled once a sync server is configured, and reads "Syncing…" while the sync runs.

### What a sync does

A sync pulls the server's projects, reconciles them with yours, and pushes your changes back. It ends with "Everything up to date" or a summary with counts of pushed and pulled projects, skipped incompatible projects (each with its reason), auto-applied updates and deletions, changes to review, conflicts, recordings [left out](#recordings-a-sync-leaves-out), and errors. When anything needs your attention, the summary says so and the affected rows are marked in the list.

You can keep working while a sync runs, manual or automatic: what you record, create, change or delete meanwhile is kept. A change you make while the sync is sending your changes to the server reaches it with the next sync. A sync never stops your recording: if you start recording before the sync reconciles, the sync stops and changes nothing. A sync you started with **Sync** then shows the recording message [below](#when-a-sync-halts); an automatic one ends without a message.

When any sync ends, you stay where you are and the view is refreshed. If the sync removed the project you had open in its project view, you are taken to the projects list and told what was removed. A review or conflict you had open is shown again as the sync left it, or closed with a message when nothing is left to resolve.

### Delete a synced recording or project

Deleting a recording that was synced takes it out of your projects at once. Until a sync shows that the server no longer holds it, Docent keeps the versions of it this device knows, so that the deletion reaches the server and the recording does not come back here. An export does not hold them, and a sync does not send them.

Deleting a project removes it from this device only: a sync cannot delete a project on the server, so the server keeps it, and a later sync adds it back here with the recordings the server holds.

- To take a project's recordings off the server, delete the recordings and sync. If the sync shows a conflict on one of them, keep its deleted side and sync again. Then sync once more, and only then delete the project; each of these syncs must end without an error. A later sync brings the project back empty.
- To remove a project from every device, remove it on the sync server itself, which Docent cannot do. How you do that depends on the server. After that, each device offers the deletion as a [review](#resolve-a-review), unless **Auto-accept deletions** is on; a device where the project was changed shows a [conflict](#resolve-a-conflict) instead.

### Recordings a sync leaves out

A sync does not touch a recording the server already holds while a side panel has it open or while captured actions wait for it: it does not change the recording, send the steps you committed in it, or remove its project. Opening Settings, a step, its history or a review over an open recording does not leave it. Captured actions hold their recording with the side panel closed too, until you commit or clear them, or delete that recording or its project. A recording that is new to the server is sent even while it is open.

When something waits to be synced in such a recording, the summary counts it and names it. A notice above your projects names it too, after any sync, automatic ones included, until a sync reads its project and leaves nothing of it out:

| The line says the recording               | What to do                                                                                                    |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| was open                                  | Leave the recording in every window that shows it.                                                            |
| had captured actions that were in no step | Open the recording, commit the actions with **Done this step** or discard them with **Clear**, then leave it. |

The next sync then takes it. A recording in a project that was deleted on the server is named the same way, and holds the whole project until you have done the same.

### When a sync halts

A sync can instead halt:

| Message                                                                                               | What to do                                                                                                                                                                                                                                                                                             |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Sync paused while you're recording. Stop capture, then sync again.                                    | Pause the recording, then sync.                                                                                                                                                                                                                                                                        |
| Sync stopped to protect your data and made no changes. Your work and any pending items are preserved. | Sync again. Your local data is unchanged.                                                                                                                                                                                                                                                              |
| Sync halted: authentication failed. Check your API key in Settings.                                   | Fix the API key and test the connection again. If you had Auto-sync on before, turn it on again too. A push-phase failure lands after the pull, so pulled items were already reconciled: new ones added, automatic updates and deletions applied as your toggles allow, the rest held for your review. |

### Attention badges

After a sync, rows that need a decision carry a badge:

- **Review**: the server changed (or deleted) something you have not touched. You choose whether to apply it.
- **Conflict**: the same recording or project changed on both sides. You choose which version to keep.

A project can also count as changed without an edit, so that a deletion of it on the server shows as a conflict and not a review ([SP-10](../api/sync-protocol.md#reconcile-phase) has the rule).

A recording row in the project view shows its own badge, and so does a project row. A project row also shows one rolled-up badge per kind when any of its recordings needs attention. Selecting a rolled-up badge opens the project to show the marked recordings. Selecting any other badge opens the resolution view, where **Back** leaves the item unresolved and keeps the badge.

A **Review** badge turns into a **Conflict** badge when you change the item here while it waits, since both sides have then changed. It stays a **Review** if you make the same change.

A badge also goes away at a sync that finds this device and the server holding the same version: a Review badge, and a Conflict badge when your version, as the last sync that marked it found it, is that version. A recording open during that sync, and a project's own badge while one of its recordings differs, keep theirs.

### Resolve a review

The review view shows the incoming version. **Accept** applies it to your data and clears the badge; for a project you still have, it applies the project's name and metadata, and each recording keeps its own badge. A project that was deleted on the server is removed when you accept. **Decline** keeps your version here, and the server keeps its own: your version does not reach the server or your other devices. If you later edit that item, the two versions become a conflict and you choose between them. The same incoming version is not offered again, but a newer one is.

### Resolve a conflict

The conflict view shows **Your version**, which is the version on this device now, with everything you did after the sync, and **Incoming version** side by side. In a delete-vs-change conflict, the absent side reads "Deleted (no version on this side)". Choose **Keep your version** or **Keep incoming version**. The kept version becomes the active one:

- When both sides carry a version, the recording's step history keeps the committed steps of both. A replaced step's earlier versions stay reachable through its History view. The exception: Docent never changes a saved step version, but a copy changed elsewhere can hold the same step version with different content. The conflict view then names those steps. A keep that would discard content the other side holds there asks you to confirm first and names the steps it discards; **Cancel** changes nothing.
- When both sides carry a version of a project, keeping one changes only the project's name and metadata. Each recording stays as it is on this device and keeps its own badge.
- Keeping a deleted side removes the recording or project. A project you deleted on this device then comes back on a later sync, as [Delete a synced recording or project](#delete-a-synced-recording-or-project) says; a project deleted on the server stays removed.

Accepting a deletion is always an explicit choice: a conflict never resolves to one on its own. If a review or conflict changes after the view showed it, by a sync or by a change you make in another window, your choice does nothing: Docent says so and shows the item again as it now is.

## Local control

Local control lets a program on your own computer run the panel for you. The program can:

- create a project or a recording;
- pause and resume capture;
- commit a step;
- export the project open in the panel, only if you allow it when you turn local control on.

It cannot delete, rename, import, send, sync, or change a setting. It is off until you turn it on, and it turns off when you close the panel.

1. Note the port that the program driving Docent listens on. You can start the program before or after the next step.
2. In the panel header, open **Local control** and enter the port. To let the program export, tick **Let the local program export the project open here, with its full step history** (the box starts unticked). Then choose **Turn on**. A banner on every view then says local control is on and shows a pairing code: sixteen letters and digits in four groups of four, such as `7K3M-Q9XZ-4HTR-WB2N`. The hyphens only make it easier to read.
3. Give the pairing code to the program. Once it has paired, the code disappears from the banner.
4. Choose **Turn off** in the banner to end it.

The export choice holds until local control turns off, which unticks the box again, so you choose at each turn-on. To change it, turn local control off and on again. While export is allowed, the banner says so. After each export, it names the project exported and counts the exports so far. An export holds the whole project open in the panel (every recording, with its full step history, deleted steps included). It is the same file the **Export** button writes. Whichever project you open while export is allowed is the one the program can export.

While a program drives the panel, it moves by itself: a new project opens, a new recording starts, a committed step joins the list. Creating a recording or a project leaves uncommitted captured actions waiting in the recording they were captured in, as when you do it yourself. A command sent while you re-record a step, commit one, or have a question of the panel's open is refused, and the program is told why.

A program can also ask the panel where it stands. The panel always answers, even while you re-record a step, with:

- the open project and recording;
- whether capture is on;
- how many actions and steps there are;
- whether export is allowed;
- which storage warning, if any, the panel shows;
- whether you are re-recording a step.

A pairing code works once. Local control turns itself off, and tells you why, when:

- pairing fails;
- the program disconnects;
- no program has answered on the port after 150 tries (about five minutes when nothing listens there).

Turn it on again to get a new code. The panel only ever connects to your own computer (`127.0.0.1`).

The [Local Control Channel](../api/control-channel.md) document specifies the protocol a program speaks.
