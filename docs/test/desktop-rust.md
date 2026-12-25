# Desktop Rust Tests

Orientation for the desktop application's Rust test suite: what exists, how it runs, and where a new test goes. The suite lives in the Tauri crate (`packages/desktop/src-tauri/`). It verifies the capture backend: input classification, element/action mapping, the capture worker pool, persistence commands, and the capture layer driven by real OS input.

## Suite layout

Tests live in two places:

- **In-module unit tests:** `#[cfg(test)]` modules beside the code they pin, in `src/`: the capture modules (`action_mapping`, `coordinate`, `element_mapping`, `held_keys`, `hook_diagnostics`, `hook_watch`, `key_value`, `language`, `layout_file`, `physical_key`, `pre_capture`, `scroll`, `selection_input`, `timing`, `timing_lines`, `uia_core_api`, `value_listener`, `variant`, `waiting_accents`, `windows`, `worker_pool`, `stub`) plus `commands`, `secret_store`, and `sync_http`. These run under `cargo test --lib`.
- **Test binaries:** the `.rs` files directly in `packages/desktop/src-tauri/tests/` (Cargo convention), listed below. A new one joins the table in the change that adds it, and a CI lint holds the two in agreement. A subject two binaries reach from different angles stands in both rows. A file in a folder below it (`tests/support/`) is shared code rather than a binary.

**Top-level-only is the rule, and this paragraph is where it lives.** CI's discovery step reads only the files directly in `tests/`, so the lint refuses a binary that a local `cargo test` runs and CI never sees: the directory form `tests/<name>/main.rs`, or a crate manifest that states the test targets itself (a `[[test]]` stanza, the same array as a root-table `test = [ … ]` value, or a `[package]` `autotests` key). Widening the discovery is a deliberate change that moves every surface that states or holds the rule: the test workflow's `Discover Rust test layers` step, the lint (`scripts/check-test-inventory.js`) with its unit tests, [the test pyramid](strategy/test-pyramid.md)'s sentence on the Rust layout, this paragraph, and any other that states it.

