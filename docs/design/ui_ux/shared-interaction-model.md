# Shared Interaction Model — Design Record

Why the two platforms feel like one product: the panel structure, the workflow, and its vocabulary are a single design, implemented once and rendered on both platforms. The [desktop guide](../../user/desktop-windows.md#record-a-workflow) states the claim in one line: "the same workflow as the Chrome extension". This record says what that means concretely, then names the deliberate platform differences with the documents that own each. The mechanism holding the parity is architecture territory: [Shared Core §SC-1](../../architecture/system/shared-core.md#the-parity-rule), behavior-defining logic implemented once, consumed through each platform's adapter.

## One panel structure

Both platforms render the same panel markup. The single shared fragment ([`views.html`](../../../packages/shared/views/views.html)) is injected into each platform's document shell at build time ([one fragment, two shells](../../architecture/system/shared-core.md#shared-views--one-fragment-two-shells)), styled by the shared stylesheet and populated by the shared rendering functions. The views are:

- the projects list;
- the new-project and new-recording forms;
- the project view (recordings, export, send);
- the recording view (step context input, captured actions, step list);
- step history;
- step detail;
- the dispatch confirmation and result views;
- the recording selector;
- the sync resolution view;
- Settings.

Beside the views the fragment holds the panel's own dialog and notice ([Shared Core](../../architecture/system/shared-core.md#the-panels-own-dialog-and-notice)). The theme option reads "Follow browser" on the extension and "Follow system" on the desktop ([Shared Core](../../architecture/system/shared-core.md#shared-views--one-fragment-two-shells)).

## The same workflow verbs

The authoring workflow is one design. The user guides document it once, and the desktop guide defers to the extension guide for the shared flows:

| Verb       | What it is                                                                                                          | Owned by                                                                                                                  |
| ---------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| **record** | Create a project and recording; captured actions accumulate in the recording as pending until committed or cleared. | [Extension guide](../../user/extension.md#record-steps); [desktop guide](../../user/desktop-windows.md#record-a-workflow) |
| **commit** | Pair the pending actions with step context — narration or action/validation — into a step.                          | [Extension guide](../../user/extension.md#record-steps); modes: [Positioning](../../requirements/business/positioning.md) |
| **edit**   | Re-record, view history, soft-delete, reorder committed steps.                                                      | [Extension guide](../../user/extension.md#edit-steps)                                                                     |
| **export** | Write (and import back) a `.docent.json` file.                                                                      | [Extension guide](../../user/extension.md#export)                                                                         |
| **send**   | Dispatch recordings to a configured endpoint.                                                                       | [Extension guide](../../user/extension.md#send); [Dispatch Protocol](../../api/dispatch.md)                               |
| **sync**   | Keep projects in step with a sync server.                                                                           | [Extension guide](../../user/extension.md#sync); [Sync Protocol](../../api/sync-protocol.md)                              |

The behavior behind every verb is the shared layer's: the session model, import acceptance, dispatch delivery, the sync cycle, and the step/action rendering ([what the shared layer contains](../../architecture/system/shared-core.md#what-the-shared-layer-contains)).

## Keyboard and focus

Three things that are done by clicking or dragging also have a
keyboard path. The project title and the recording title take focus and
rename on Enter or Space, as a click does. The step's text, which opens the
step's recorded actions, takes focus and opens them on Enter or Space. A
focused step's text moves the step up or down one place on Alt+Up and
Alt+Down, as a drag does; focus stays on the moved step, which stays in
view, and a status region says its new place ("Step 2 moved to place 1 of
3").

Focus is where the person carries on, by one rule in both panels
([`panel-focus.js`](../../../packages/shared/panel-focus.js)):

- **A view the person opens** has focus on its first field, or on the control
  it starts from, never one that deletes or discards:

  | View                                                                                    | Focus starts on                                                     |
  | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
  | Projects list                                                                           | + New                                                               |
  | New project, New recording                                                              | The name, so it can be typed at once                                |
  | Project                                                                                 | + New recording                                                     |
  | Recording                                                                               | "What are you about to do?", or the chosen step type in simple mode |
  | Choice of recordings to dispatch                                                        | Send all, which opens the confirmation                              |
  | Dispatch confirmation                                                                   | Send                                                                |
  | A step's actions, its history, Settings, a dispatch's result, a sync review or conflict | Back                                                                |

- **Going back** returns focus to the control the person left from: the row
  of the project or recording just open, a step's text, its History, its
  Re-record, a review or conflict badge, or the Settings button. Where that
  row is gone, the row in its place has it.
- **A press that takes its own control away, or leads on**, passes focus on:

  | What the person did                                       | Focus is on                                                                                                                          |
  | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
  | Pressed a control that waits while it works, as Sync does | That control again, when it is done                                                                                                  |
  | Deleted a row                                             | The row that takes its place, or the one before where it was the last: on Open, the step's text or the metadata key, never on Delete |
  | Deleted the last row left                                 | The control the view starts on, or + Add for metadata                                                                                |
  | Pressed Done this step or Re-record                       | The control a recording starts on                                                                                                    |
  | Pressed + Add under Metadata                              | The new key                                                                                                                          |
  | Read a message or dismissed the notice                    | Where the press the message is about leads, and otherwise the control the person came from                                           |
  | Read a message at startup                                 | The control the first view starts on                                                                                                 |

- **An address or a port that is refused** has focus in its field, which is
  marked invalid and names the error's text as its description.
- **A redraw the person did not ask for**, after a sync for example, keeps
  focus on the same control, the cursor at its place in the text and the
  panel scrolled where it was.
- **Focus moves only as an answer to the person's own action or to keep the
  control they were on**, and only while the panel has the keyboard, so it is
  never taken from another window; a move due meanwhile is made when the
  person returns to the panel. Focus the person moved stays, and where nothing
  had focus a redraw gives it to nothing. A key press works only the control
  it went down on, not the one focus moves to, however long it is held.

## The deliberate platform differences

Each difference is owned by a document:

- **Capture source and target selection.** The extension captures the browser. The desktop captures native Windows applications and adds one workflow step, selecting a target application ([desktop guide](../../user/desktop-windows.md#record-a-workflow)). The capture layers themselves are platform-native and governed by their own documents ([extension](../../architecture/application/extension/capture-principles.md), [desktop](../../architecture/application/desktop/windows/capture-principles.md)). Their exception lists hold departures as well as differences that come from the platforms themselves (core CP-19), and are paired subject by subject in [Capture Principles](../../architecture/system/capture-principles.md#the-two-exception-lists-by-subject).
- **One panel or several.** Each browser window has its own side panel, while capture is one per browser ([extension guide](../../user/extension.md#side-panels-in-two-windows)). The desktop app has one window.
- **File dialogs.** The desktop opens native save/open dialogs from the Rust shell ([application shell — command surface](../../architecture/application/desktop/windows/application-shell.md#the-command-surface)). The extension uses the browser's download and file-picker flows. The adapter's `hasNativeFileDialog` capability flag selects the flow ([the adapter seam](../../architecture/system/shared-core.md#the-adapter-seam)).
- **Tray keep-alive.** With Auto-sync on, closing the desktop window hides it to the system tray so background cycles keep running ([application shell — keep-alive](../../architecture/application/desktop/windows/application-shell.md#background-auto-sync-keep-alive); [desktop guide — Sync](../../user/desktop-windows.md#sync)). The extension's background context is its service worker ([extension runtime](../../architecture/application/extension/runtime.md)).
- **Pending-buffer persistence.** The extension persists the pending capture buffer. It survives a worker suspension and a browser restart. The desktop holds it in memory, and quitting discards uncommitted actions. Owned by [Persistence](../../architecture/system/persistence.md#deliberately-ephemeral-state).
- **Storage pressure.** The extension pauses capture and shows a banner when `chrome.storage.local` nears its quota, with a **Keep recording** control ([extension ECP-11](../../architecture/application/extension/capture-principles.md#storage-pressure)). The desktop's session file has no quota and no such pause ([Persistence](../../architecture/system/persistence.md#deliberately-ephemeral-state)).
- **Local control.** The extension's panel carries a header control, a setup group and an indicator for the opt-in channel. Through it a local process runs the panel's structuring actions and, when the person ticks the setup group's export checkbox, exports the open project, which the indicator then shows. The desktop has no such channel ([Local Control Channel](../../api/control-channel.md)).
- **Self-capture exclusion.** The desktop offers a setting that keeps its own process (its window and the dialogs it opens) out of a recording, because its hooks see every window. The extension's recorder is never injected into its own panel ([desktop guide](../../user/desktop-windows.md#which-programs-are-recorded)).
- **Which files an app imports.** Each app imports only files its own platform made ([Session Format — Import acceptance](../../technical/session-format.md#import-acceptance)).
- **Where the data lives.** The extension keeps its model in `chrome.storage`. The desktop keeps it in a session file, with the API keys in the operating system's credential store ([Persistence](../../architecture/system/persistence.md)).
- **The API key across a restart.** The extension's stored API keys read as "not configured" after a browser restart and are re-entered; Persistence states the consequence for Auto-sync. The desktop's keys persist in the credential store ([Persistence — deliberately ephemeral state](../../architecture/system/persistence.md#deliberately-ephemeral-state)).
