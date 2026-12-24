# Desktop Integration Tests

Playwright tests that drive the desktop application's **real frontend** with its **Tauri backend mocked**. They are the integration layer of [the test pyramid](../strategy/test-pyramid.md) for the desktop surface. They verify the panel UI, persistence flows, dispatch and sync behavior, and accessibility, without a Rust process. The native capture backend has its own suites ([Desktop Rust tests](../desktop-rust.md)).

The suite lives in `packages/desktop/tests/integration/`.

## How the Tauri backend is mocked

`tauri-mock-fixture.js` owns the mock and the server for the whole suite. A spec calls `installTauriMockServer()` once and gets a local HTTP server. It serves the built frontend bundle (`packages/desktop/dist/`) into headless Chromium, rewritten on the way out so the mock can stand in for the backend:

- A `window.__TAURI__` **mock script** is injected at the end of `<head>`, ahead of `panel.js` and past the page's Content-Security-Policy element, so the policy governs it. The page keeps that policy exactly as shipped. The mock is a same-origin external file, because `script-src 'self'` admits one and would refuse an inline script there. So the suite drives the panel, and the mock, under the same policy the application ships.
- The mock implements the Tauri v2 surface the frontend calls. `core.invoke` answers the backend commands; the table in `tauri-mock-fixture.js` has each answer. `load_state` and `save_state` persist to the page's own tab storage: opening the panel again in the same tab reads back what was last saved (the restart a persistence assertion needs), and a fresh test page starts from the empty state. `sync_http_request` (the native HTTP transport) is adapted onto the page's `window.fetch`, so a spec's fetch stubs service the real transport path. `event.listen` records each handler, so a spec can fire `capture:action` events directly to simulate captured input arriving from the backend.
- The panel asks and tells in its own dialog and notice, so the mock stands in for no dialog; a spec answers them with `panel-dialog-events.js` (`packages/shared/tests/support/`), which presses their buttons.

Because the mock is suite-wide, so are its affordances. A spec reads the recorded invoke traffic through the fixture's readers (`invokedCommands`, `invokesOf` and `clearInvokes`). It reads the persisted blob itself through `_getSavedState` (what `load_state` would answer), without adding an invoke to the record. It drives the spec-controlled hooks (`_setWindows`, `_setImportResult`, `_getLastExport`) on `window.__TAURI__`.

**The helpers specs share.** Each carries the property a spec must not re-implement, so a wrong-reason pass fails at the helper:

- `openPanel` is the panel-open preamble. It navigates, then waits for the projects view as the panel rendered it, which is observable only once the startup invokes are recorded. So a spec's first action meets the started panel, with only what startup set running (such as an Auto-Sync cycle) still in flight.
- `createProject` walks the new-project form to the project view from a panel standing on its rendered projects view, and holds the view to the name it typed.
- `seedRecordedStep` walks an open panel to a committed step (project, recording, delivered actions, narration and commit, each leg skipped by `null`) and holds the step list to the step it committed. `SUBMIT_CLICK` is the stock action such a run-up delivers.
- `fireCaptureActions` delivers captured actions through the registered `capture:action` listener. Where the page has none, it throws and names the absent listener, so a delivery that would have reached nothing fails there and does not leave an assertion to hold for the wrong reason.
- The readers over the mock's invoke record, where the read itself is what a spec must not re-implement: `invokedCommands` returns the command names in order, `invokesOf` one command's records with their arguments, and `clearInvokes` drops the record while the unknown-invoke list stands.

The fixture keeps a page-error watch armed on the test's page for the test's whole run. An uncaught exception or unhandled rejection in the panel fails the test that provoked it, after the unknown-invoke guard has had its say.

**Unknown invokes fail loudly.** An invoke of a command the mock does not service is recorded and rejects. After every test the fixture asserts the page recorded none. So a command the frontend grows, or one the mock stops servicing, surfaces as a red test naming it, not as a panel-side catch swallowing the drift. The same hook asserts that a document this server injected the mock into really carries it, so a mock that never installed cannot pass as an empty record. Both assertions read the document the page holds when the test ends. So a test that navigates away leaves the earlier document's record behind, and the guard speaks about the commands the frontend actually invokes on a path some spec exercises.

Holding the crate's registered command surface against its own table is [DSH-1](../../architecture/application/desktop/windows/application-shell.md#the-command-surface)'s job, done by the command-surface admission test its registry row names. The same check holds the mock's serviced-command surface (the override allow-list and the canonical switch's case labels alike) equal to the crate's registered surface. So the mock services every crate command, and a backend command cannot land without this suite seeing it.

**Per-spec behavior rides an override seam.** `installTauriMockServer({ overrides })` replaces one command's behavior with spec-supplied source. For example, `panel-commit-completeness-barrier.spec.js` has `stop_capture` return a real barrier report whose sentinel the spec then delivers itself. That spec also raises the adapter's sentinel wait bound through the served module's test-only seam, so under the suite's timeouts no fallback can finalize the step inside the test. The seam works under these rules:

