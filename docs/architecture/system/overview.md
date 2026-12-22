# Architecture Overview

A map of Docent as a whole: what is around it, which parts it is made of, where each piece of state lives, and the two flows most of the code serves. It is the place to start reading and the place to come back to when a detail has to be put in context.

This document orients. It states nothing about Docent's behavior that another document does not own: every figure and table is drawn from the documents named in the "Drawn from" line under it. Where this document and an owning document differ, the owning document is right and this one is corrected ([Keeping this document true](#keeping-this-document-true)).

The words used throughout: a **project** holds **recordings**, a recording holds **steps**, and a step holds the **actions** captured for it together with the **step context** the person gave it ([Session Format](../../technical/session-format.md#overview); the two step-context modes are in [Product Positioning](../../requirements/business/positioning.md)).

---

## Docent and what is around it

Docent is two applications. Each records one kind of program and talks to its own surroundings.

### The Chrome extension and what is around it

```mermaid
flowchart TB
    person([Person])
    pages[Web pages in the browser]
    ext[Chrome extension]
    local[Local process on the same machine]
    extfile[("Extension .docent.json file")]
    endpoint[HTTP endpoint the person configured]
    server[Sync server the person hosts]

    person -->|demonstrates a workflow| pages
    pages -.->|user actions observed| ext
    ext <-->|control channel, opt-in| local
    ext <-->|export and import| extfile
    ext -->|dispatch| endpoint
    ext <-->|sync| server
```

### The desktop application and what is around it

```mermaid
flowchart TB
    person([Person])
    apps[Windows applications]
    desk["Desktop application (Windows)"]
    deskfile[("Desktop .docent.json file")]
    endpoint[HTTP endpoint the person configured]
    server[Sync server the person hosts]

    person -->|demonstrates a workflow| apps
    apps -.->|user actions observed| desk
    desk <-->|export and import| deskfile
    desk -->|dispatch| endpoint
    desk <-->|sync| server
```

The person also works in Docent's own panel on either platform: there they start and stop capture, add each step's context and commit the step.

Each boundary is defined by data, and the document that defines it is its owner:

| Boundary        | What crosses it                                                                                                                                                   | Defined by                                                                                                                  |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Observation     | What the person did in a page or an application, as the capture rules admit it                                                                                    | [Capture Principles](capture-principles.md)                                                                                 |
| The file        | A project with its recordings, exported or imported as `.docent.json`. The format is per platform, and each platform imports only the files its own platform made | The per-platform [JSON Schemas](../../../schemas/), with [Session Format](../../technical/session-format.md) as orientation |
| Dispatch        | One HTTP POST of chosen recordings to the configured endpoint                                                                                                     | [Dispatch Protocol](../../api/dispatch.md)                                                                                  |
| Sync            | Whole projects, pulled from and pushed to a server that stores and returns them. A client skips a pulled project that another platform made                       | [Sync Protocol](../../api/sync-protocol.md)                                                                                 |
| Control channel | Commands from a paired local process to the extension's panel and their results back, the open project's export among them when the person allowed it at turn-on  | [Local Control Channel](../../api/control-channel.md)                                                                       |

The control channel exists on the extension only. Dispatch and sync follow one protocol on both platforms. Further deliberate differences between the platforms are listed in the [index of deliberate differences](../../design/ui_ux/shared-interaction-model.md#the-deliberate-platform-differences).

Drawn from: the documents in the table's last column; [Session Format SF-13](../../technical/session-format.md#import-acceptance) (which files a platform imports); [Sync Protocol SP-1 and SP-8](../../api/sync-protocol.md#pull-phase) (the server's part, a pulled project of another platform); [Local Control Channel](../../api/control-channel.md#overview) (Overview).

---

## The parts

Each platform has its own parts. Both run the shared core.

### The extension's parts

```mermaid
flowchart TB
    rec[Recorder<br/>content script in each recorded frame]
    sw[Service worker<br/>owns the model, runs sync]
    cs[(chrome.storage)]
    sp[Side panel<br/>the UI]
    rec -->|APPEND_ACTION| sw
    sw -->|writes model, pending buffer, sync state| cs
    cs -.->|watched keys| sp
    sp -->|panel protocol requests| sw
    sp -->|writes settings| cs
```

### The desktop application's parts

```mermaid
flowchart TB
    cap[Capture layer<br/>Rust: input hooks, UI Automation workers]
    ad[Platform adapter<br/>holds the pending list]
    dp[Panel in the webview<br/>the UI, owns the model, runs sync]
    cmd[Commands<br/>Rust: capture control, session, HTTP]
    sf[(session.json)]
    cm[(Windows Credential Manager)]
    cap -->|capture:action events| ad
    ad -->|pending actions| dp
    dp -->|invoke| cmd
    cmd --> sf
    cmd --> cm
```

### What both run

The shared core holds the session model with export and import, the sensitive-field detection, the sync client, the dispatch core, and the panel's views and rendering. In the extension the service worker and the side panel run it; in the desktop application the panel and the platform adapter do.

The behavior that must be the same on both platforms is written once, in `packages/shared/`, and copied into each platform package at build time. The shared code reaches each platform's facilities through that platform's adapter ([Shared Core](shared-core.md)).

| Part                      | Code                                                        | Owning document                                                                                                                                                                                         |
| ------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shared core               | `packages/shared/`                                          | [Shared Core](shared-core.md)                                                                                                                                                                           |
| Extension recorder        | `packages/extension/content/`                               | [Extension capture](../application/extension/capture-principles.md)                                                                                                                                     |
| Extension worker          | `packages/extension/background/`, `packages/extension/lib/` | [Extension runtime](../application/extension/runtime.md)                                                                                                                                                |
| Extension side panel      | `packages/extension/sidepanel/`                             | [Extension runtime](../application/extension/runtime.md), [Shared interaction model](../../design/ui_ux/shared-interaction-model.md)                                                                    |
| Desktop capture layer     | `packages/desktop/src-tauri/src/capture/`                   | [Desktop capture](../application/desktop/windows/capture-principles.md), [capture pipeline](../application/desktop/windows/capture-pipeline.md), [capture seam](../application/desktop/capture-seam.md) |
| Desktop commands          | `packages/desktop/src-tauri/src/`                           | [Desktop application shell](../application/desktop/windows/application-shell.md)                                                                                                                        |
| Desktop panel and adapter | `packages/desktop/src/`                                     | [Desktop application shell](../application/desktop/windows/application-shell.md), [Shared interaction model](../../design/ui_ux/shared-interaction-model.md)                                            |
| Format                    | `schemas/`                                                  | The per-platform [JSON Schemas](../../../schemas/), with [Session Format](../../technical/session-format.md) as orientation                                                                             |
| Reference implementations | `reference-implementations/`                                | [Reference implementations](../../../reference-implementations/README.md)                                                                                                                               |

The two platforms do the same jobs in different places:

| Job                         | Extension                                                                                                  | Desktop                                                                                                      |
| --------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Holds and changes the model | Service worker                                                                                             | Panel                                                                                                        |
| Captures user actions       | Recorder in each frame, and the worker for the browser's own controls                                      | Capture layer                                                                                                |
| Masks sensitive values      | Recorder for password fields and the entries it writes, then the service worker before an action is stored | Capture layer for password fields, then the platform adapter for every other element, as each action arrives |
| Runs a sync cycle           | Service worker                                                                                             | Panel                                                                                                        |
| Keeps automatic sync alive  | A browser alarm that wakes the worker                                                                      | The hidden window, with the tray icon as the way back                                                        |
| Sends a dispatch            | Side panel                                                                                                 | Panel                                                                                                        |
| Issues HTTP requests        | `fetch`, under the extension's host permissions                                                            | The native `sync_http_request` command                                                                       |

Drawn from: [Shared Core](shared-core.md#the-adapter-seam) (What the shared layer contains, The adapter seam); [Extension runtime](../application/extension/runtime.md#components) (Components, Startup, Capture path, Panel protocol, Storage keys and write ownership); [Extension capture ECP-9](../application/extension/capture-principles.md#sensitive-value-redaction); [Desktop application shell](../application/desktop/windows/application-shell.md#components) (Components, Session Persistence, Background Auto-Sync Keep-Alive, Native HTTP Transport); [Desktop capture DCP-11](../application/desktop/windows/capture-principles.md#sensitive-value-redaction); [Persistence](persistence.md).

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
| Captured actions not yet in a step             | `chrome.storage.local` (the pending buffer)                                               | Service worker |
| Endpoint settings, theme, default context mode | `chrome.storage.local`                                                                    | Side panel     |
| API keys                                       | `chrome.storage.local`, encrypted; the key that decrypts them in `chrome.storage.session` | Side panel     |
| Sync state                                     | `chrome.storage.local`                                                                    | Service worker |

The worker also keeps copies of some stored keys in its memory, each safe to lose when the browser suspends it ([Extension runtime ERT-1](../application/extension/runtime.md#lifecycle-and-the-persisted-state-model)).

An extension panel never changes the model itself. It sends a request to the service worker and redraws from the answer and from the storage keys it watches. Several panels can be open at once, and each shows a project of its own. Capture is one per browser and goes to the recording last opened or created in any panel.

### Desktop

| State                                          | Working copy                         | Persisted in                            | Changed by                                                                                                |
| ---------------------------------------------- | ------------------------------------ | --------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Projects, recordings and their steps           | Panel memory                         | `session.json`                          | Panel, saved through `save_state`                                                                         |
| The recording that captured actions go to      | Panel memory                         | Not persisted                           | Panel                                                                                                     |
| What the panel shows                           | Panel memory (one window)            | Not persisted                           | Panel                                                                                                     |
| Whether capture is on                          | Panel memory and the capture backend | Not persisted                           | Panel, through the capture commands                                                                       |
| Captured actions not yet in a step             | Platform adapter memory              | Not persisted                           | Platform adapter; the panel empties it at a commit                                                        |
| Endpoint settings, theme, default context mode | Panel memory                         | `session.json`                          | Platform adapter and panel, both through `save_state`                                                     |
| API keys                                       | Panel memory                         | Windows Credential Manager              | Platform adapter and panel; the `save_state` command moves them out of the file into the credential store |
| Sync state                                     | Panel memory                         | `session.json` (the `syncState` member) | Panel, saved through `save_state`                                                                         |

The desktop panel holds the model's working copy and saves the whole session after each change. Why the two platforms keep pending actions differently is stated in [Persistence](persistence.md#deliberately-ephemeral-state).

On both platforms the sync state is the client's own record: what it last agreed on with the server, and the reviews and conflicts that wait for the person among the rest ([Sync Protocol SP-19](../../api/sync-protocol.md#cycle-atomicity-and-halt-outcomes)). The server stores and returns projects and holds no such state ([Sync Protocol SP-1](../../api/sync-protocol.md)).

Drawn from: [Persistence](persistence.md); [Extension runtime ERT-1, ERT-3 and Panel protocol](../application/extension/runtime.md#storage-keys-and-write-ownership); [Desktop application shell DSH-2 and DSH-3](../application/desktop/windows/application-shell.md#session-persistence) (Session Persistence); [Shared Core](shared-core.md#the-adapter-seam) (The adapter seam); [Sync Protocol SP-1 and SP-19](../../api/sync-protocol.md#cycle-atomicity-and-halt-outcomes).

---

## From a user action to a recorded step

A captured action first waits in the pending list. It becomes part of the recording when the person commits the step it belongs to. Both figures show a commit made while capture is on.

### In the extension

```mermaid
sequenceDiagram
    actor Person
    participant Recorder as Recorder in the page
    participant Worker as Service worker
    participant Store as chrome.storage.local
    participant Panel as Side panel

    Person->>Recorder: Acts in the page
    Recorder->>Worker: APPEND_ACTION, password values already masked
    Worker->>Worker: Check the sending frame, stamp the context, mask sensitive values
    Worker->>Store: Append to the pending buffer
    Store-->>Panel: Change signal, the live list shows the action
    Person->>Panel: Adds step context and commits the step
    Panel->>Worker: RECORDING_STOP
    Worker->>Recorder: END_TYPING
    Recorder->>Worker: APPEND_ACTION for typing not yet written
    Panel->>Worker: STEP_COMMIT
    Worker->>Store: Step added to the model, pending buffer emptied
    Worker-->>Panel: The committed step
```

Drawn from: [Extension runtime](../application/extension/runtime.md#capture-path) (Capture path, Panel protocol, Storage keys and write ownership, Change signals); [Extension capture ECP-3, ECP-9 and ECP-15](../application/extension/capture-principles.md).

### In the desktop application

```mermaid
sequenceDiagram
    actor Person
    participant Capture as Capture layer
    participant Adapter as Platform adapter
    participant Panel as Panel
    participant Commands as Commands
    participant File as session.json

    Person->>Capture: Acts in the target application
    Capture->>Capture: Give the event its place in the order, describe the element, build the action, mask password values
    Capture->>Adapter: capture:action
    Adapter->>Adapter: Put the action in its place, mask sensitive values
    Adapter-->>Panel: The live list shows the action
    Person->>Panel: Adds step context and commits the step
    Panel->>Commands: stop_capture
    Capture->>Adapter: capture:action for actions still under way, then barrier_complete
    Panel->>Panel: Step added to the model, pending list emptied
    Panel->>Commands: save_state
    Commands->>File: Write a temporary file, then replace the session file
```

With capture off, the panel calls `commit_barrier` in place of `stop_capture`.

Drawn from: [Desktop capture pipeline](../application/desktop/windows/capture-pipeline.md#stages) (Stages, The commit flush barrier); [Desktop capture DCP-1, DCP-2 and DCP-11](../application/desktop/windows/capture-principles.md); [Desktop application shell](../application/desktop/windows/application-shell.md#the-command-surface) (The Command Surface, Session Persistence).

---

## A sync cycle

The same shared sync client runs on both platforms. Its host is the part that holds the model: the service worker in the extension, the panel in the desktop application. A cycle starts from the Sync button or from automatic sync.

```mermaid
sequenceDiagram
    participant Host as Host of the model
    participant Client as Shared sync client
    participant State as Sync state
    participant Server as Sync server

    Host->>Client: Run a cycle
    Client->>Host: Is capture running? Which recordings are open or hold pending actions?
    Note over Host,Client: A running capture stops the cycle, here and in the reconcile step
    rect rgba(128, 128, 128, 0.12)
        Note over Client,Server: Pull
        Client->>Server: GET /projects
        Client->>Server: GET /projects/:id for each project
    end
    rect rgba(128, 128, 128, 0.12)
        Note over Host,State: Reconcile step, nothing the person does comes in between
        Client->>Host: Ask the same questions again, read the local projects
        Client->>State: Read
        Client->>Client: Reconcile each project and recording against the last agreed state
        Client->>Host: Put the reconciled projects in place
        Client->>State: Save
    end
    rect rgba(128, 128, 128, 0.12)
        Note over Client,Server: Push
        Client->>Server: PUT /projects/:id for each project that must reach the server
    end
    Client-->>Host: Result, with what is left for the person
```

What a cycle leaves for the person is stated in the Sync Protocol: a review or a conflict in its [reconcile phase](../../api/sync-protocol.md#reconcile-phase), a recording the cycle left out in [SP-7](../../api/sync-protocol.md#sync-behavior). The panel shows a review or a conflict as an attention badge and reports a recording left out in its own notice ([Sync resolution UI](../../design/ui_ux/sync-resolution-ui.md)).

Drawn from: [Sync Protocol](../../api/sync-protocol.md#sync-behavior) (Overview; Sync Behavior with SP-6 and SP-7; Pull phase; Reconcile phase; Push phase; SP-19; Automatic sync); [Shared Core](shared-core.md#the-adapter-seam) (the sync-state store, live state and sync trigger seams); [Extension runtime](../application/extension/runtime.md#panel-protocol) (Panel protocol); [Desktop application shell](../application/desktop/windows/application-shell.md#background-auto-sync-keep-alive) (Background Auto-Sync Keep-Alive).

---

## Keeping this document true

No check in CI holds this document to its owning documents, and the [area map](../../../scripts/area-map.json) places it in no code area's doc set, so a pull request that changes code is not shown this document by the docs-disposition check. It is kept true by hand:

- **Who and when.** The author of a change that adds, renames, moves or removes something an owning document names (a part, a message type, a command, a storage area, a flow between parts, where a piece of state is held or who changes it) reads the section of this document that shows it, and searches this document for each name in the same change:

  ```sh
  git grep -n "<the name>" docs/architecture/system/overview.md
  ```

- **What a hit means.** Each figure and table has a "Drawn from" line under it. A hit above a line that names the changed section is corrected in the same pull request.
- **Where it is recorded.** The pull request's change record says in one line what the change did to this document, or that it left it as it is.
- **What would let a script ask.** With this document in the doc sets of the code areas it describes, the docs-disposition check would ask every change to those areas for a line about it.
- **Names are spelled as the owning document spells them**, so the search finds them. A figure shows only parts, stores and messages an owning document names.
- **A figure stays small.** One figure answers one question with about six boxes, seven at most. A figure that needs more is split.
- **A figure is looked at before it lands.** The layout is automatic, so the author and the reviewer each look at the rendered figure, at the width GitHub's page gives it and at a phone's width: no line or label may cover another so that the meaning is lost, and the text reads without zooming. At a phone's width a figure up to three boxes wide reads as it is; a wider one, and a flow drawn as lanes side by side, reads once opened and turned. A figure that fails is split or laid out again.
- **The figures are text.** They are [Mermaid](https://mermaid.js.org/) blocks, which GitHub renders, so a change to a figure is reviewed as a diff like any other line.
- **Detail stays in the owning document.** A fact that needs more than a row or an arrow belongs there, with a link from here.
