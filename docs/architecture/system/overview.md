# Architecture Overview

A map of Docent as a whole: what is around it, which parts it is made of, where each piece of state lives, and the two flows most of the code serves. It is the place to start reading and the place to come back to when a detail has to be put in context.

This document orients and states no rule of its own. Every figure and table is drawn from the documents named under it, which own the rules. Where this document and an owning document differ, the owning document is right and this one is corrected ([Keeping this document true](#keeping-this-document-true)).

---

## Docent and what is around it

```mermaid
flowchart LR
    person([Person])

    subgraph observed[What is recorded]
        pages[Web pages in the browser]
        apps[Windows applications]
    end

    subgraph docent[Docent]
        ext[Chrome extension]
        desk["Desktop application (Windows)"]
    end

    local[Local process on the same machine]
    file[(".docent.json file")]
    endpoint[HTTP endpoint the person configured]
    server[Sync server the person hosts]

    person -->|demonstrates a workflow| pages
    person -->|demonstrates a workflow| apps
    pages -.->|user actions observed| ext
    apps -.->|user actions observed| desk
    ext -->|control channel, opt-in| local
    ext <-->|export and import| file
    desk <-->|export and import| file
    ext -->|dispatch| endpoint
    desk -->|dispatch| endpoint
    ext <-->|sync| server
    desk <-->|sync| server
```

The person also works in Docent's own panel on either platform: there they start and stop capture, add each step's context and commit the step.

Each boundary is defined by data, and the document that defines it is its owner:

| Boundary        | What crosses it                                                                          | Defined by                                                                                                                  |
| --------------- | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Observation     | What the person did in a page or an application, as the capture rules admit it           | [Capture Principles](capture-principles.md)                                                                                 |
| The file        | A project with its recordings, exported or imported as `.docent.json`                    | The per-platform [JSON Schemas](../../../schemas/), with [Session Format](../../technical/session-format.md) as orientation |
| Dispatch        | One HTTP POST of chosen recordings to the configured endpoint                            | [Dispatch Protocol](../../api/dispatch.md)                                                                                  |
| Sync            | Whole projects, pulled from and pushed to a server that stores and returns them          | [Sync Protocol](../../api/sync-protocol.md)                                                                                 |
| Control channel | Commands from a paired local process to the extension's panel, over a loopback WebSocket | [Local Control Channel](../../api/control-channel.md)                                                                       |

The control channel exists on the extension only. Everything else is the same on both platforms.

---

## The parts

```mermaid
flowchart TB
    subgraph ext[Chrome extension]
        rec[Recorder<br/>content script in each recorded frame]
        sw[Service worker<br/>owns the model, runs sync]
        sp[Side panel<br/>the UI]
        cs[(chrome.storage)]
        rec -->|APPEND_ACTION| sw
        sp -->|panel protocol requests| sw
        sw -->|writes model, pending buffer, sync state| cs
        cs -.->|watched keys| sp
    end

    subgraph desk[Desktop application]
        cap[Capture layer<br/>Rust: input hooks, UI Automation workers]
        cmd[Commands<br/>Rust: capture control, session, HTTP]
        dp[Panel in the webview<br/>the UI, owns the model, runs sync]
        sf[(session.json)]
        cm[(Windows Credential Manager)]
        cap -->|capture:action events| dp
        dp -->|invoke| cmd
        cmd --> sf
        cmd --> cm
    end

    subgraph shared[Shared core]
        sh[Session model, export and import<br/>sensitive-field detection<br/>sync client, dispatch core<br/>panel views and rendering]
    end

    sw -.->|runs| sh
    sp -.->|runs| sh
    dp -.->|runs| sh
```

The behavior that must be the same on both platforms is written once, in `packages/shared/`, and copied into each platform package at build time. Each platform reaches its own facilities through a platform adapter ([Shared Core](shared-core.md)).

| Part                  | Code                                                        | Owning document                                                                                                                                                                                         |
| --------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shared core           | `packages/shared/`                                          | [Shared Core](shared-core.md)                                                                                                                                                                           |
| Extension recorder    | `packages/extension/content/`                               | [Extension capture](../application/extension/capture-principles.md)                                                                                                                                     |
| Extension worker      | `packages/extension/background/`, `packages/extension/lib/` | [Extension runtime](../application/extension/runtime.md)                                                                                                                                                |
| Extension side panel  | `packages/extension/sidepanel/`                             | [Extension runtime](../application/extension/runtime.md), [Shared interaction model](../../design/ui_ux/shared-interaction-model.md)                                                                    |
| Desktop capture layer | `packages/desktop/src-tauri/src/capture/`                   | [Desktop capture](../application/desktop/windows/capture-principles.md), [capture pipeline](../application/desktop/windows/capture-pipeline.md), [capture seam](../application/desktop/capture-seam.md) |
| Desktop commands      | `packages/desktop/src-tauri/src/`                           | [Desktop application shell](../application/desktop/windows/application-shell.md)                                                                                                                        |
| Desktop panel         | `packages/desktop/src/`                                     | [Desktop application shell](../application/desktop/windows/application-shell.md), [Shared interaction model](../../design/ui_ux/shared-interaction-model.md)                                            |
| Format                | `schemas/`                                                  | [Session Format](../../technical/session-format.md)                                                                                                                                                     |
| Reference sync server | `reference-implementations/sync-server/`                    | [Reference implementations](../../../reference-implementations/README.md)                                                                                                                               |

The two platforms do the same jobs in different places. The table names where each job runs:

| Job                         | Extension                                                             | Desktop                                               |
| --------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------- |
| Holds and changes the model | Service worker                                                        | Panel                                                 |
| Captures user actions       | Recorder in each frame, and the worker for the browser's own controls | Capture layer                                         |
| Masks sensitive values      | Service worker, before an action is stored                            | Platform adapter, as each action arrives              |
| Runs a sync cycle           | Service worker                                                        | Panel                                                 |
| Keeps automatic sync alive  | A browser alarm that wakes the worker                                 | The hidden window, with the tray icon as the way back |
| Sends a dispatch            | Side panel                                                            | Panel                                                 |
| Issues HTTP requests        | `fetch`, under the extension's host permissions                       | The native `sync_http_request` command                |

Drawn from: [Shared Core](shared-core.md) (the adapter seam, what stays platform-local), [Extension runtime](../application/extension/runtime.md) (Components, Panel protocol), [Desktop application shell](../application/desktop/windows/application-shell.md) (Components, Background Auto-Sync Keep-Alive, Native HTTP Transport).

---

## Where each piece of state lives

Each piece of state has one place that holds it and one part that writes it. Everything else reads it or asks the writer to change it.

| State                                          | Extension: held in                                                                        | Extension: written by | Desktop: held in                             | Desktop: written by                 |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------- | --------------------- | -------------------------------------------- | ----------------------------------- |
| Projects, recordings and their steps           | `chrome.storage.local`                                                                    | Service worker        | `session.json`                               | Panel, through `save_state`         |
| The recording that captured actions go to      | `chrome.storage.local` (the active ids)                                                   | Service worker        | Panel memory                                 | Panel                               |
| What a panel shows                             | Each panel's own memory, reported to the worker over the panel's port                     | That panel            | Panel memory (one window)                    | Panel                               |
| Whether capture is on                          | `chrome.storage.local` (the `recording` flag)                                             | Service worker        | Memory of the window and the capture backend | Panel, through the capture commands |
| Captured actions not yet in a step             | `chrome.storage.local` (the pending buffer)                                               | Service worker        | Platform adapter memory                      | Platform adapter                    |
| Endpoint settings, theme, default context mode | `chrome.storage.local`                                                                    | Side panel            | `session.json`                               | Panel, through `save_state`         |
| API keys                                       | `chrome.storage.local`, encrypted; the key that decrypts them in `chrome.storage.session` | Side panel            | Windows Credential Manager                   | The `save_state` command            |
| Sync state                                     | `chrome.storage.local`                                                                    | Service worker        | `session.json` (the `syncState` member)      | Panel, through `save_state`         |

What follows from the table:

- **An extension panel never changes the model itself.** It sends a request to the service worker and redraws from the answer and from the storage keys it watches. Several panels can be open at once, and each shows a project of its own. Capture is one per browser and goes to the recording last opened or created in any panel.
- **The desktop panel is the model's one holder.** It changes the model in memory and saves the whole session after each change. There is one window.
- **Pending actions survive differently.** The extension persists them because its worker is suspended when idle. The desktop holds them in memory because its window runs continuously, so quitting discards actions that are not yet in a step.
- **Sync state is the client's record of what it last agreed on with the server**, with the reviews and conflicts that wait for the person. The server stores and returns projects and takes no part in reconciling them.

Drawn from: [Persistence](persistence.md), [Extension runtime ERT-1 and ERT-3](../application/extension/runtime.md#storage-keys-and-write-ownership), [Desktop application shell DSH-2 and DSH-3](../application/desktop/windows/application-shell.md#session-persistence), [Sync Protocol SP-6 and SP-7](../../api/sync-protocol.md#sync-behavior).

---

## From a user action to a recorded step

A captured action first waits in the pending list. It becomes part of the recording when the person commits the step it belongs to.

### In the extension

```mermaid
sequenceDiagram
    actor Person
    participant Recorder as Recorder in the page
    participant Worker as Service worker
    participant Store as chrome.storage.local
    participant Panel as Side panel

    Person->>Recorder: Acts in the page
    Recorder->>Worker: APPEND_ACTION
    Worker->>Worker: Check the sending frame, stamp the context, mask sensitive values
    Worker->>Store: Append to the pending buffer
    Store-->>Panel: Change signal, the live list shows the action
    Person->>Panel: Adds step context, Done this step
    Panel->>Worker: RECORDING_STOP
    Worker->>Recorder: END_TYPING
    Recorder->>Worker: APPEND_ACTION for typing not yet written
    Panel->>Worker: STEP_COMMIT
    Worker->>Store: Step added to the model, pending buffer emptied
    Worker-->>Panel: The committed step
```

Drawn from: [Extension runtime](../application/extension/runtime.md#capture-path) (Capture path, Panel protocol, Storage keys and write ownership), [Extension capture](../application/extension/capture-principles.md).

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
    Capture->>Capture: Give the event its place in the order, describe the element, build the action
    Capture->>Adapter: capture:action
    Adapter->>Adapter: Put the action in its place, mask sensitive values
    Adapter-->>Panel: The live list shows the action
    Person->>Panel: Adds step context, Done this step
    Panel->>Commands: stop_capture
    Commands-->>Adapter: Actions still under way, then the end-of-flush mark
    Panel->>Panel: Step added to the model, pending list emptied
    Panel->>Commands: save_state
    Commands->>File: Write a temporary file, then replace the session file
```

Drawn from: [Desktop capture pipeline](../application/desktop/windows/capture-pipeline.md) (Stages, The commit flush barrier), [Desktop capture DCP-1, DCP-2 and DCP-11](../application/desktop/windows/capture-principles.md), [Desktop application shell](../application/desktop/windows/application-shell.md#session-persistence) (The Command Surface, Session Persistence).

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
    Note over Client,Host: A running capture stops the cycle here
    Client->>Server: GET /projects
    Client->>Server: GET /projects/:id for each project
    Note over Client,Host: Reconcile step, nothing the person does comes in between
    Client->>Host: Read the local projects and the open recordings again
    Client->>State: Read
    Client->>Client: Reconcile each project and recording against the last agreed state
    Client->>Host: Put the reconciled projects in place
    Client->>State: Save
    Client->>Server: PUT /projects/:id for each project that must reach the server
    Client-->>Host: Result, with reviews and conflicts left for the person
```

A recording that is open in a recording view when the reconcile step runs is left out of the inbound merge, and the cycle reports it where a change waits for it. An incoming change to a recording the person already has waits as a review. A recording changed on both sides is a conflict the person resolves. Both show as attention badges in the panel ([Sync resolution UI](../../design/ui_ux/sync-resolution-ui.md)).

Drawn from: [Sync Protocol](../../api/sync-protocol.md#sync-behavior) (Overview, Sync Behavior, Automatic sync), [Shared Core](shared-core.md#the-adapter-seam) (the sync-state store, live state and sync trigger seams), [Extension runtime](../application/extension/runtime.md#panel-protocol) (Panel protocol).

---

## Keeping this document true

- **The owning documents are checked against the code, and this document is checked against them.** Each figure and table ends with a "Drawn from" line. A pull request that changes a section named on such a line also reads the figure or table above the line and corrects it in the same change.
- **A figure shows parts, stores and messages, and only those an owning document names.** A name in a figure (a message type, a command, a storage area) is spelled as its owning document spells it, so a search for the name finds both.
- **The figures are text.** They are [Mermaid](https://mermaid.js.org/) blocks, which GitHub renders, so a change to a figure is reviewed as a diff like any other line.
- **Detail stays in the owning document.** A fact that needs more than a row or an arrow belongs there, with a link from here.
