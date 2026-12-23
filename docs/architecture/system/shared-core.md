# Shared Core — One Implementation on Both Platforms

Docent's two platforms present the same recording model, panel behaviour, sync, and dispatch. That parity is held by construction, not by convention: the behaviour-defining logic is implemented once, in `packages/shared/`, and each platform consumes it through a thin platform adapter. This document covers the two halves of that arrangement:

- the **runtime architecture**: what the shared layer contains, and the adapter seam it is consumed through;
- the **build-time mechanism**: `npm run sync-shared`, which places the shared source inside each platform package.

Its companion, [Persistence](persistence.md), covers where each platform keeps the data this logic operates on.

Each rule carries a stable identifier (**SC-n**) so other documents, reviews,
and checks can cite it precisely. Identifiers are never renumbered; a retired
identifier stays reserved and is never reused. How each rule is verified — by
an existing named check, by a check that could be built, or by judgment — is
recorded per rule in the [clause registry](../../clause-registry.json). The
key words MUST, MUST NOT, SHOULD, and MAY are to be interpreted as described
in [RFC 2119](https://www.rfc-editor.org/rfc/rfc2119). Keywords appear on a
clause's operative requirement where it has one; definitional clauses bind as
stated without a keyword, and subsidiary absolutes inside a clause inherit its
force. A clause's scope runs from its marker to the next marker or heading;
identifiers reflect minting order and can appear out of numeric sequence.

---

## The parity rule

**SC-1.** Behaviour-defining logic — logic that determines what a recording
contains, how the project/recording model mutates, how sync reconciles, how
dispatch delivers, or how a step or action is rendered — lives in
`packages/shared/`, and each platform MUST run that one implementation,
reaching platform facilities through its platform adapter
([the adapter seam](#the-adapter-seam)) rather than forking the logic. The
definition is the rule; the listed domains illustrate it and do not close it
— a novel kind of behaviour is judged against the definition, not the list.
A platform-local reimplementation of behaviour the shared layer
defines is a defect, not an alternative: one implementation is what keeps
the platforms from drifting apart. Where a cross-platform rule requires a single shared implementation —
the sensitive-field detection of
[core CP-11](capture-principles.md#sensitive-values) is the named example —
this architecture is what supplies it.

---

## What the shared layer contains

| Group                            | Modules                                                                                                                                                                                                                      | Defines                                                                                                                                                                                                                                                                                                                   |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Session model & format machinery | `lib/session.js`, `lib/export-project.js`, `lib/import-project.js`, `lib/validate-import.js`, `lib/format-stamp.js`, `lib/uuid-v7.js`                                                                                        | The append-only step history and active-view resolution ([session-format §SF-8/SF-9](../../technical/session-format.md#steps)), export assembly, import acceptance with its bounds ([§SF-13](../../technical/session-format.md#import-acceptance)), and the schema-sourced format stamp                                   |
| Sensitive-field detection        | `lib/field-sensitivity.js`                                                                                                                                                                                                   | The single shared detection [core CP-11](capture-principles.md#sensitive-values) requires, and the masking of each element of an action it flags, applied by each platform's redaction chokepoint                                                                                                                         |
| Sync client                      | `sync-client.js`, `conflict-detector.js`, `conflict-resolution.js`, `sync-digest.js`, `sync-baseline.js`, `sync-store.js`, `sync-scheduler.js`, `sync-types.js`, `sync-conflict-ui.js`, `connection-test.js`                 | The client half of the [Sync Protocol](../../api/sync-protocol.md): the pull/reconcile/push cycle, conflict classification and resolution, the review or conflict of a unit as it is now (`itemNow`, read by every badge, view and decision on both platforms), the sync-state store, scheduling, and the connection test |
| Dispatch core                    | `dispatch-core.js`, `dispatch-cooldown.js`                                                                                                                                                                                   | The client half of the [Dispatch Protocol](../../api/dispatch.md): payload assembly, retries, and the send cooldown                                                                                                                                                                                                       |
| HTTP seam                        | `lib/http-transport.js`                                                                                                                                                                                                      | The settable transport the shared sync and dispatch code issue requests through, with the endpoint-URL policy and the time limit it holds every request to ([dispatch §DI-10, §DI-12](../../api/dispatch.md#transport-seam))                                                                                              |
| Send gate                        | `lib/send-gate.js`                                                                                                                                                                                                           | Whether Send is available, which recordings the send flow offers, and the confirmation values, for both panels ([dispatch §DI-13](../../api/dispatch.md#send-eligibility-and-the-post-send-cooldown))                                                                                                                     |
| Views                            | `views/views.html`, `views/panel.css`, `views/render.js`, `views/adapter.js`, `views/dialogs.js`, `views/metadata-editor.js`, `views/metadata-list.js`, `views/captured-actions.js`, `views/view-trail.js`, `panel-focus.js` | The panel's HTML structure and styles, the pure rendering functions and shared dialog texts, the panel's dialog, the metadata list and the captured actions both panels show, where keyboard focus goes, and the platform-adapter interface declaration                                                                   |
| Bundled assets                   | `assets/` (`icons/icon.svg`, `reading-guidance.md`)                                                                                                                                                                          | Product assets riding the copy: the dispatch payload's reading guidance ([dispatch §DI-5](../../api/dispatch.md#reading-guidance)) is loaded by both adapters from the synced tree; the icon set's consumers read the source path                                                                                         |

The shared package also carries its own unit suites (`packages/shared/tests/`, run by `npm run test:shared` against the source in place). Tests are excluded from the platform copies.

---

## The adapter seam

The `PlatformAdapter` typedef in [`packages/shared/views/adapter.js`](../../../packages/shared/views/adapter.js) declares the adapter's core surface and states every obligation below. Each platform implements the seam once: [`adapter-chrome.js`](../../../packages/extension/sidepanel/adapter-chrome.js) over Chrome extension APIs, and [`adapter-tauri.js`](../../../packages/desktop/src/adapter-tauri.js) over Tauri v2 `invoke`/`listen`.

The shared modules themselves are platform-call-free. Each platform's panel driver consumes the adapter to wire the shared views and modules to platform facilities. Where shared code itself must reach platform behavior, it does so through the injected seams below: the sync-state store it is handed, the live-state view and sync trigger each platform binds, and the rebindable HTTP transport. What the seam requires of an adapter:

- **Backend messaging.** `send(message)` is the seam's backend-messaging member. It is the extension panel's route to its service worker. On the desktop it is the route for the message types the Tauri adapter maps onto backend commands, which that adapter file enumerates. The typedef's own `send` entry states what each platform answers. The desktop panel also reaches the backend by `invoke` directly, under the caller and direct-invoke closures the [application shell](../application/desktop/windows/application-shell.md#the-command-surface) states.
- **Settings persistence.** Load/save for dispatch settings, sync settings, the theme, and the default step-context mode, each backed by the platform's own storage ([Persistence](persistence.md)).
- **Bundled assets.** The reading-guidance prose, the platform's composed schema, and the platform's generated import validator, each loaded from the synced `shared/` tree (below).
- **The capture feed.** Each platform delivers its own: the desktop adapter hands the panel each captured action as it arrives and holds the pending actions; the extension's tells the panel that the captured actions changed, and the panel reads them from storage. Both draw them with `views/captured-actions.js`.
- **Capability flags.** `hasNativeFileDialog` selects the export/import file flow.

**SC-3.** Each platform's concrete adapter MUST implement every member the
`PlatformAdapter` typedef declares, and a member every concrete adapter
implements MUST be declared in that typedef: the typedef is the contract's
single home, and every concrete adapter answers to it in both directions. A
member only some platforms' callers need is admitted by the rule the adapter
file's own header states and documented in those platforms' own adapter files.
Which files those concrete adapters are is settled by name: a concrete adapter
is a tracked `adapter-<platform>.js` under `packages/`, outside the packages'
test trees, with
`packages/shared/views/adapter.js` — the file declaring the contract itself —
excluded as that one named path. A new platform's adapter therefore owes these
obligations by being named that way, with no second list to keep in step, and
the section above sends a reader to exactly that set.

Further shared seams bind per platform alongside the adapter; [`sync-types.js`](../../../packages/shared/sync-types.js) declares the members of the store, the live state and the trigger:

| Seam             | What it is                                                                                                                                                                                                                                                                                                                                                                               | Extension binding                                   | Desktop binding                                                                                                                         |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Sync-state store | The `load`/`save` interface of `sync-store.js`.                                                                                                                                                                                                                                                                                                                                          | Folded into its platform adapter.                   | The `syncState` member of its session blob.                                                                                             |
| Live state       | The view of the person's live work that `sync()` is handed, by the manual sync and the auto-sync host alike. Through it the cycle asks whether capture is active, which recordings are locked and which hold pending actions, and reads the local projects and puts the reconciled ones in place in its reconcile step ([sync protocol SP-6](../../api/sync-protocol.md#sync-behavior)). | Bound in the service worker, where the model lives. | Bound in the panel, where the model lives.                                                                                              |
| Sync trigger     | The start/stop handle `createSyncTrigger` builds around the platform's own `wire` function, through which the platform's auto-sync host asks for a cycle.                                                                                                                                                                                                                                | `chrome.alarms` and the worker's data events.       | A timer and the panel's data events.                                                                                                    |
| HTTP transport   | `lib/http-transport.js`, which defaults to `fetch`.                                                                                                                                                                                                                                                                                                                                      | `fetch`, under its host permissions.                | The native `sync_http_request` command, bound at adapter load, since a webview `fetch` would be CORS-blocked against a non-CORS server. |

What stays platform-local, by design — SC-1's definition decides; beside the
adapters above, the large pieces are:

- **The panel driver** — each platform's `panel.js` wires the shared views
  and modules to its adapter and owns the DOM event handling, save where
  keyboard focus goes, which `panel-focus.js` decides for both panels. On the
  extension, every model mutation flows as a message to the service worker,
  which owns the model keys
  ([runtime architecture](../application/extension/runtime.md)); on the
  desktop, the frontend holds the model and persists it through the session
  commands ([Persistence](persistence.md)).
- **Capture delivery** — how captured actions reach the pending list: the
  extension's service worker appends to the persisted pending buffer and
  the panel watches its storage key
  ([runtime §ERT-3](../application/extension/runtime.md#storage-keys-and-write-ownership));
  the desktop adapter receives `capture:action` events from the Rust
  backend, splices each into the pending list by `sequence_id`, applies the
  desktop redaction chokepoint
  ([desktop DCP-11](../application/desktop/windows/capture-principles.md#sensitive-value-redaction)),
  and holds the list in memory, by the id of the
  recording it was captured in ([Captured actions on the desktop](#captured-actions-on-the-desktop)).
- **The capture layers themselves** — platform-native by nature (content
  script + service worker; low-level hooks + UI Automation workers) and
  governed by their own documents:
  [extension](../application/extension/capture-principles.md),
  [desktop](../application/desktop/windows/capture-principles.md).

### Captured actions on the desktop

Captured actions in no step belong to the recording they were captured in until the person commits or clears them, on both platforms. The extension's worker keeps them in storage, and [runtime §Panel protocol](../application/extension/runtime.md#panel-protocol) states what each message does to them. The desktop adapter keeps them in memory, and the panel asks it by these members:

| The person                                                    | The adapter's member                                 | The open recording's actions                               | The other recordings' actions          |
| ------------------------------------------------------------- | ---------------------------------------------------- | ---------------------------------------------------------- | -------------------------------------- |
| Creates or opens another recording                            | `openPendingActions`                                 | Kept under the recording left; the one opened has its own  | Kept                                   |
| Opens the same recording again, or creates or opens a project | `openPendingActions` once a recording is opened      | Kept                                                       | Kept                                   |
| Starts a re-record                                            | `setPendingActionsAside`                             | Set aside; the list is the re-record's own                 | Kept                                   |
| Commits a step                                                | `getPendingActions`, then `clearPendingActions`      | Into the step, all of them                                 | Kept                                   |
| Commits a re-record                                           | The same, then `takePendingActionsBack`              | The re-record's into the step; the ones set aside are back | Kept                                   |
| Presses Clear                                                 | `clearPendingActions`                                | Removed; in a re-record, the re-record's own only          | Kept                                   |
| Cancels or leaves a re-record                                 | `clearPendingActions`, then `takePendingActionsBack` | The re-record's removed; the ones set aside are back       | Kept                                   |
| Deletes a recording or a project, or accepts a deletion       | `keepPendingActionsOf`                               | Removed when it is the one deleted                         | Those of the recording deleted removed |
| Quits the app                                                 | None                                                 | Gone                                                       | Gone                                   |

The same click gives the same result on both platforms, with one difference: the desktop's are not persisted, so they are gone when the app quits, where the extension's outlast a browser restart ([Persistence](persistence.md#deliberately-ephemeral-state)).

---

## Shared views — one fragment, two shells

[`scripts/inject-shared-views.js`](../../../scripts/inject-shared-views.js) assembles each platform's panel page from two committed sources: the platform's document shell (`index.shell.html`) and the single shared fragment `packages/shared/views/views.html`, which replaces the shell's `<!-- SHARED_VIEWS -->` marker. The desktop assembly applies one transform: the theme option label "Follow browser" becomes "Follow system". So both panels render the same view markup. The shared `views/panel.css` styles it, and the rendering functions in `views/render.js` populate it. The `views/render.js` functions are pure, with no DOM manipulation and no platform calls, so how a step or action is rendered, and what a shared dialog asks, is defined once. Each function that renders returns HTML: the lists (projects, recordings, steps, a step's actions) as one string per row, the rest as one string. The others return no HTML:

- `deleteProjectQuestionText`: the plain text of a confirm question (the [panel's own dialog](#the-panels-own-dialog-and-notice));
- `stepKeyAction`: what a key on a step does;
- `movedOrder`: the order after a step is moved by keyboard;
- `movedStatusText`: the text that says where the step went.

The two shells differ in:

- presentation: the document title ("Docent" and "Docent Desktop"), a header logo the desktop shell carries, and the column each platform's panel driver places a row's attention badges in;
- the controls each platform's deliberate differences add outside the fragment (the desktop's target-application selector and self-capture toggle, the extension's storage-pressure banner and local control), which the [index of deliberate differences](../../design/ui_ux/shared-interaction-model.md#the-deliberate-platform-differences) lists;
- the content-security policy each shell's head declares (the [application shell](../application/desktop/windows/application-shell.md#native-http-transport) states the desktop's).

The assembled `index.html` files are committed build output (see [freshness](#the-outputs-and-their-freshness) below).

### The panel's own dialog and notice

Both panels put their questions and messages to the person in this part, so that no setting of the browser or the webview can stop them from showing. The shared layer owns it whole: the markup (a modal `<dialog>` and a notice) is in `views/views.html`, its styles in `views/panel.css`, and its behavior in `views/dialogs.js`.

- A panel makes it once over its own document (`createDocumentDialogs`) and awaits the answer: `confirm`, `prompt` or `alert`. Questions queue, one up at a time in the order asked.
- A message about something the person did not ask for, such as what an automatic sync did, goes to the notice, which takes no focus. So does any message that arrives while a text field has the focus: a dialog would end what is being typed there.
- The caller owns what the question is about. The panel runs on while a dialog is open, so the caller checks after an answer as far as it needs to. Both panels compare: the name of a project or recording to be deleted, the version of a step to be deleted, and which recording is shown before it clears. A rename goes to the item it was asked about, and one that is gone by then is not renamed: the extension's worker refuses it, and the desktop panel looks the item up again.
- `isAsking` says a question is waiting; a panel uses it to hold off what must not happen under a question, such as a local control command ([control channel LC-8](../../api/control-channel.md#the-command-set)).

File open and save stay the system's own on both.

---

## Build time — `npm run sync-shared`

### Why a copy

A Chrome extension, like other sandboxed runtimes, cannot import modules from outside its own root directory. So the platforms cannot import `packages/shared/` in place. [`scripts/sync-shared.js`](../../../scripts/sync-shared.js) copies it into each platform package instead, where relative imports like `../shared/lib/session.js` resolve at runtime.

### What a sync does

Each run does steps 2–4 per target (`extension`, `desktop`; both by default) and steps 1 and 5 once per invocation:

1. regenerates the per-platform import validators once up front
   (`scripts/build-validators.js` → `packages/shared/generated/`);
2. deletes and re-copies `packages/shared/` → `packages/<target>/shared/`,
   excluding any path that contains `tests` or `generated` (today exactly the
   `tests/` and `generated/` directories);
3. writes `packages/<target>/shared/session.schema.json`, composed in memory from the schema source layers and never copied from `schemas/dist/`, which is release output and can lag the source layers within a PR ([session-format — JSON Schema files](../../technical/session-format.md#json-schema-files));
4. copies only the target's own generated validator into
   `shared/generated/`;
5. runs the [shared-views injection](#shared-views--one-fragment-two-shells) after the target loop; it reassembles **both** platforms' `index.html` regardless of which targets were requested.

### The outputs and their freshness

**SC-2.** The synced trees (`packages/extension/shared/`,
`packages/desktop/shared/`) and the two assembled `index.html` panel pages
are `sync-shared` output and MUST NOT be hand-edited — edits go to the
shared source and the shells, and a re-run regenerates everything. The
synced trees are gitignored; the assembled `index.html` files are
deliberately committed (an ignore rule on an already-tracked file is inert
and would only mask staleness), and the committed copies MUST match what
`sync-shared` produces from the current tree — CI re-runs the sync and fails
on any diff (the `Verify sync-shared output is fresh` step in
[`test.yml`](../../../.github/workflows/test.yml), part of the paths-filtered
unit-tests job: it runs on every push to `main` and on every PR that touches
an input able to stale the outputs; a PR that sets none of the workflow's
change flags skips it).

The freshness rule in practice: after editing anything under
`packages/shared/` or a shell, re-run `npm run sync-shared` before anything
that runs the synced copies — loading the extension, building the desktop app
and running platform tests among them —
([Contributing — Project Structure](../../../.github/CONTRIBUTING.md#project-structure)).
The pipelines never trust a stale copy either: the CI test jobs re-run the
sync before exercising platform code, and each release pipeline syncs before
packaging, so a shipped artifact always embeds the shared source at its
release commit ([Publishing](../../../.github/PUBLISHING.md)).
