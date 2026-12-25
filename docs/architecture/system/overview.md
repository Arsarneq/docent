# Architecture Overview

A map of Docent as a whole: what is around it, which parts it is made of, where each piece of state lives, and the two flows most of the code serves. It is the place to start reading and the place to come back to when a detail has to be put in context.

This document orients. It states nothing about Docent's behavior that another document does not own: every figure and table is drawn from the documents named in the "Drawn from" line under it. Where this document and an owning document differ, the owning document is right and this one is corrected ([Keeping this document true](#keeping-this-document-true)).

The words used throughout: a **project** holds **recordings**, a recording holds **steps**, and a step holds the **actions** captured for it together with the **step context** the person gave it ([Session Format](../../technical/session-format.md#overview); the two step-context modes are in [Product Positioning](../../requirements/business/positioning.md)).

---

## Docent and what is around it

![The person demonstrates a workflow in web pages, on the browser's own controls and in Windows applications. The Chrome extension captures the user actions in the browser and the desktop application those in the applications. The extension talks to a local process over the opt-in control channel. Each of the two exports to and imports from its own .docent.json file, dispatches to the HTTP endpoint the person configured and syncs with the sync server the person hosts](figures/context.png)

The person also works in Docent's own panel on either platform: there they start and stop capture, add each step's context and commit the step.

Each boundary is defined by data, and the document that defines it is its owner:

| Boundary        | What crosses it                                                                                                                                                   | Defined by                                                                                                                  |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Capture         | What the person did in the browser or in an application, as the capture rules admit it                                                                            | [Capture Principles](capture-principles.md)                                                                                 |
| The file        | A project with its recordings, exported or imported as `.docent.json`. The format is per platform, and each platform imports only the files its own platform made | The per-platform [JSON Schemas](../../../schemas/), with [Session Format](../../technical/session-format.md) as orientation |
| Dispatch        | One HTTP POST of chosen recordings to the configured endpoint                                                                                                     | [Dispatch Protocol](../../api/dispatch.md)                                                                                  |
| Sync            | Whole projects, pulled from and pushed to a server that stores and returns them. A client skips a pulled project that another platform made                       | [Sync Protocol](../../api/sync-protocol.md)                                                                                 |
| Control channel | Commands from a paired local process to the extension's panel and their results back, the open project's export among them when the person allowed it at turn-on  | [Local Control Channel](../../api/control-channel.md)                                                                       |

The control channel exists on the extension only. Dispatch and sync follow one protocol on both platforms. Further deliberate differences between the platforms are listed in the [index of deliberate differences](../../design/ui_ux/shared-interaction-model.md#the-deliberate-platform-differences).

Drawn from: the documents in the table's last column; [Extension capture ECP-7](../application/extension/capture-principles.md#browser-chrome-proxies) (the browser's own controls); [Session Format SF-13](../../technical/session-format.md#import-acceptance) (which files a platform imports); [Sync Protocol SP-1 and SP-8](../../api/sync-protocol.md#pull-phase) (the server's part, a pulled project of another platform); [Local Control Channel](../../api/control-channel.md#overview) (Overview).

---

## The parts

Each platform has its own parts. Both run the shared core.

### The extension's parts

![The recorder sends APPEND_ACTION and the other capture-path messages to the service worker and writes the time of the last user action to chrome.storage. The service worker sends the recorder END_TYPING and HELD_KEY_REPORTS, and sends the side panel its answers and SYNC_CYCLE_ENDED. It writes the model, the capture flag, the captured actions and the sync state, among its keys, to chrome.storage, reads from it and watches keys there. The recorder reads there whether capture is on. The side panel reads from chrome.storage, watches keys there and writes settings. It sends panel protocol requests to the service worker, and reports its view to it on the docent-panel port](figures/extension.png)

### The desktop application's parts

![The capture layer sends capture:action events to the platform adapter, and the adapter gives the pending actions to the panel in the webview. The panel calls the adapter: the adapter seam, the pending actions, and to stop capture and wait for barrier_complete. The adapter invokes the commands stop_capture, commit_barrier, load_state, save_state and sync_http_request, and the panel invokes every command but commit_barrier and sync_http_request. The commands call the capture layer through the capture seam, to start and stop it among other calls, and read and write session.json and the Windows Credential Manager](figures/desktop.png)

### What both run

The shared core holds the session model with export and import, the sensitive-field detection, the sync client, the dispatch core, and the panel's views and rendering. In the extension the service worker and the side panel run it; in the desktop application the panel and the platform adapter do.

The behavior that must be the same on both platforms is written once, in `packages/shared/`, and copied into each platform package at build time. The shared code reaches each platform's facilities through that platform's adapter ([Shared Core](shared-core.md)).

| Part                      | Code                                                        | Owning document                                                                                                                                                                                         |
| ------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shared core               | `packages/shared/`                                          | [Shared Core](shared-core.md)                                                                                                                                                                           |
| Extension recorder        | `packages/extension/content/`                               | [Extension capture](../application/extension/capture-principles.md)                                                                                                                                     |
| Extension worker          | `packages/extension/background/`, `packages/extension/lib/` | [Extension runtime](../application/extension/runtime.md)                                                                                                                                                |
| Extension side panel      | `packages/extension/sidepanel/`                             | [Extension runtime](../application/extension/runtime.md), [Shared interaction model](../../design/ui_ux/shared-interaction-model.md), [Local Control Channel](../../api/control-channel.md)             |
| Desktop capture layer     | `packages/desktop/src-tauri/src/capture/`                   | [Desktop capture](../application/desktop/windows/capture-principles.md), [capture pipeline](../application/desktop/windows/capture-pipeline.md), [capture seam](../application/desktop/capture-seam.md) |
| Desktop commands          | `packages/desktop/src-tauri/src/`                           | [Desktop application shell](../application/desktop/windows/application-shell.md)                                                                                                                        |
| Desktop panel and adapter | `packages/desktop/src/`                                     | [Desktop application shell](../application/desktop/windows/application-shell.md), [Shared interaction model](../../design/ui_ux/shared-interaction-model.md)                                            |
| Format                    | `schemas/`                                                  | The per-platform [JSON Schemas](../../../schemas/), with [Session Format](../../technical/session-format.md) as orientation                                                                             |
| Reference implementations | `reference-implementations/`                                | [Reference implementations](../../../reference-implementations/README.md)                                                                                                                               |

The two platforms do the same jobs in different places:

| Job                         | Extension                                                                                                  | Desktop                                                                                                      |
| --------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Holds and changes the model | Service worker                                                                                             | Panel                                                                                                        |
| Captures user actions       | Recorder in each frame, and the worker for the browser's tab and navigation events                         | Capture layer                                                                                                |
| Masks sensitive values      | Recorder for password fields and the entries it writes, then the service worker before an action is stored | Capture layer for password fields, then the platform adapter for every other element, as each action arrives |
| Runs a sync cycle           | Service worker                                                                                             | Panel                                                                                                        |
| Keeps automatic sync alive  | A browser alarm that wakes the worker                                                                      | The hidden window, with the tray icon as the way back                                                        |
| Sends a dispatch            | Side panel                                                                                                 | Panel                                                                                                        |
| Issues HTTP requests        | `fetch`, under the extension's host permissions                                                            | The native `sync_http_request` command                                                                       |

Drawn from: [Shared Core](shared-core.md#the-adapter-seam) (What the shared layer contains, The adapter seam); [Extension runtime](../application/extension/runtime.md#components) (Components, Startup, Message protocol, Capture path, Panel protocol, Storage keys and write ownership, Change signals); [Extension capture ECP-7](../application/extension/capture-principles.md#browser-chrome-proxies); [Extension capture ECP-9](../application/extension/capture-principles.md#sensitive-value-redaction); [Desktop application shell](../application/desktop/windows/application-shell.md#components) (Components, The Command Surface, Session Persistence, Background Auto-Sync Keep-Alive, Native HTTP Transport); [Desktop capture seam](../application/desktop/capture-seam.md#the-seam-capturelayer) (The seam); [Desktop capture DCP-11](../application/desktop/windows/capture-principles.md#sensitive-value-redaction); [Persistence](persistence.md).

---

## Where each piece of state lives

For each piece of state the tables name where it is held and which part changes it. Every other part reads it or asks that part to change it.

### Extension

| State                                          | Held in                                                                                   | Changed by     |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------- | -------------- |
| Projects, recordings and their steps           | `chrome.storage.local`                                                                    | Service worker |
| The recording that captured actions go to      | `chrome.storage.local` (the active ids)                                                   | Service worker |
| What a panel shows                             | That panel's memory, reported to the worker on the panel's port                           | That panel     |
| Whether capture is on                          | `chrome.storage.local` (the `recording` flag)                                             | Service worker |
| Captured actions not yet in a step             | `chrome.storage.local` (the pending buffer, and the waiting actions, by recording)        | Service worker |
| When the person last acted in a page           | `chrome.storage.local` (`lastUserActionTimestamp`)                                        | Recorder       |
| Endpoint settings, theme, default context mode | `chrome.storage.local`                                                                    | Side panel     |
| API keys                                       | `chrome.storage.local`, encrypted; the key that decrypts them in `chrome.storage.session` | Side panel     |
| Sync state                                     | `chrome.storage.local`                                                                    | Service worker |

The complete list of the extension's storage keys, with each key's writers, is [Extension runtime ERT-3](../application/extension/runtime.md#storage-keys-and-write-ownership). The worker also keeps copies of some stored keys in its memory, each safe to lose when the browser suspends it ([Extension runtime ERT-1](../application/extension/runtime.md#lifecycle-and-the-persisted-state-model)).

An extension panel never changes the model itself. It sends a request to the service worker and redraws from the answer and from the storage keys it watches. Several panels can be open at once, and each shows a project of its own. Capture is one per browser and goes to the recording last opened or created in any panel.

### Desktop

| State                                          | Working copy                                                                                                       | Persisted in                            | Changed by                                                                                                                                        |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Projects, recordings and their steps           | Panel memory                                                                                                       | `session.json`                          | Panel, saved through `save_state`                                                                                                                 |
| The recording that captured actions go to      | Panel memory                                                                                                       | Not persisted                           | Panel                                                                                                                                             |
| What the panel shows                           | Panel memory (one window)                                                                                          | Not persisted                           | Panel                                                                                                                                             |
| Whether capture is on                          | Panel memory and the capture backend                                                                               | Not persisted                           | Panel, through the capture commands                                                                                                               |
| Captured actions not yet in a step             | Platform adapter memory (the pending list, and the actions kept for other recordings or set aside for a re-record) | Not persisted                           | Platform adapter, as actions arrive and as the panel tells it ([Captured actions on the desktop](shared-core.md#captured-actions-on-the-desktop)) |
| Endpoint settings, theme, default context mode | Panel memory                                                                                                       | `session.json`                          | Platform adapter and panel, both through `save_state`                                                                                             |
| API keys                                       | Panel memory                                                                                                       | Windows Credential Manager              | Platform adapter and panel; the `save_state` command moves them out of the file into the credential store                                         |
| Sync state                                     | Panel memory                                                                                                       | `session.json` (the `syncState` member) | Panel, saved through `save_state`                                                                                                                 |

The desktop panel holds the model's working copy and saves the whole session after each change. Why the two platforms keep pending actions differently is stated in [Persistence](persistence.md#deliberately-ephemeral-state).

On both platforms the sync state is the client's own record: what it last agreed on with the server, and the reviews and conflicts that wait for the person among the rest ([Sync Protocol SP-19](../../api/sync-protocol.md#cycle-atomicity-and-halt-outcomes)). The server stores and returns projects and holds no such state ([Sync Protocol SP-1](../../api/sync-protocol.md)).

Drawn from: [Persistence](persistence.md); [Extension runtime ERT-1, ERT-3 and Panel protocol](../application/extension/runtime.md#storage-keys-and-write-ownership); [Desktop application shell DSH-2 and DSH-3](../application/desktop/windows/application-shell.md#session-persistence) (Session Persistence); [Shared Core](shared-core.md#the-adapter-seam) (The adapter seam, Captured actions on the desktop); [Sync Protocol SP-1 and SP-19](../../api/sync-protocol.md#cycle-atomicity-and-halt-outcomes).

---

## From a user action to a recorded step

A captured action first waits in the pending list. It becomes part of the recording when the person commits the step it belongs to. Both figures show a commit made while capture is on.

### In the extension

![The person acts in the page, the recorder sends APPEND_ACTION with password values masked, the service worker checks the sending frame, stamps the context, masks sensitive values and appends to the pending buffer in chrome.storage.local, and the change signal shows the action in the side panel. The person then adds step context and commits in the side panel, the side panel sends RECORDING_STOP, the service worker sends END_TYPING and the recorder answers with typing not yet written, then STEP_COMMIT adds the step to the model and empties the pending buffer, in chrome.storage.local, and returns the committed step](figures/extensionStep.png)

Drawn from: [Extension runtime](../application/extension/runtime.md#capture-path) (Capture path, Panel protocol, Storage keys and write ownership, Change signals); [Extension capture ECP-3, ECP-9 and ECP-15](../application/extension/capture-principles.md).

### In the desktop application

![The person acts in the target application, the capture layer gives the event its place in the order, describes the element, builds the action and masks password values, and sends capture:action to the platform adapter, which puts the action in its place and masks sensitive values, and the live list in the panel shows it. The person then adds step context and commits in the panel. The panel asks the adapter to stop capture and wait for barrier_complete, the adapter invokes stop_capture, and the commands stop the capture layer, which runs the commit flush barrier and sends the actions still under way and then barrier_complete. The adapter gives the panel the pending actions, the panel adds the step to the model and has the adapter empty the pending list. The panel then invokes save_state, and the commands write a temporary file and then replace the session file](figures/desktopStep.png)

With capture off, the adapter invokes `commit_barrier` in place of `stop_capture`: no capture is active, so no barrier runs, and the commit collects the step at once ([Desktop capture DCP-2](../application/desktop/windows/capture-principles.md#architecture)).

Drawn from: [Desktop capture pipeline](../application/desktop/windows/capture-pipeline.md#stages) (Stages, The commit flush barrier); [Desktop capture DCP-1, DCP-2 and DCP-11](../application/desktop/windows/capture-principles.md); [Desktop application shell](../application/desktop/windows/application-shell.md#the-command-surface) (The Command Surface, Session Persistence); [Shared Core](shared-core.md#the-adapter-seam) (The adapter seam, Captured actions on the desktop).

---

## A sync cycle

The same shared sync client runs on both platforms. Its host is the part that holds the model: the service worker in the extension, the panel in the desktop application. A cycle starts from the Sync button or from automatic sync.

![The host of the model asks the shared sync client to run a cycle; the client asks whether capture is running and which recordings are open or hold pending actions, pulls the projects from the server, then in one reconcile step reads the sync state and the local projects, asks again, reconciles, puts the reconciled projects in place and saves the state, then pushes what must reach the server and returns the result](figures/syncCycle.png)

A running capture stops the cycle both where the client first asks and in the reconcile step. Nothing the person does comes in between the parts of the reconcile step.

What a cycle leaves for the person is stated in the Sync Protocol: a review or a conflict in its [reconcile phase](../../api/sync-protocol.md#reconcile-phase), a recording the cycle left out in [SP-7](../../api/sync-protocol.md#sync-behavior). The panel shows a review or a conflict as an attention badge and reports a recording left out in its own notice ([Sync resolution UI](../../design/ui_ux/sync-resolution-ui.md)).

Drawn from: [Sync Protocol](../../api/sync-protocol.md#sync-behavior) (Overview; Sync Behavior with SP-6 and SP-7; Pull phase; Reconcile phase; Push phase; SP-19; Automatic sync); [Shared Core](shared-core.md#the-adapter-seam) (the sync-state store, live state and sync trigger seams); [Extension runtime](../application/extension/runtime.md#panel-protocol) (Panel protocol); [Desktop application shell](../application/desktop/windows/application-shell.md#background-auto-sync-keep-alive) (Background Auto-Sync Keep-Alive).

---

## Keeping this document true

No check in CI holds this document to its owning documents, and the docs-disposition check does not ask about it for a change to application code: the [area map](../../../scripts/area-map.json) places it in the doc set of its own area only. Were this document also in the doc sets of the code areas it describes, the check would ask about it for a change to those areas. When you add, rename, move or remove something an owning document names (a part, a message type, a command, a storage area, a flow between parts, where a piece of state is held or who changes it):

1. Read each section here whose "Drawn from" line or table names the document you changed, whichever of its sections or clauses is cited. Something you added has no name here yet, so that is what finds its place.
2. Search this document and the model its figures are drawn from for the name, the old one too on a rename:

   ```sh
   git grep -n "<the name>" docs/architecture/system/overview.md docs/architecture/system/model
   ```

3. Add what is missing and correct what your change made untrue, in the same pull request: something you added gets its row, or its part or arrow in the model, where the section shows things of its kind. After a change to the model, build the pictures again.

- **Names are spelled as the owning document spells them**, so the search finds them. A figure shows only parts, stores and messages an owning document names.
- **The figures are views of one model.** The model is text, in [`model/`](model/docent.c4), written for [LikeC4](https://likec4.dev/): a part, a store or an arrow between parts is stated once there, and a figure of parts is a view that picks from it. A flow is a view that writes its own steps, in order, between parts the model declares, so a message that changes is corrected in the model's arrow and in each flow that sends it. A change to a figure is a change to the model, reviewed as a diff like any other line. Each picture's alt text, which a screen reader reads in the picture's place, is written in this document and corrected with it.
- **The pictures are built, never drawn by hand.** `npm run build:architecture-figures` draws every view into [`figures/`](figures/) and records beside them what they were drawn from. It runs the pinned version of the tool through `npx`, and the tool draws in a headless Chromium: where that browser is missing, the tool prints the command that installs it. `npm run lint:architecture-figures` fails, in CI too, when the model has changed since the pictures were built, when a picture is not the one the build drew, when a view and its picture do not pair, or when a picture and the documents that show it do not. That check shows that a picture is current, never that a person can make it out: the layout is automatic, so look at each picture the build changed before committing it.
- **Detail stays in the owning document.** A fact that needs more than a row or an arrow belongs there, with a link from here.
