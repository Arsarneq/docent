# End-to-end tests — Chrome extension

This guide is for a contributor who looks for or adds an end-to-end test of the extension, and for a reviewer checking how a clause is verified. It sets out the Playwright tests that drive a real Chrome with the extension loaded and assert what the extension captured, stored and shows. [Running the suite](#running-the-suite) has the commands (`npm run test:e2e`).

Everything lives under `packages/extension/tests/e2e/`:

- `specs/`: the suite this document covers, run by `npm run test:e2e` (`playwright.config.js`).
- `helpers/`: the shared harness: the extension fixture, readiness and polling, input through the X server, the reference servers, the extension's real side panel and the coverage plumbing. Each file's header says what it is for.
- `corpus/`: the extension producer of the [scripted-truth corpus](../verification/scripted-truth-corpus.md), a separate run under its own configs (see [Runs sharing this tree](#runs-sharing-this-tree)).

Where to look:

| You want to                                            | Read                                                                                                                                                                                                  |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run the suite                                          | [Running the suite](#running-the-suite)                                                                                                                                                               |
| Add a test                                             | [Adding a test](#adding-a-test), with [The shape of a capture test](#the-shape-of-a-capture-test) for the steps a capture test takes                                                                  |
| Find which file covers a behavior                      | [What the suite covers](#what-the-suite-covers)                                                                                                                                                       |
| Find which spec verifies a clause                      | The clause's row in the [clause registry](../clause-registry.json): `check-ref` names the spec and `test-cases` the titles; [What the suite covers](#what-the-suite-covers) says what each spec holds |
| Understand a wait, a retry or a timeout in the harness | [Harness contract](#harness-contract)                                                                                                                                                                 |
| Run the corpus or the conformance-vector producer      | [Runs sharing this tree](#runs-sharing-this-tree)                                                                                                                                                     |

## The shape of a capture test

1. Launch a headed Chromium **persistent context** with the extension loaded (`--load-extension`). Extensions run neither headless nor in the default incognito context. Each test gets its own fresh context.
2. Serve the test page over loopback HTTP. Only a served page satisfies both injection routes ([runtime — injection](../architecture/application/extension/runtime.md#injection) owns them):
   - The record-start sweep targets the open http/https tabs, so the fixture's initial page is one its tab query matches. A `page.setContent` page would sit on `about:blank`, which that query does not match.
   - The per-frame route reaches `setTestContent`'s mid-recording pages. It keys on the `webNavigation.onCompleted` that a real navigation produces, which `page.setContent` never performs.

   The shared fixture runs an in-process server on an ephemeral port, and `setTestContent(page, html)` navigates to a fresh URL served with exactly that HTML. The constraint is the top-level page's: the scheme test is the tab's, so a frame nested inside a served page needs no scheme of its own. A frame already present when recording starts is reached by the sweep wherever the browser lets the extension reach it. A frame that finishes loading while recording is live is injected by the per-frame route. The srcdoc-iframe rows below rest on that route, apart from recorder-coverage's sweep case, which builds its child while idle.

3. Start recording: once the worker has [started](#extension-start), flip `recording: true` in `chrome.storage.local` from the service worker. The SW's recording-flag watch injects the recorder into the open frames and seeds the active-frame registry ([extension capture principles](../architecture/application/extension/capture-principles.md#frame-trust-and-readiness)).
4. Wait for the recorder's readiness beacon, [`FRAME_READY`](#readiness--frame_ready-never-a-page-flag), never a fixed sleep.
5. Perform real user input through Playwright, or through the X server with `helpers/x11-input.js` where Playwright's input cannot carry what the test is about (AltGr). Only trusted events count. The recorder rejects synthetic events, and that rejection is itself under test: most capture specs pair each positive case with its programmatic twin, which asserts nothing is captured.
6. Wait for the captured stream to [settle](#settle-waits), then read `pendingActions` from `chrome.storage.local` **via the service worker** (only extension contexts can reach extension storage).
7. Assert the captured actions: typically the exact action-type sequence plus the fields the scenario is about.

Panel and service-worker specs skip the page server. They open `chrome-extension://<id>/sidepanel/index.html` directly and, once the panel has [started](#extension-start), drive the real panel UI, or `evaluate` against the service worker to exercise its message protocol.

## Harness contract

### Readiness — FRAME_READY, never a page flag

The recorder runs in the content-script **isolated world**. When it finishes wiring its listeners, it sends the service worker a `FRAME_READY` message (`{ readyAt, url }`, with `readyAt` stamped from the recorder's `Date.now()`). The service worker registers the sending (tab, frame) pair in its active-frame registry. The beacon is a production signal, not test scaffolding.

Tests observe readiness **through the service worker**, keyed by frame URL. `installReadyProbe(serviceWorker)` (`helpers/frame-ready.js`) adds a second `chrome.runtime.onMessage` listener in the SW that records each frame's `readyAt`. Chrome dispatches a message to every listener, so the probe runs beside the production handler and never responds. `waitForFrameReady(serviceWorker, url)` polls that map. The map is last-write-wins per URL. Specs use a fresh URL per page. A suite that revisits stable URLs (the corpus) must use `waitForFrameReadySince(serviceWorker, url, sinceTs)` after every navigation, so a stale pre-navigation timestamp cannot satisfy the wait.

The same probe answers the negative direction. `expectNoFrameReady(serviceWorker, url, { within })` holds a frame to reporting nothing for a bounded window; this is how a spec states that no recorder is live in a document. A negative is only as strong as its window, so the window is derived from the inject→ready bound [ECP-5](../architecture/application/extension/capture-principles.md#frame-trust-and-readiness) states, and the test measures a live injection against that same window in its own run. The same last-write-wins map backs this side, with no `Since` variant, so the caller navigates to a URL no earlier document in the run used: under a reused URL, an older document's timestamp would read as this document's recorder.

The convention is deliberate. A `window` readiness flag would fail twice over:

- Set in the isolated world, it is invisible to the page's main world, so a Playwright main-world probe would hang.
- Made page-visible, it would leak recording state to the page, letting a page behave differently while recorded (the reasoning recorded alongside [ECP-3](../architecture/application/extension/capture-principles.md#frame-trust-and-readiness)).

Readiness flows recorder → service worker → test, never through the page.

Every wait for capture readiness goes through these helpers, after **every** navigation. The old document's recorder dies with it, and the new document has no recorder until the service worker re-injects on its `webNavigation.onCompleted`. Acting before the beacon races the injection.

### Extension start

A fresh browser's extension may still be starting when Playwright hands the test its worker or its panel page.

- The worker's start writes storage keys of its own: the keys its install handler seeds and the storage pressure state its restore publishes ([extension runtime](../architecture/application/extension/runtime.md#startup)). A value a test writes to one of them before the start has written it is overwritten, and so is the list of captured actions when something was captured before that write.
- The worker keeps a navigation or a tab event waiting until its restore is over, and only then reads whether a recording is on. A page that a test opened first is then written into a recording whose `recording` flag the test set afterwards, as the actions those events give, a `navigate`, a `context_open` or a `context_switch`. Starting a recording in the panel does not do this, because the worker answers the panel after it has handled those events.
- The panel page shows the projects view from its static HTML. Its script ends its start by loading the project list and showing that view again, over whatever view a test has opened in between. So a visible projects view does not say the panel has started, and a fixed wait does not either.

`helpers/extension-started.js` holds a wait for each; its comments say when one times out or can return early.

| Helper                              | Returns when                                                 | A spec awaits it                                                                                                                                                                                    |
| ----------------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `waitForWorkerStart(serviceWorker)` | The start's writes are in storage, so its restore is over    | In its `serviceWorker` fixture, when a test of the spec writes the `recording` flag directly, or one of those keys with a value the start would change. The shared fixture and the corpus runner do |
| `waitForPanelStart(page)`           | The panel page has drawn a project list, an empty one or not | After it opens or reloads the panel page, before it uses the panel's controls, unless the spec makes the first list fail to load                                                                    |

`extension-start.spec.js` holds each wait to its state. [`e2e-worker-start.test.js`](unit.md#chrome-extension) fails where a script of the suite names the `recording` flag in a write of its own and neither takes `test` from the shared fixture nor awaits `waitForWorkerStart`. It does not see a flag in an object built outside the write. No check holds a spec to the rest. A scan of the specs would, for a panel page opened without `waitForPanelStart` and a direct write of a start key without `waitForWorkerStart`, with a named exception for each place the table does not ask for one. Until then, a spec that acts too early shows as a test that fails on some attempts, with its written state or a captured action gone, with the page it opened before the recording as the recording's first action, or with its view replaced by the projects list.

### Worker-state handle

What the worker keeps about frames and page-opened tabs does not always show in the captured stream. A spec reads it, plants entries in it, and simulates a suspension's loss of the frame registry through the introspection handle the worker carries ([extension runtime ERT-5](../architecture/application/extension/runtime.md#lifecycle-and-the-persisted-state-model)), by Playwright's `serviceWorker.evaluate`. `registry-departures.spec.js` states what it does each for.

### Serialization

`workers: 1` — the specs run strictly one at a time. Captured state funnels through `chrome.storage.local`, and the shared fixture keeps a module-level service-worker handle for `setTestContent`. Both assume no second test runs concurrently. Isolation between tests comes from each test's fresh persistent context, not from parallelism.

CI divides the suite between parallel shards, each a runner of its own that runs its slice one test at a time (`npx playwright test --fully-parallel --shard k/n`). `--fully-parallel` makes the test, not the spec file, the unit a shard takes, because the files differ too much in size for whole files to divide evenly. So a test may run without the other tests of its file, and in a `beforeAll` file each shard that holds one of its tests runs the hook. The same command runs one shard locally.

### Isolation guard

Every spec takes `test` from `helpers/guarded-test.js`, directly or through the shared fixture built on it: the runner's own `test` with the guard of `packages/shared/tests/support/playwright-isolation.js`. The guard is set up before a test's other fixtures and torn down after them. A fixture that lives as long as the worker is named to the guard (`startedOncePerWorker`); this suite has none. A test fails with `TEST LEAK`, naming what it left, when it ends with any of these:

- a process it started, or one of its fixtures started, still running below the worker after a three-second wait. The guard stops it.
- a listening server opened in the worker process and not closed.
- an entry in its temp folder. Each test gets an empty temp folder of its own, named by `TMPDIR`, `TMP` and `TEMP` while it runs. The folder a traced attempt makes there is no leak.

The guard does not see a process whose parent has already exited, a server released with `unref`, a temp path worked out before the test began, or state of other kinds. A test that leaks on one attempt and not on a retry is reported as flaky, so a flaky test may be a leak; its failed attempt says `TEST LEAK`. [`e2e-guarded-test.test.js`](unit.md#chrome-extension) fails where a file of the suite takes `test` from the runner itself. The desktop application's two Playwright suites carry the same guard, held by [`playwright-guarded-test.test.js`](unit.md#desktop-application).

### Retries and timeouts

`retries: 3` (four attempts) with `trace: 'on-first-retry'`, and a 30-second per-test timeout. Retries absorb real-input timing flakes; a genuine failure stays red on every attempt. At most one attempt is traced: the first retry, and only when there is one, so a test that passes first time produces no trace. A test that passes only on a retry is listed as flaky in the run's summary, and CI uploads each shard's `test-results/` (the artifacts `playwright-report-<shard>`) whether the job passes or fails, so the trace of that retry is kept. The first attempt is not traced; its error is printed in the job log, under the test's numbered entry in the failure listing ahead of the run's summary. The corpus and vectors runs write to `test-results/corpus/`, so they do not clear it. A test must be self-contained and repeatable. Every attempt starts from a fresh context, so nothing may depend on state a previous attempt or test left behind.

### Settle waits

Not all captures are synchronous with the input. Contenteditable typing commits when the typing ends, scrolls on a settle timer, and the tab and navigation proxies arrive through service-worker listeners. So tests assert only once the stream is quiescent: `waitForActionsToSettle(serviceWorker, page)` polls the `pendingActions` length (400 ms period by default) until it stops changing between polls. There is no fixed side-effect delay to wait out: the wait ends when the stream does.

### Fixtures and coverage collection

`helpers/extension-fixture.js` is the default entry point. Its `test` export provides `context` / `serviceWorker` / `testPage` fixtures (a `testPage` arrives on a served URL with recording started and `FRAME_READY` observed), plus `setTestContent`, `getPendingActions`, `clearPendingActions` and `waitForActionsToSettle`. Its `knownDefect` holds the one assertion an open issue breaks: the case is green while that assertion fails with the stated message, and red when it passes (the fix makes it a plain assertion) or fails another way.

Specs that need a different server shape define local fixtures in-file: two origins for cross-origin frames, per-path route tables. The sync specs spawn a reference sync server through `helpers/reference-server.js`. The ones that drive page frames install the same `FRAME_READY` probe before navigating. The panel-only sync specs skip it: the recorder never loads on `chrome-extension://` pages, so a readiness wait there can never be satisfied.

The suite is also the e2e coverage source: the `testPage` fixture profiles the page's extension scripts, some panel specs profile the panel page, `sidepanel-coverage.spec.js` profiles the service worker too, and `global-teardown.js` merges the run's raw dumps into `coverage/lcov.info`. A CI shard's file covers the lines its own tests reached.

Simultaneous runs on one machine collide on neither ports nor `coverage/raw/`: each run's dumps carry its own run id, and the teardown merges and sweeps only those (`packages/shared/tests/support/coverage-run.js`, shared with the desktop integration suite). How coverage reaches Codecov is in [coverage reporting](strategy/coverage.md).

## What the suite covers

The `specs/` suite is exactly the test files below: every spec or test file Playwright's default discovery finds under `specs/`, at any depth. A new one joins this enumeration in the same change that adds it, and a CI lint holds the two in agreement. Each Covers cell names the kinds of case; the spec file holds the cases.

### Capture behaviour — real input in, captured actions out

<!-- prettier-ignore -->
| Spec | Covers |
| --- | --- |
| `smoke.spec.js` | A realistic browsing session: navigations the browser reports as typed (`goto`), a link click and then such a navigation, a full search flow, back/forward, and a multi-site session asserting no side-effect leakage. |
| `interactions.spec.js` | The interaction surface paired with its programmatic twins: file upload (also through an input inside a label, a button or a link), drag-and-drop with and without a drop target, a dropped text and the typing after it, a drag whose source the page removed, same-origin (srcdoc) iframes, contenteditable typing, password and sensitive-field masking, double-click, checkbox, radio and label clicks, shadow DOM, form submission, a right-click, the modifier keys held at a click, a right-click and a drag, and return-to-tab `context_switch`. |
| `keyboard.spec.js` | Key presses and the text they enter: which press is written as a `key` and which text as the field's `type`, also when composed, given by an input method (the composition driven from outside the page) or entered with no key press; Shift, Ctrl and Alt pressed alone and held, Meta held with a key; keyboard activation of a control; password fields and sensitive elements; `code`, `repeat` and `held_keys`, across frames too; the order of an entry and the keys around it; a paste with and without a paste key, and what its field is written as from then on; a key that scrolls, that opens a file dialog or that closes a native select; Tab with nothing focused; and programmatic key events, rejected. |
| `altgr.spec.js` | AltGr with real input through the X server, on the Danish layout and on the US one, against the session format's Modifiers table: AltGr held with a key that gives no character and at a click, by itself and together with Ctrl or Alt; a character typed with it; Ctrl and Alt held together without it; and the right Alt on the US layout. |
| `navigation.spec.js` | `navigate` proxies (typed, reload, back/forward) and their negatives: programmatic `form.submit()`, `location.href`, an in-iframe meta refresh, and 302/multi-redirect chains produce no navigate beyond the user's click; background-tab value changes produce nothing; a Ctrl+W the page is sent is written as the `key` alone; switching tabs produces `context_switch`. |
| `side-effect-capture.spec.js` | Pure-effect rejection: programmatic focus, value and selection changes, `pushState`, hash changes, a scroll the page makes, the code-driven close of a `window.open` popup, timer-driven updates, and rapid focus cycling. The popup's opening is asserted as the click's `context_open` ([ECP-7](../architecture/application/extension/capture-principles.md#browser-chrome-proxies)). Also a scroll the person makes with the wheel or a scrollbar ([ECP-12](../architecture/application/extension/capture-principles.md#exceptions-within-the-surface)) and the modifier keys it states. |
| `script-events.spec.js` | Events a script sends, to listeners the other specs' programmatic twins leave out: a keyup or a window blur does not end a held key's time (`held_keys`), a mousedown does not write the typing early, a paste writes no `paste`, an input event on a contenteditable host writes no `type`. Two entries are pinned known defects of docent#868: a script's drop while a drag is in flight, and a script's change on a file input the person clicked. |
| `stopped-recorder.spec.js` | The recorder with no recording running: one real input of each of these kinds makes no append attempt; given again with the recording on, it is written: a click, a right-click, a key, a paste key, typed text in a field and in a contenteditable host, a scroll, a drag and a file chosen. |
| `browser-chrome.spec.js` | The browser-chrome proxies, each caused through the browser's own tab and window calls and not by the person's shortcut or click: a tab and a window opened, a tab closed and a tab activated. In the page, with real input: a right-click, Ctrl+L and Escape as the keys the page is sent, a select changed by keyboard, and a field emptied with Delete. After a Clear, the switch written ahead of the next action. |
| `recorder-coverage.spec.js` | Recorder edge paths: right-click target variants, arrow keys on listboxes and sliders, `select` capture, a focus move writing no `focus`, a settling scroll and the click or key after it, Tab from the address bar and into a frame (real input through the X server), stop and restart with the idle-surface negatives of [ECP-2](../architecture/application/extension/capture-principles.md) and the record-start sweep, the subframe departure route of [ECP-3](../architecture/application/extension/capture-principles.md#frame-trust-and-readiness), blur-on-submit change suppression, a click on the empty body writing no `click`, the double-injection guard, and the end of an entry in editable content. |
| `end-of-typing.spec.js` | An entry in a field or editable content still in focus: written into the step committed and at a stop, as are keys still waiting to be known as text and a scroll still settling, with no focus taken from the page; and in an iframe, ahead of the click of a pointer press in the parent page. |
| `iframe-capture.spec.js` | Cross-origin, nested (two-level), and dynamically created iframes are captured with the right `frame_src`, alongside continued parent-page capture; a key held across a cross-origin frame is named in `held_keys` both ways, and not where a busy frame reports its release or its press late, or where the page before reported it while it was left. |
| `locators.spec.js` | Locator emission on live pages: duplicate elements measured (`match_count` / `match_index`), a duplicated id counted while the derived selector still resolves uniquely, the unique-id fast path, in-place masking of the value-derived `text` entry on a sensitive element, and no `text` entry on an editable region, on an element that holds one or on a part switched off inside one. |
| `role-name-label.spec.js` | The `role_name` and `label` candidates on a live page: every recorded role and name equals the one the browser's own accessibility tree holds for the element (read through the DevTools protocol), over one case per role-table row and naming rule, with the cases the rules leave out stating what the browser holds instead; and what a typed value and a sensitive field do to a name and a label. |
| `scenario-flows.spec.js` | Short flows a person performs from start to end, on served pages, each asserting the whole action list: links, a radio's label, a link opened in a background tab, and controls driven with the keyboard (a select, a range, a button inside a frame, a number field, a `role="menu"` widget). |
| `pointer-kinds.spec.js` | Pointers other than the mouse, and a pointer on a range input: a tap and a pen click sent through the browser's input, each a `click` at the point tapped; a press and a drag on a range, each written as one `type` of the value it ends on ahead of the `click`. A long press is not driven: the browser the suite runs gives a held touch no context menu. |

### Harness-pinned bounds

<!-- prettier-ignore -->
| Spec | Covers |
| --- | --- |
| `injection-latency.spec.js` | The readiness bound of [ECP-5](../architecture/application/extension/capture-principles.md#frame-trust-and-readiness): for the main frame, a srcdoc iframe, and a dynamic subframe, `webNavigation.onCompleted` → `FRAME_READY` completes under half the ~200 ms deliberate-action floor (`lib/capture-timing.js`), both timestamps on one machine's clock. |
| `frame-trust.spec.js` | The drop side of [ECP-3](../architecture/application/extension/capture-principles.md#frame-trust-and-readiness): a forged `APPEND_ACTION` from a non-frame sender leaves the action stream empty, pinning that every append routes through the trust gate, while a genuine recorded-frame action is appended. The frame-trust unit tests pin the gate's individual rejection branches. |
| `storage-quota.spec.js` | Quota exhaustion: failing writes corrupt no stored projects, export keeps working, clearing frees space. Also the warn/pause machine of [ECP-11](../architecture/application/extension/capture-principles.md#storage-pressure): per-band panel banners, auto-pause at the warn threshold, user override, resume on freed space. |
| `storage-quota-live-capture.spec.js` | The paused gate under live capture: an action performed while paused is dropped; after the user's override the next action is captured. |
| `extension-start.spec.js` | The two start waits of [Extension start](#extension-start): the worker's start wait does not return while the project list or the storage pressure state is missing from storage, and the panel's start wait does not return while the answer to the first project list request is held back. |
| `isolation-guard.spec.js` | The [isolation guard](#isolation-guard): each kind of leak it names, what it stops, and what is no leak. Each case runs one file of `isolation-fixtures/` in a runner of its own. |

### Panel UI

<!-- prettier-ignore -->
| Spec | Covers |
| --- | --- |
| `panel-core-flows.spec.js` | Narration commit flow and its gating, step-list accumulation, dispatch confirmation, clear (answered OK and Cancel), step detail, delete step/project, simple-mode commit through export, theme switching, step history, the projects/project/recording view scaffolding, breadcrumbs, and settings navigation, also opened from a step detail and back to it. |
| `panel-focus.spec.js` | Where focus is after every switch, press and redraw ([Shared interaction model](../design/ui_ux/shared-interaction-model.md#keyboard-and-focus) states the rule), by mouse and by keyboard, in both recording modes, after a message or a question, and while the panel is behind another window. This file also holds an automatic sync's redraw, a control that waits for a sync, a project deleted in another window, and the local control port. |
| `panel-dialogs.spec.js` | The panel's own questions and messages: how a delete asks, is answered and gives focus back, also with Chrome's boxes off; a rename by Enter; a project, recording or step changed or removed elsewhere, or a sync ending, while a question is open; an automatic sync's notice; a panel closed with a question open; a double-click on a delete button; and a refused import or rename. |
| `panel-keyboard.spec.js` | The main flow with the keyboard alone: create a project and a recording, record two steps, open a step, reorder with Alt+Up and Alt+Down, rename the recording and the project, export; Tab must reach each control the flow uses. New project and New recording take typing at once; a commit in either mode leaves focus where the next step starts, and a narration commit leaves it where the person moved it while the commit ran. |
| `panel-overflow.spec.js` | The panel views of the main flow opened at 280 px and 420 px with long names and a long endpoint address; fails on sideways scroll or a button past the right edge. The Local control setup block keeps the views' side margin at both widths. The delete question and the notice with long names are held to the same. |
| `panel-parity.spec.js` | The shared panel flows (`packages/shared/tests/support/panel-parity-scenarios.js`), which the desktop panel suite runs too: captured actions waiting in their recording, the ones waiting when a re-record starts, also over a Clear in it and another step re-recorded meanwhile, the numbering of the list, a re-recorded step's place, and a cancelled re-record. This file also holds leaving a re-record through a breadcrumb, and typing still in its field at Cancel. Results name the shared flows by the scenario file's path. |
| `panel-simple-mode.spec.js` | The recording-mode switch (narration vs simple), the validation `expect` group, simple-mode commit gating, and the metadata-editor UI. |
| `sidepanel-flows.spec.js` | Panel flows against the real service worker: commit, deletes, step detail, settings persistence, clear, re-record with history, breadcrumbs, dispatch success and failure (mocked fetch), sync completion, export download, cancel paths and metadata; two panels open at once, and an action one panel's change refuses to the other; and a restart the worker refuses after Cancel on a re-record. |
| `import-export-rerecord.spec.js` | Import of a `.docent.json` file into the project list, export of a valid `.docent.json` download (and, with two panels open, of the project open in the panel that exports), the re-record edit flow, and drag-reorder persistence. |
| `accessibility.spec.js` | axe-core WCAG 2.1 AA scans, each in the light and the dark theme, of every major panel view, the recording view during a re-record and the storage-quota banner in its warn and exceeded bands; the panel's own dialog and notice. |
| `control-channel.spec.js` | The local control channel against a real local WebSocket server: off by default, pairing in both directions, the indicator across the views, each command of the set with the panel following it, the notice codes `status` reports, the export with and without the person's grant, two panels, the refusals (a changing command while a question is open among them), the turn-off routes a real browser reaches (the pairing timeout and the unanswered-port cap are unit-held), and the browser refusing a non-loopback WebSocket. |
| `control-channel-mcp-server.spec.js` | The local control channel through the [Reference MCP Server](../../reference-implementations/mcp-server/README.md), run as a child process and spoken to over stdio: the tool list, pairing, each command as a tool call with the panel following it, the export with and without the person's grant and its import back, two panels with a server each, a server that accepts another extension, and a recording made through the tools, whose typed password is found nowhere in the file or the server's output. |

### Service worker and cross-component

<!-- prettier-ignore -->
| Spec | Covers |
| --- | --- |
| `service-worker-coverage.spec.js` | The SW message protocol end-to-end: project/recording CRUD and lifecycle, step commit / re-record / delete / reorder, import/export, metadata, error paths, `GET_TAB_ID`, the `APPEND_ACTION` drop acknowledgment, and the tab/webNavigation lifecycle handlers including the CREATE side of the page-opened tab set (a tab opened during a recent user action writes its `context_open` and is marked page-opened). |
| `service-worker-lifecycle.spec.js` | Suspension survival: pending actions and project state persisted in `chrome.storage.local`, the message handler working after state is re-read from storage, and storage-usage sanity checks. |
| `registry-departures.spec.js` | Registry departure routes of [ECP-3](../architecture/application/extension/capture-principles.md#frame-trust-and-readiness) beyond the subframe drop `recorder-coverage.spec.js` pins, the arrival-side lazy reseed and the admission of a missing frame; both conjuncts of [ECP-12](../architecture/application/extension/capture-principles.md#exceptions-within-the-surface)'s `window.close()` suppression; the page-opened tab set over a worker suspension; and that a write of the value a key already holds fires no change event. The spec header says how each case reaches the worker's state. |
| `sync-keeps-view.spec.js` | What a sync leaves in the panel and in the person's work, against a real spawned reference sync server and with the sync held at its first request from the panel or the worker, manual and automatic: a recording, re-record, project view, review or Settings opened meanwhile; capture running, with a panel and without; a recording locked while a view in some open panel shows it or while it holds uncommitted actions, and named as left out; a step, a project and a decision made meanwhile; text being typed when the sync ends; what the server removed; a review of a project's rename; a worker that does not give the projects; and the focus in an open review. |
| `sync-real-side-panel.spec.js` | Against a real spawned reference sync server, with the real side panel open (a SIDE_PANEL document, not the panel page in a tab): a manual sync with the side panel alone, beside the panel page in a tab, and with two side panels in two windows, and an automatic one with only the side panel open, so the reconcile step's wait for every open panel to report its view ([Panel protocol](../architecture/application/extension/runtime.md#panel-protocol)) counts the side panel's report. |
| `sync-samples.spec.js` | Against a real spawned reference sync server seeded with the bundled samples: the extension pulls and reconciles its own platform's sample and rejects the other platform's as a stamp mismatch, the guard that a schema-shape change cannot ship beside a stale seed sample. |
| `stamp-acceptance.spec.js` | Which files the panel imports and which projects a sync pulls, by their format stamp ([SF-13](../technical/session-format.md#import-acceptance), [SP-8](../api/sync-protocol.md#pull-phase), [SF-7](../technical/session-format.md#format-stamp)). Import: a file at the extension's own version is taken, and by a copy one minor version newer a file of a lower version of the same major; higher versions, a lower major and the desktop app's file are refused. Sync, by that copy against a real spawned reference sync server: a lower version is pulled and a higher one skipped, and a local edit of the pulled project is pushed. |
| `sidepanel-coverage.spec.js` | Exercises the basic panel flows (projects, settings, theme, recording creation) while collecting panel and SW coverage; the flows deliberately overlap the panel specs; this file exists for the coverage plumbing. |

## What no test does

Known gaps, not a complete list: a person can do these things in the browser's own interface while recording, and no test here does them there with real input.

- type an address, reload, or go back or forward: `smoke.spec.js` and `navigation.spec.js` cause the navigation through Playwright's own calls;
- open a tab or a window with Ctrl+T or Ctrl+N, close a tab with Ctrl+W, or click a tab: `browser-chrome.spec.js` and `navigation.spec.js` cause the change through the browser's or Playwright's own calls;
- choose "Open link in new tab" from a link's context menu: the right-click alone is driven;
- click a bookmark, or reopen a closed tab with Ctrl+Shift+T: `navigation-logic.test.js` holds what the worker decides, and that Chrome raises the event it decides on is not tried;
- press Escape in the address bar after Ctrl+L (Tab from there is driven).

Nor does a test cut text with Ctrl+X; an emptied field is driven with Delete.

## Running the suite

```bash
# One-time / after shared changes: install the root dependencies and sync
npm install && npm run sync-shared

# Install suite dependencies (own package.json)
cd packages/extension/tests/e2e && npm ci && npx playwright install chromium

# Install the packages the Reference MCP Server runs on, from the repository
# root; the control channel's MCP server spec starts that server
npm ci --omit=dev --prefix reference-implementations/control-client
npm ci --omit=dev --prefix reference-implementations/mcp-server

# From the repository root
npm run test:e2e
```

`npm run test:e2e` runs `npm test` in the suite directory. What a run needs:

- **A display.** The suite launches a headed browser, because extensions do not load headless. On a Linux machine without a display, run it under `xvfb-run` (`xvfb-run npm run test:e2e`), as CI does.
- **Public internet access.** Some specs, the navigation and smoke specs among them, load public sites such as `https://example.com`.
- **`xdotool` and `setxkbmap`, for the cases with input through the X server.** These are `altgr.spec.js`, which sets the keyboard layout of the display it runs on and puts it back to US after each test, and two cases of `recorder-coverage.spec.js`. They run only where `CI` or `DOCENT_E2E_X11` is set and skip otherwise, so a run on macOS, on Windows or on a Linux desktop you are using leaves them out. Set `DOCENT_E2E_X11=1` only under `xvfb-run` with both tools installed (`DOCENT_E2E_X11=1 xvfb-run npm run test:e2e`). In CI they never skip, and a missing tool fails them.
- **Linux, for the cases in `keyboard.spec.js` that paste with a middle click.** They skip elsewhere: Linux is the one system where a middle click pastes.

## Adding a test

- **A capture scenario** extends the spec whose table row it belongs to (or a new file when it opens a genuinely new group). Import the shared fixture, take `testPage` and `serviceWorker`, call `setTestContent` with the minimal HTML the scenario needs, act with real input only, settle, then assert on `getPendingActions`. Prefer exact sequences over loose containment wherever the scenario allows. Pair the positive case with its programmatic twin when one exists.
- **After any further navigation**, wait for readiness again: a fresh URL plus `waitForFrameReady`, or `waitForFrameReadySince` when the URL repeats.
- **An event the input causes** (a file chooser, a dialog, a new page): start the wait before the input. Playwright turns its file chooser interception on without waiting for it, so a round trip to the page goes between the two: a click's actionability checks are one, a bare `keyboard.press` has none, and a `focus` before it serves.
- **Every spec** takes `test` from the suite's guarded test, and ends what it starts: the [isolation guard](#isolation-guard) states the rule and its check.
- **Panel or service-worker behavior**: copy the `panelPage` fixture pattern (open `sidepanel/index.html` by extension id, then `waitForPanelStart`) or `evaluate` against the `serviceWorker` fixture directly. [Extension start](#extension-start) states when each wait is needed.
- A new spec or test file under `specs/` is discovered by the rule [What the suite covers](#what-the-suite-covers) states; update the suite tables under that heading. What a new file, and the clause rows that pin it, must also satisfy is in [Extending the docs governance](../guides/docs-governance.md#what-each-kind-of-change-keeps-green).
- Write for four attempts: fresh context per attempt, no reliance on prior state, and waits keyed to observable signals (readiness, settle), not durations. A helper or spec that writes its own deadline-bounded poll builds it on the shared poll in `helpers/deadline-poll.js`. An assertion-shaped wait keeps Playwright's `expect.poll`.
- A storage key a spec introduces for its own use takes the `__` prefix, which no extension storage key carries ([extension runtime ERT-3](../architecture/application/extension/runtime.md#storage-keys-and-write-ownership)).

## Runs sharing this tree

`corpus/corpus.spec.js` is not part of `npm run test:e2e`. It is the extension producer of the [scripted-truth corpus](../verification/scripted-truth-corpus.md), run two ways:

- by `npm run corpus:produce:extension` under `playwright.corpus.config.js`: fixed viewport, the fixed-port corpus page server, and the truth-diff gate against the committed known-diffs baseline;
- in conformance-vector mode, by `npm run vectors:produce:extension` under `playwright.vectors.config.js`: the same run plus, over the vectors it emits, meta-schema validation, the element check where the meta-schema holds, and the produce-stage oracle.

It follows the same harness contract: one worker, retries, and the `FRAME_READY` discipline (the `Since` variant, because corpus URLs are stable across loads).

How the e2e layer sits within the wider suite is in [the test pyramid](strategy/test-pyramid.md).
