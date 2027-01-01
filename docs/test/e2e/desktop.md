# End-to-End Tests — Desktop

The desktop app's end-to-end suite: the built app on Windows, driven through its own panel, with real keyboard and mouse input for other programs, dialogs and, where a test is about it, the app's own window, checked by the file it exports. It is the end-to-end layer of [the test pyramid](../strategy/test-pyramid.md) for the desktop. The [integration suite](../integration/desktop.md) drives the panel against a mocked backend, and the [Rust tests](../desktop-rust.md) send real input to windows they create and read the capture layer. This suite runs the built app as a whole. It checks the route it drives the app by, and records real input from the hooks through the panel's commit to the exported file (below).

The suite lives in `packages/desktop/tests/e2e/`. It runs in the `desktop-e2e-tests` job of [CI](../../guides/ci.md#path-filtered-test-jobs), whose row there says what a red run stops, on the pinned `windows-2022` image.

## The route

Each test drives the app with two hands:

- **The panel**, as a page. The fixture (`helpers/desktop.js`) starts the release build with WebView2's DevTools port open (`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=…`) and connects Playwright to it, and hands the panel to the test once the panel's startup has drawn the projects list: the panel takes no input before then. A test clicks the panel's own buttons, so each click runs the panel's handler and the real backend command behind it. The clicks go through that protocol, not as operating-system input, so a click on the panel does not move the foreground the way a person's click does.
- **Other programs and dialogs**, with real keyboard and mouse input, and the app's own window where a test is about a key or click a person gives it. The [input driver](../../../packages/desktop/tests/e2e/driver/README.md) sends `SendInput` keys and clicks from a steps file and checks, before each step's input, that it goes to the window the steps named. `helpers/front.ps1` brings a program's window, or its open dialog, to the front first. When the window is not already in front, it presses an unassigned key to be allowed to (not Alt, which would put a window with a menu bar in menu mode and lose the next key), so it is called before a recording starts. `helpers/answers.ps1` then waits, sending nothing, until a program the suite started itself answers: its window takes a message and UI Automation describes a control in it, since a window still starting answers the first key seconds late.

Each test starts the app on a data folder of its own: the fixture points `APPDATA`, where the app keeps its projects, at a new temporary folder, and ends the app and its WebView processes afterwards. A file a test has a program write goes in the test's `scratch` folder (`app.scratch`), which the fixture makes for the test and removes after it.

What the app writes to stdout and stderr goes to `app.log` in the test's results. When a test fails, its results also hold the input driver's log of each run and a screenshot, and the job log prints those logs and every visible window. Nothing is reported when a hook fails before its test starts, or for a test that uses none of the `app`, `notepad` and `valueWindow` fixtures.

## What the suite covers

The first table is exactly the spec files: every spec or test file Playwright's default discovery finds under `specs/`, at any depth. A new one joins it in the same change that adds it, and a CI lint holds the two in agreement.

<!-- prettier-ignore -->
| Spec | Covers |
| --- | --- |
| `route.spec.js` | The route itself, checked on the machine it runs on before any test relies on it: the release build starts and its panel shows the projects view; keys typed into Notepad land in the file its save dialog writes, exactly as typed; the panel's Export writes the project through the app's own save dialog. Nothing is recorded. A red test names the step of the route the machine does not give. |
| `notepad-basics.spec.js` | Five tests of a person working in Notepad, set as the target application, in the table below. Each export is checked against the recording the specs decide for its input, against the schema, and by the sufficiency lint. |
| `value-change-rule.spec.js` | The rule that a value change a program makes is written only with a key in its window in the second before it (DCP-7, and DCP-13 for a paste chosen from a menu with the mouse), in the value window, a program of the suite's own (`helpers/value-window.ps1`) whose window sets its text a set time after F6: 200 ms after, a `key` F6 and a `type` of the new text; 1800 ms after, the `key` alone. The first test is the second's positive control. |
| `ime-composition.spec.js` | Text an input method commits when the person clicks away in the middle of a composition (DCP-9), with two Notepads side by side and the Japanese input method: the click soon after the last key, the click over a second after it, and a program that commits only after the person has typed in the second window. The export holds the text as a `type` in the first window's context, and no switch back. Skipped where no Japanese input method is installed; a CI runner gets it added. |
| `own-window-keys.spec.js` | A key pressed in Docent's own window while that window is recorded ("Exclude Docent from capture" off) is in the exported step, as a `key` or as text. The capture is handed the keys of its own window like those of any other. |
| `panel-focus.spec.js` | Real keys pressed in Docent's own window, in WebView2, reach the control the panel moved focus to, in New project's and New recording's forms and after a step is done. The panel suite shows the same in Chromium against a mocked backend; this is the built app. With Docent's own window recorded ("Exclude Docent from capture" off), the exported step holds the keys pressed there and none of the panel's focus moves. |
| `panel-dialog.spec.js` | A question in the panel's own dialog, in WebView2, answered while capture runs in every window: a real Enter, a real Escape and a real click on Cancel. None of it is in the exported step, since the dialog is part of Docent's own window, and Enter on a destructive question keeps the step. |
| `stamp-acceptance.spec.js` | Which files the app imports and which projects a sync pulls, by their format stamp ([SF-13](../../technical/session-format.md#import-acceptance), [SP-8](../../api/sync-protocol.md#pull-phase)): import through the app's own open dialog, where a refused file gives its reason and saves nothing, and sync against a real spawned reference sync server, where a skipped project gives its reason. A lower version of the app's own major is checked by the extension's suite and the shared unit suite, since the build is at the version the tree ships. |
| `isolation-guard.spec.js` | The [isolation guard](../e2e.md#isolation-guard) every spec's `test` carries (`helpers/desktop.js`), on Windows: a test that leaves a process running fails with `TEST LEAK` and the process is stopped; a test that ends its process passes. These two cases check the guard's reading of the Windows process list. |

<!-- prettier-ignore -->
| Test | Input | The export holds | The lint reports | Left open |
| --- | --- | --- | --- | --- |
| Typing and closing without saving | `keep aa`, Backspace, a space and `word`, Ctrl+A, Alt+F4 and Don't Save (Alt+N) in its dialog, all real key presses with scan codes. | Two `type` values (`keep aa`, then `keep a word`); the keys with their `code`, modifiers and no repeat; the switch into the dialog; after the answer nothing but a switch back into Notepad's main window, named by Notepad's process and the window's title, with no close. | The stated start-point gap; an element-locators failure on a key that closes its window may come (docent#713); nothing else. | Timestamps, element identity, and whether a switch back comes at all. |
| An Alt pressed alone | `ab`, Alt pressed and released alone, Escape and `c`, all real key presses with scan codes. | A `type` of `ab`; a `key` `Alt` with the code `AltLeft` and no modifier; a `key` `Escape`; a `type` of `abc`. Nothing else. | The stated start-point gap; an element-locators failure on the Escape, pressed while the menu bar holds the keyboard, may come; nothing else. | Timestamps and element identity. |
| Clicks, Unicode typing and the Format menu | A click into the editor, `hello docent` by Unicode injection, Ctrl+A and `keep` by key presses, a click, Ctrl+A and `k`, ten `e` and `p`; then Format and Word Wrap by clicks, twice. | The two clicks on the editor; the three `type` values exactly; each Ctrl+A as a `key`; four menu clicks: Format in the main window, then Word Wrap in the menu's own context with a switch beside it, twice. Between them only a switch or an open that names Notepad: no `type` after a Word Wrap click. | The stated start-point gap; an element-locators failure on a Word Wrap click described after its menu closed, which may name another element; nothing else. | Timestamps, element identity, and whether the menu gets a `context_open`. |
| A dead key and AltGr on the Danish layout | Notepad given the Danish layout by the driver's layout step (the runner's own is US); a click into the editor, the dead acute and E, AltGr held with E, then Home and a click into the editor, then Ctrl and AltGr held with End, all real key presses with scan codes. | The click; one `type` of `é€`; Home with `alt_graph` alone; the click with `alt_graph` alone; End with `ctrl` and `alt_graph`, never the Ctrl and Alt that Windows holds for AltGr itself. Nothing else. | The stated start-point gap; nothing else. | Timestamps and element identity. |
| A file saved from the Save As dialog | `saved` by key presses, Ctrl+S, the full path of a new file in the scratch folder typed into File name by key presses, and a click on the dialog's Save button (found by its control id, 1). | The click on Save and, right after it, one `file_dialog` of type `save_as` naming that path and Notepad, in the click's context (DCP-6). | The stated start-point gap; nothing else. | Timestamps, element identity, and what the dialog's keys and switches hold. |

## Retries and flaky tests

One worker: the tests share the machine's keyboard, mouse and foreground window. A failed test runs once more, traced, so the run keeps a trace of it. A test that passes only on that retry fails the run (`failOnFlakyTests`). The job uploads `test-results/` (artifact `desktop-e2e-results`) on every run: the `app.log` of each test that starts the app, the exported document of each test that exports, and for a failed test its trace and screenshot.

The job runs the driver's own tests first, before it builds the app: the planner's (`driver/plan.test.mjs`) and the window test (`driver/drive.test.ps1`). A red window test means the keys or clicks do not arrive on that runner, and the job stops there, in minutes instead of after the build.

## Running the suite

On a Windows machine nobody is using, since the suite takes over the keyboard and the mouse, as a Windows user with no Docent API keys stored and any installed Docent closed. The suite's app keeps its projects in a temporary folder, but it shares the WebView folder and Windows Credential Manager, where the app keeps its keys, with an installed Docent of the same user:

```powershell
npm ci
npm run sync-shared
npm run build:desktop-dist
cd packages/desktop/src-tauri
cargo build --release --features tauri/custom-protocol
cd ../tests/e2e
npm ci
cd ../../../..
npm run test:e2e:desktop
```

`DOCENT_DESKTOP_EXE` points the fixture at another build of the app.

### Capture timings

`DOCENT_CAPTURE_TIMINGS=1` in the app's environment turns on the capture timings, which say how long the typing worker took over its steps, and how long the keyboard hook took to read the input method at a key press:

- Each time a capture stops, the app writes one block to stderr, except for a capture held from its start to its stop, as a re-record's capture is where it stops with the re-record: it writes none. A capture that measures at any time while it runs writes its block even where no event came, every step then `-`. The capture that records before a re-record opens stops as it opens, and its block holds what it measured. An app ended while it records writes none, and an event a worker is still handling when the stop's wait for the workers runs out is not in the block.
- Each line is a step and its largest duration in ms, or `-` where none was measured, and the counts of the looks at the focused control ahead of any key, by how they ended. The words are those of [`timing_lines.rs`](../../../packages/desktop/src-tauri/src/capture/timing_lines.rs).
- A key's `settle` line is the whole of settling the key on the control it was pressed in. The `settle-` lines after it are the calls inside it that can wait on the system or on a program, one line a call. Each line holds its own largest duration, which need not be of the same key, so the `settle-` lines do not add up to `settle`, as the steps of a subject do not add up to its `total`.

  | Line                     | The call it times                           |
  | ------------------------ | ------------------------------------------- |
  | `settle-focus-count`     | The focus count read                        |
  | `settle-foreground`      | The check that the key's window is in front |
  | `settle-focused-control` | The focused control asked for               |
  | `settle-title`           | The title of the key's window               |
  | `settle-nature`          | The look at what the control is             |
  | `settle-describe`        | The control's description                   |

- The `key-hook` lines are the keyboard hook's read of the input method at a key press, which runs on the hook before the key reaches the typing worker and is in no `key` line. A read is measured for each key press of a recorded window, except a press of Shift, Ctrl or Alt alone, and except while the timings are held. A key attributed to no window has a `key` line and no `key-hook` line: the hook reads nothing for it. An Alt pressed alone, which is written, has a `key` line and no `key-hook` line either.

  | Line                  | What it times                               |
  | --------------------- | ------------------------------------------- |
  | `input-method-window` | Finding the control's input-method window   |
  | `open-status`         | The question whether the input method is on |
  | `conversion-mode`     | The question for its conversion mode        |
  | `total`               | The whole read                              |

- Every key and value change of a recorded window is measured, in any field, and so is a key attributed to no window (a key the system takes while an excluded window is in front, DCP-14). Not measured: anything in a re-record's capture, which is held from the opening of the re-record to the next start of a capture that is not a re-record's, a pause during the re-record included; a key or value change of a window that is not recorded (Docent's own when it is excluded among them); and a press of Shift, Ctrl or Alt that is not written. Where a re-record is cancelled while it records, its capture ends with it; where the recording was running before the re-record, a capture is started in its place, the recording's own, and measures.
- The block shows whether at least one key and at least one value change took each step, never how many, in what order or how far apart. A masked field shows as masked there, by which steps are filled, as it does in a recording.
- A release build has no console, so the block is seen only where the app's stderr is redirected, as this suite's fixture does into `app.log`. The fixture sets the switch for every app it starts, and as a test ends it pauses a capture that still records, so a test that fails while it records keeps the block in its `app.log`, unless that capture writes none (above) or the block does not come within 5 s of the pause, which the job log then says. This pause at the end is checked by no test, since no test fails on purpose.
- The switch is off by default and changes no action.

The tests that hold this are in the [worker-pool, lifecycle and timing-switch rows](../desktop-rust.md#suite-layout) of the Rust tests, in the in-module tests of `timing_lines`, which hold that a step keeps its largest duration and which lines the block has, in their order, and in the [`panel-rerecord-timings.spec.js` row](../integration/desktop.md#what-the-suite-covers) of the desktop integration tests, which holds when the panel tells the backend to hold the timings and to measure again. The Rust tests read the block from a channel in place of stderr. No Rust test presses a real key with the timings on, so that the hook's read fills the `key-hook` lines is held by no test. The write to stderr is held by every test that commits and exports through `helpers/recording.js` in this suite: each pause there must write a block to `app.log` with a `key total` duration, so the keys typed were measured.