- Naming a command the canonical mock does not service is an error. An override can only restate a serviced command, never widen the surface behind the fail-loud contract.
- The source must resolve to a function in the test process as well as in the page, so it reaches page globals only from inside that function. The fixture refuses a value that is not one; source that throws in the page is reported by the mock-presence assertion above.

`sync-samples.spec.js` goes one step further. It runs a real reference sync server as a child process and reverse-proxies the protocol paths through the same-origin dist server. A plain page enforces CORS that the Tauri webview does not, so the proxy keeps the test faithful to the app's real sync path. The spec slots that proxy in through the fixture's `routeRequest` option, which answers a request ahead of the served frontend files.

## What the suite covers

The suite is exactly the test files below: every spec or test file Playwright's default discovery finds under `packages/desktop/tests/integration/`, at any depth. A new one joins this table in the same change that adds it, and a CI lint holds the two in agreement. No two specs here, and no spec twice, declare the same `describe > test` path; a real-tree lock in the shared unit suite holds this. A describe title alone may repeat, so a case moved between specs takes its full path into the directory's one set of paths, where it must stay distinct.

<!-- prettier-ignore -->
| Spec | Covers |
| --- | --- |
| `panel-desktop.spec.js` | Core panel UI: project and recording creation, view transitions, step commit via simulated `capture:action` events, re-record entry, pause and resume, project and recording deletion; a `RECORDING_START` sent through the adapter seam; the list of captured actions following the pending actions; and what the capture is told before each start (the recording and the windows its entries are in). |
| `panel-commit-completeness-barrier.spec.js` | Step-commit completeness: a normal recording commit engages the fused stop-path flush barrier and waits for its `barrier_complete` sentinel before finalizing the step. |
| `panel-startup.spec.js` | The panel-open gate: with a slowed `load_state`, `openPanel` returns only once the panel has applied what it loaded, rendered its projects view and made its startup invokes. |
| `panel-startup-input.spec.js` | Input while the panel starts up: with `load_state` and the startup's self-capture exclusion each slowed, mouse clicks on New project and Create in either gap make no project and no save, and the panel shows the projects view its startup drew, listing the projects it read. |
| `panel-session-file-unreadable.spec.js` | A session file the backend could not use ([application-shell §DSH-3](../../architecture/application/desktop/windows/application-shell.md#session-persistence)): moved aside, the user is told where it was kept and the panel goes on saving; left in place, the user is told nothing will be saved and the panel invokes no `save_state`; a file that loads shows no message; once the message is read, focus is on + New. |
| `panel-dispatch-sync.spec.js` | Dispatch and sync settings saved, rejected when invalid and read back, the sync settings also cleared and read in a fresh document; the connection test: its button, its status texts and what keeps them; the Auto-Sync enable, and an automatic cycle rejected for its key; the sync and dispatch button gates and the dispatch confirmation; and a settings, panel or sync-state save that fails. |
| `panel-import-path.spec.js` | The import path through the shared reader and builder: a file starting with a byte-order mark imports, a file that is not JSON gets the guide's read-failure text, a file with no project gets the import check's refusal, and with the validator unavailable a file with no recordings list or a project with no id is refused instead of stored. |
| `panel-send-eligibility.spec.js` | The dispatch gate counts a recording as sendable only when it has an active step: a project whose one recording has a step beside one with no steps at all opens with Send enabled, and the confirmation counts one step and names only the recording that has it. |
| `panel-advanced-flows.spec.js` | Dispatch send with stubbed fetch and the multi-recording selector; what a sync does to the view (an open recording or re-record, a removed project, an open review or conflict, text being typed, a delete question, focus) and to work done while its pull or push is held (a recording opened, made or deleted, a project made, deleted or renamed, steps reordered, a review accepted); the recordings a sync leaves out; server deletions, edits and renames brought by a sync, and the decisions on them; a local data change starting an Auto-Sync cycle; inline rename, re-record cancel, and creation by the Enter key and its cancel. |
| `panel-coverage-boost.spec.js` | Metadata CRUD, import (including duplicate-project copies), export, sync partial-success and auth-error paths, "Send all", target-app selector, self-capture toggle and its stored choice after a restart, drag reorder. |
| `panel-metadata.spec.js` | The metadata editor over stored metadata: a save with nothing changed keeps a project's empty map and a recording's untouched values in their stored form. |
| `import-export-rerecord-desktop.spec.js` | Import and export round-trips (the format stamp derived from the composed schema, never hardcoded), a re-record and leaving one through a breadcrumb, a re-recorded step's place, a new recording leaving nothing pending, and drag reorder persistence. |
| `panel-rerecord-leave-drain.spec.js` | What the panel does with an action the backend delivers after the result of `stop_capture` (mocked): discarded with a re-record left through a breadcrumb or by Cancel, kept in its own recording at a re-record's start and on leaving a recording. Also Cancel on a paused re-record, and the order of the actions captured before and after a pause. |
| `panel-rerecord-timings.spec.js` | When the panel holds the capture timings and when it measures, through `set_capture_timings_measuring`: held from the opening of a re-record to the next start of a capture that is not a re-record's, through a pause, a commit in either mode, a leave, a cancel and a sync that ends meanwhile. |
| `panel-confirm-dialogs.spec.js` | The confirmations before Clear (both recording modes) and before deleting a step, a recording or a project: answered Cancel, nothing is cleared or deleted; Clear in simple mode answered OK clears. |
| `panel-focus.spec.js` | Where focus is after every switch, press and redraw ([Shared interaction model](../../design/ui_ux/shared-interaction-model.md#keyboard-and-focus) states the rule), as the extension's suite holds it ([Panel UI](../e2e.md#panel-ui)). This file also holds the box for the next step after a save that failed, and Dismiss on the notice. |
| `panel-hook-silent.spec.js` | The warning that the capture hooks went silent (DCP-22): a `hook_silent` notice shows it on the recording view, it is no action in the live action list, and it ends when the recording is paused or a step is saved. |
| `panel-keyboard.spec.js` | The main flow with the keyboard alone, the same flow the extension's suite drives ([Panel UI](../e2e.md#panel-ui)). |
| `panel-overflow.spec.js` | The panel views of the main flow opened at 280 px and 420 px with long names and a long endpoint address; a delete question and a notice holding a long name among them; fails on sideways scroll or a button past the right edge. |
| `panel-parity-desktop.spec.js` | The shared panel flows (`packages/shared/tests/support/panel-parity-scenarios.js`), which the extension runs too; its row under [Panel UI](../e2e.md#panel-ui) names them. |
| `accessibility-desktop.spec.js` | axe-core WCAG 2.1 AA scan of each major panel view, in the light and the dark theme (machine-detectable issues only), the recording view with the silent-hooks warning shown, during a re-record, and with the panel's own dialog and notice among them; and of the other texts the shared stylesheet puts on the soft accent background. |
| `sync-samples.spec.js` | The real desktop client pulls the bundled `desktop-windows` seed sample from a running reference sync server and rejects the `extension`-stamped one. |

## Running the suite

```bash
# One-time / after shared or frontend changes: assemble the dist the server serves
npm run sync-shared && npm run build:desktop-dist

# Install suite dependencies (own package.json)
cd packages/desktop/tests/integration && npm ci && npx playwright install chromium

# From the repository root
npm run test:integration
```

`npm run test:integration` runs `npm test` in the suite directory (plain `npx playwright test`). `npm run test:headed` opens a visible browser. In CI the suite runs in the `desktop-integration-tests` job on Linux.

## Adding a test

- **A panel or flow scenario** extends the spec whose table row it belongs to (or a new file when it opens a genuinely new group). It uses the fixtures [Configuration and coverage](#configuration-and-coverage) names: `test` and `expect` from `./coverage-fixture.js`, the backend from `installTauriMockServer()`.
- **To reach the state a scenario starts from**, use the shared helpers [the mock section](#how-the-tauri-backend-is-mocked) names: `openPanel`, `createProject`, `seedRecordedStep`, and `fireCaptureActions` for captured input. Read what the panel did through its invoke-record readers and `window.__TAURI__` hooks.
- **A command answering differently for one spec** takes the override seam, which restates a command the mock services and never adds one.
- A new spec or test file joins the table in [What the suite covers](#what-the-suite-covers) in the same change that adds it. What it and its clause rows must also satisfy is in [Extending the docs governance](../../guides/docs-governance.md#what-each-kind-of-change-keeps-green).

## Configuration and coverage

`playwright.config.js` keeps the suite deterministic: 15 s per-test timeout, 1 retry, a single worker, headless. Its `globalTeardown` converts the raw V8 coverage that `coverage-fixture.js` collects per page into one lcov report, uploaded under the `integration,javascript` coverage flag. `coverage-lcov.js` maps V8's offsets against the served `dist/` text and reports each file under its `src/` path. That holds while the dist build keeps every line (its import rewrite stays within a line), which the desktop unit suite's `coverage-lcov.test.js` checks. The files it reports on are a closed, hard-coded list; [coverage reporting](../strategy/coverage.md#closed-world-tracked-file-lists-e2e-and-desktop-integration) has the mechanism and the maintenance rule. The run-scoped dump naming and tolerant sweep behind that report live in the shared contract module `packages/shared/tests/support/coverage-run.js`, shared with [the extension e2e suite](../e2e.md).

A new spec:

- imports `test`/`expect` from `./coverage-fixture.js`, not from `@playwright/test`: its pages then contribute coverage, and its tests run under the [isolation guard](../e2e.md#isolation-guard);
- calls `installTauriMockServer()` from `./tauri-mock-fixture.js` for the mocked backend. The mock fixture registers its hooks on that same `test`, so the two compose.

A fixture added to `coverage-fixture.js` that lives as long as the worker is named to the guard there, as the runner's browser is.
