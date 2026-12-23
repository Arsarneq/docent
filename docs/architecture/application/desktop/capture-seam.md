# Desktop Capture Seam

The cross-platform boundary inside the desktop application. One Tauri crate serves every desktop OS, and native capture sits behind a single trait, so a per-OS backend slots in without touching the commands, the frontend, or the platform-agnostic pipeline. A future capture surface (for example Linux, [docent#84](https://github.com/Arsarneq/docent/issues/84)) builds against this document. Today's only native backend is Windows, documented in [capture principles](windows/capture-principles.md) and [the capture pipeline](windows/capture-pipeline.md).

---

## The seam: `CaptureLayer`

`src/capture/mod.rs` defines the platform-agnostic `CaptureLayer` trait and
the shared data types (`ActionEvent`, `ActionPayload`, `ElementDescription`,
locator entries) every backend produces. A backend implements:

| Method                                       | Obligation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `start(sender)`                              | Begin observing native input and stream every captured action through the provided channel. Returns an error where capture cannot run.                                                                                                                                                                                                                                                                                                                                                                                |
| `stop()`                                     | Stop observing. Runs the commit flush barrier ([DCP-2](windows/capture-principles.md#architecture)) as it stops, with the completion sentinel last on the action stream, so a step commit reaches completeness through `stop` alone. Then tears down: an input thread that has not exited within its bound is abandoned, so `stop()` returns, and what the workers hold is kept as [DCP-12](windows/capture-principles.md#worker-delivery-guarantees) states. Returns the barrier's report, as `commit_barrier` does. |
| `is_active()`                                | Report whether capture is running.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `check_permissions()`                        | Report whether the OS grants what capture needs (Windows: always granted; a Linux backend would check its accessibility service). The obligation exists for a backend that needs a real readiness probe.                                                                                                                                                                                                                                                                                                              |
| `list_windows()`                             | Enumerate visible windows for target-application selection (`WindowInfo`: a platform-opaque window id, title, process name, pid).                                                                                                                                                                                                                                                                                                                                                                                     |
| `set_excluded_pid(pid)`                      | Arm or clear self-capture exclusion for the given process.                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `set_included_pid(pid)`                      | Set or clear the target-application filter.                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `commit_barrier()`                           | Run the commit flush barrier ([DCP-2](windows/capture-principles.md#architecture)) and report `{ barrier_id, wedged_workers, completion }`. `completion` is `marker_ordered`, `fallback_drained` (never a success shape; `wedged_workers` is then 0 and says nothing), or `not_run` with barrier id 0, where no capture was active. An active barrier runs whole and emits a sentinel with a real id even with empty buffers.                                                                                         |
| `set_timings_measuring(measuring)`           | Measure the capture timings or not: not in a re-record's capture. It holds for the running capture and for every capture started after, until told otherwise; which captures write a block is stated in the [desktop end-to-end suite's doc](../../../test/e2e/desktop.md). The trait's default does nothing, for a backend that keeps no timings.                                                                                                                                                                    |
| `set_recording_contexts(recording, windows)` | Name the recording the next capture records into and the windows its entries are in, from which the backend decides which windows count as introduced ([DCP-20](windows/capture-principles.md#the-switch-ahead-of-a-windows-first-action)). It holds for every capture started after, until told otherwise. The trait's default does nothing, for a backend that writes no switches.                                                                                                                                  |

The rest of the crate refers to the implementation only through the `Capture` type alias, selected per compile target with a `#[cfg(target_os = ...)]` arm. A new platform adds its arm and points the alias at its backend type.

## What a backend inherits

The pipeline around the seam is platform-agnostic and reusable, so a per-OS
backend implements observation, not delivery:

- **The worker pool** (`src/capture/worker_pool.rs`). Routing, sequence numbering, the held-buffer drains, the flush barrier, and the bounded shutdown are generic over a second, finer seam: the `AccessibilityBackend` trait. A platform implements it for its accessibility queries (element-at-point, focused element, window title/rect, dialog reading). The Windows backend runs its capture through this pool; a new platform can do the same and inherit the delivery guarantees wholesale. A backend keeps the pool's record of the fields that took a paste or a drop across a pause, handing it to each new pool (`WorkerPool::with_marked_fields`), since a pool made with `new` starts an empty one.
- **Shared classification logic.** Free of platform API calls, so it compiles on every target:
  - scroll debounce/coalescing, the process-filter base rule and the executable-name comparison (`src/capture/scroll.rs`);
  - timing constants and predicates (`src/capture/timing.rs`);
  - which keys are down (`src/capture/held_keys.rs`), what a key press means on the keyboard layout (`src/capture/key_value.rs`, `src/capture/layout_file.rs`, `src/capture/waiting_accents.rs`) and the name of the physical key (`src/capture/physical_key.rs`);
  - which input a selection event follows (`src/capture/selection_input.rs`);
  - the click's pre-capture within its budget (`src/capture/pre_capture.rs`);
  - whether the hooks went silent (`src/capture/hook_watch.rs`), and the measurements for diagnosis (`src/capture/hook_diagnostics.rs`, `src/capture/timing_lines.rs`);
  - action/element mapping and the coordinate fallback (`src/capture/action_mapping.rs`, `src/capture/element_mapping.rs`, `src/capture/coordinate.rs`);
  - the value listener's thread, its one watch and what a value-change event leaves, with the platform's side of a watch injected (`src/capture/value_listener.rs`).
- **The language readers** (`src/capture/language.rs`). The rules that read a platform's answers (a list of language names, a language tag, which locale identifiers name a language) are pure and compile on every target. The module also holds the one read the pipeline makes outside the `AccessibilityBackend` trait: the user's language preference, stamped on every action where it is built, buffered flushes included, which hold no backend. The module picks the platform's reader per target, and a platform with no reader reports none, which a recording states as null.
- **The command layer and frontend.** Tauri commands and the panel speak only to the trait; nothing above the seam names a platform.

## What a backend must satisfy

- **The data contract.** `ActionEvent`/`ActionPayload` mirror the desktop schema family. A backend emits only schema-defined action types, and the internal-only fields (the sequence id, the barrier sentinel, the hook-silence notice of DCP-22) never reach a stored or exported recording.
- **The capture doctrine.** The [core capture principles](../../system/capture-principles.md) govern every platform. Each OS surface adds its own capture-principles document beside [`windows/`](windows/capture-principles.md), stating its capture surface, proxies, correlation rules, and delivery guarantees (below). The [docs map](../../../README.md#reserved-areas) reserves `architecture/application/desktop/linux/` for the next OS surface's document.
- **The delivery guarantees.** Ordered delivery, the commit flush barrier, and the no-drop shutdown are part of what "capture" means here. A backend that bypasses the shared pool must still provide them ([Windows capture principles](windows/capture-principles.md), DCP-2 and DCP-12).

## The stub backend — compile-only posture

On targets without a native backend, the `Capture` alias points at `stub::UnsupportedCapture` (`src/capture/stub.rs`). It keeps the crate compiling and honest on every OS while referencing no platform SDK:

- `start` returns a platform error naming the unsupported OS;
- `check_permissions` reports not granted, with the same message;
- `list_windows` returns an empty list;
- the PID setters accept and ignore;
- `stop` succeeds;
- `set_timings_measuring` and `set_recording_contexts` do nothing;
- `commit_barrier` is a no-op reporting barrier id 0 with completion `not_run`, since nothing is ever buffered where nothing is ever captured.

CI holds the posture. The desktop test workflow's cross-platform job compiles and lints the crate on Windows **and** Linux (see [Desktop Rust tests](../../../test/desktop-rust.md#classification-and-ci)). So a change that breaks the seam on a stub platform is red before any Linux backend exists. Linux X11 and Wayland backends are tracked in [docent#84](https://github.com/Arsarneq/docent/issues/84) and [docent#85](https://github.com/Arsarneq/docent/issues/85). macOS is not a target ([docent#83](https://github.com/Arsarneq/docent/issues/83)).