<!-- prettier-ignore -->
| Test file | Covers |
| --- | --- |
| `action_mapping_test.rs` | Action-mapping invariants: valid timestamps, `frame_src` null, and every mapped type in `VALID_ACTION_TYPES`, the list [`rust-action-types-lock.test.js`](unit.md#desktop-application) holds equal to the composed desktop schema's action types. |
| `capture_integration.rs` | The real-input integration suite: user actions captured, programmatic side effects filtered, deduplication suppressions, a Tab press that moves the focus writing no `focus`, OS-chrome and taskbar proxies, selection correlation. No captured key states the input method's conversion mode without its open status, or one beyond the bits the format writes. A scroll box of a web page is driven in Chrome, or in Edge where Chrome is not installed. |
| `capture_lifecycle_test.rs` | The `CaptureLayer` start/stop state machine (starting twice, stopping when stopped, `is_active()`, a bounded restart), the commit flush barrier at a commit and at a stop, and the block of capture timings a stop writes, or does not write for a held capture. No real input. |
| `capture_mode_test.rs` | `accessibility` vs `coordinate` capture-mode selection. |
| `commands_test.rs` | `load_state`/`save_state` persistence logic (APPDATA overridden to a temp directory). |
| `control_look_test.rs` | How the Windows backend describes a control from its window handle, against real windows of the test process and with no input sent: a field, a password field, a window that holds fields, a control's value, a window that is gone or closes meanwhile, and what a focus change a program reported gives. Also which windows the desktop guard (below this table) counts as left by a test. |
| `coordinate_dpi_test.rs` | Multi-monitor and DPI coordinate math over the coordinate module's pure helpers. |
| `coordinate_test.rs` | Coordinate helper properties (`relative_coordinates`, `fallback_element`, `create_window_rect`) in isolation. |
| `corpus_capture.rs` | The [scripted-truth corpus](../verification/scripted-truth-corpus.md) producer (desktop leg) and the desktop conformance-vector fixture producer. |
| `element_mapping_test.rs` | UIA properties → `ElementDescription` mapping completeness; a description states the process and window it was read from, and writes neither. |
| `file_dialog_test.rs` | Real file-dialog navigation (Notepad's Open dialog) produces no spurious events. |
| `passive_observer_test.rs` | The desktop observes from outside (core CP-20): no source names a listed call into another process or a hook that runs in one, and the application's own code names no listed call that sends input or changes a window. |
| `focus_not_written_test.rs` | A focus change writes no `focus` action (DCP-13): no capture source outside the mapping of the format's type builds one. |
| `locator_pairs_test.rs` | The pair rules for a locator candidate's statistics (`locator-pair-invariants` in [sufficiency-lint.md](../verification/sufficiency-lint.md)), held by the Windows capture tests; the binary calls no Windows API, so it runs wherever the crate builds. |
| `real_window_tests_test.rs` | Two rules on the tests that use real windows, held by reading their source: a unit test that opens a real window or dialog carries the `real_windows` serial mark (§Where a new test goes), and a test in a file that shares the desktop holds the desktop guard as its first statement (below this table). The file's header says which calls the reading does not follow. |
| `password_test.rs` | Password masking: a password field's recorded `value` is always the mask glyph. |
| `pid_filter_test.rs` | The platform-agnostic PID base filter: own-process events discarded while self-capture exclusion is enabled, every other resolvable process kept whether that setting is on or off, and events from an unresolvable window (PID 0) discarded either way. |
| `scroll_test.rs` | The batch algorithm's debounce and floor relative to the timing constants, plus one accumulator/batch boundary agreement; not the settle's value (`src/capture/timing.rs`'s debounce boundary cases hold it) or the accumulator's not-yet-elapsed branch (`windows_capture_test.rs`, `scroll.rs`). |
| `timing_switch_test.rs` | The capture timings switch: on only where `DOCENT_CAPTURE_TIMINGS` is `1`. A binary of its own, since it sets the process's environment. |
| `windows_capture_test.rs` | Pure-function and state-machine units: state transitions, the scroll accumulator and batch scroll, PID filtering, and the file-dialog helper. |
| `worker_pool_test.rs` | The worker pool from a raw event to the written action, over a mocked accessibility backend. Order and delivery: sequence numbers, shortest-queue dispatch, typing and sticky routing, drag-pair and double-click routing, the flush at a commit, and the rescue of what a dead worker held (DCP-2, DCP-10, DCP-12). Typing: what is written as text and when typing ends (DCP-9), the element a keystroke belongs to (DCP-16), dead keys (DCP-17), a value read late (DCP-18, whose two open cases are pinned as they are), masking (DCP-11), pastes, keys with an input method on and an Alt pressed alone (DCP-13), and what a `key` states (DCP-19). Windows: the opens, closes and switches written, what they are named by, and the switch ahead of a window's first action (DCP-6, DCP-7, DCP-20). Elements: capture mode, locators, the facts of a description, and which elements the scope filters keep (DCP-3, DCP-14, DCP-15). Also `select`, scrolls, the file-dialog proxy and the capture timings. |

**Property-based tests** use [`proptest`](https://docs.rs/proptest) (the convention set in the [contributing guide](../../.github/CONTRIBUTING.md#rust)). Nine of the binaries above (`action_mapping_test`, `capture_mode_test`, `coordinate_dpi_test`, `coordinate_test`, `element_mapping_test`, `password_test`, `pid_filter_test`, `scroll_test` and `worker_pool_test`) state their contract as `proptest!` properties over generated inputs. `worker_pool_test.proptest-regressions` is proptest's committed regression-seed file (inputs that once falsified a property, replayed on every run) and stays in the repository. proptest only appends to such a file: a `*.proptest-regressions` file beside an integration test, or a `.txt` file under a `proptest-regressions/` directory for a test in the crate's source tree (the lint below holds both layouts), so each seed line in such a file carries a dated review note after proptest's own text (`# reviewed <YYYY-MM-DD>: <why kept>`), which proptest does not read. A seed a run leaves behind arrives without one, and the [`check-proptest-seeds.js`](../../scripts/check-proptest-seeds.js) lint (`npm run lint:proptest-seeds`) reds until the seed is kept with a note or deleted.

The suites that synthesize real OS input (`capture_integration.rs`, `corpus_capture.rs`, `file_dialog_test.rs`) drive the `enigo` crate, or Windows' `SendInput` itself where a test needs a key sent in a way the crate does not send it, and are `#[serial]`. They share the machine's input layer, run one at a time, and expect the keyboard and mouse to be left alone while they run.

Every test in `capture_integration.rs`, `corpus_capture.rs` and `control_look_test.rs` holds a `DesktopGuard` (`tests/support/desktop_guard.rs`) as its first statement; `real_window_tests_test.rs` reads the three files and fails on a test that does not. The one test left out is `a_window_in_its_own_process` in `capture_integration.rs`: another test starts it in a process of its own and ends that process. The guard puts the desktop in front before the test. When the test ends, the guard fails it with `TEST LEAK`, naming what was left, where:

- a window is still shown that was not there before (a window of another program of class `tooltips_class32` or `SysShadow` is not counted, shown or hidden: the system's tooltips and pop-up shadows follow where the pointer rests),
- a window shown before is hidden, or
- a modifier key or mouse button is still held down.

Failed or not, it then closes the windows this process left, releases the held keys and puts the mouse pointer back.

## Running the suite

```bash
# From the repository root
npm run test:desktop:rust     # cargo test --manifest-path packages/desktop/src-tauri/Cargo.toml

# Or directly from the crate
cd packages/desktop/src-tauri
cargo test
cargo test --test worker_pool_test   # one binary
```

The crate's build expects `packages/desktop/dist/` to exist (the Tauri build script reads it). `npm run build:desktop-dist` produces it; CI creates it empty for test runs. A full local `cargo test` includes the real-input suites (hands off the machine while they run) and `file_dialog_test`, which launches Notepad and a real file dialog and refuses to start while another Notepad window is open. On Windows, the `windows` module's in-module tests also open common Open and Save As dialogs of their own. They open them on a thread of the test process with no input synthesized, and close them themselves. They run in CI.

## What no test does

Known gaps, not a complete list: a person can do these things while recording, and no automated test does them with real input.

- click a title bar's minimize or maximize button (the close button is clicked);
- move a window by its title bar, or resize it by an edge (no drag case takes hold of the title bar or an edge);
- copy in one program and paste in another;
- switch window with a taskbar button (the taskbar click lands on an empty part);
- snap a window with Win+Arrow;
- press Win+D, Win+L or Ctrl+Shift+Esc, which the system takes before the hooks are handed them ([DCP-13](../architecture/application/desktop/windows/capture-principles.md#exceptions-within-the-surface)).

## Classification and CI

Each test file classifies itself from its own source. CI's discovery step derives the layers, so adding a test never edits a workflow. [The test pyramid](strategy/test-pyramid.md) owns the classification rules and the `ci-skip` marker. The short version a test author needs here:

- a top-level `use enigo` makes a binary **integration**;
- everything else is **unit**;
- a `ci-skip` marker excludes a file from CI entirely.

In CI the suite runs on Windows (the platform with a real capture backend). It runs as a unit and an integration `cargo llvm-cov` run, so each lands under its own coverage flag (see [coverage reporting](strategy/coverage.md)). Clippy runs over the crate's Cargo targets, so these test sources and the `#[cfg(test)]` modules are linted too. The invocation that decides which targets those are has its home in the Clippy row of [CI gates](../guides/ci.md#the-lint-and-freshness-gates) (§CI-1); any other statement of it repeats it exactly. A separate job compiles and lints the crate on Windows and Linux without running its tests.

## Where a new test goes

- **A unit of one module's private logic:** the module's `#[cfg(test)]` block in `src/`. One that opens a real window or dialog also carries `#[serial_test::serial(real_windows)]`: the crate's unit tests run in parallel in one process, and two tests that each open a window share the foreground and the focus.
- **Anything exercising the crate's public surface:** a file in `tests/`, named `<concern>_test.rs`, beside the ones above. Add a top-level `use enigo` only if it genuinely synthesizes input (that import is the integration classifier), and add `#[serial]` if it does.
- Whether a new binary joins the mutation run's per-mutant test list is not a choice made here. The membership criterion in [mutation testing](strategy/mutation.md) (§MUT-7) decides it from what the binary reaches and how it runs. The test-inventory lint holds the list to the set that criterion derives.
