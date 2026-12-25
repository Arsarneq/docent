# Test

How Docent's own suites verify that the **application behaves as designed**: the inside-out lens, whose tests prove the capture **software** itself works. Its counterpart is [Verification](../verification/scripted-truth-corpus.md), which looks outside-in and proves the recorded **data** keeps the guarantees the format makes to a consumer ([Replay Sufficiency](../requirements/replay-sufficiency.md)).

This area is documentation _about_ the suites: what each covers and the doctrine behind it. The commands that run the suites by layer and by package are in the [contributing guide](../../.github/CONTRIBUTING.md#running-tests). A suite doc's "Running the suite" section, where it has one, carries what running that one suite takes: its one-time harness install (which the guide links), the invocations particular to the suite, and the guide's command for it beside them. So its first run reads in one place. [Running CI locally](../guides/local-ci.md) covers running the CI jobs on your own machine.

## The suites

One row for each suite this area has a page for, from the bottom of [the pyramid](strategy/test-pyramid.md) up. The job table in [CI gates](../guides/ci.md#path-filtered-test-jobs) says which CI job runs a suite, on which runner and when.

| Suite                                               | Layer                                                                                                                                       | Tests in                                                                                                                                                                                                           | How to run                                                                             |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| [Unit tests — JavaScript](unit.md)                  | Unit                                                                                                                                        | [`packages/shared/tests/unit/`](../../packages/shared/tests/unit/), [`packages/desktop/tests/unit/`](../../packages/desktop/tests/unit/), [`packages/extension/tests/unit/`](../../packages/extension/tests/unit/) | [Running Tests](../../.github/CONTRIBUTING.md#running-tests) in the contributing guide |
| [Desktop Rust tests](desktop-rust.md)               | Unit in `src/`; unit or integration in `tests/`, where [each file's source decides](strategy/test-pyramid.md#rust-test-self-classification) | [`packages/desktop/src-tauri/src/`](../../packages/desktop/src-tauri/src/), [`packages/desktop/src-tauri/tests/`](../../packages/desktop/src-tauri/tests/)                                                         | [Running the suite](desktop-rust.md#running-the-suite)                                 |
| [Desktop integration tests](integration/desktop.md) | Integration                                                                                                                                 | [`packages/desktop/tests/integration/`](../../packages/desktop/tests/integration/)                                                                                                                                 | [Running the suite](integration/desktop.md#running-the-suite)                          |
| [End-to-end tests — extension](e2e.md)              | End-to-end                                                                                                                                  | [`packages/extension/tests/e2e/specs/`](../../packages/extension/tests/e2e/specs/)                                                                                                                                 | [Running the suite](e2e.md#running-the-suite)                                          |
| [End-to-end tests — desktop](e2e/desktop.md)        | End-to-end                                                                                                                                  | [`packages/desktop/tests/e2e/specs/`](../../packages/desktop/tests/e2e/specs/)                                                                                                                                     | [Running the suite](e2e/desktop.md#running-the-suite)                                  |

## Documents

- [Test strategy — the pyramid](strategy/test-pyramid.md): how the suites are layered (unit / integration / e2e) and how each test's layer is determined, including Rust test self-classification.
- [Test strategy — coverage reporting](strategy/coverage.md): how coverage reaches Codecov and how it is sliced by flag (layer × language) and component (package).
- [Test strategy — mutation testing](strategy/mutation.md): the weekly mutation-score signal (Stryker for JavaScript, cargo-mutants for Rust), what is mutated and why, and the ratchet-not-fixed-bar thresholds.
- [Unit tests — JavaScript](unit.md): the shared, desktop, and extension unit trees, with what each suite covers, file by file, and the discovery shape they share.
- [End-to-end tests — extension](e2e.md): the extension's Playwright suite (real Chrome, real input), covering the capture specs plus the panel, service-worker, and sync flows, and the harness contract they run under (frame readiness, one-worker serialization, retries, settle waits).
- [End-to-end tests — desktop](e2e/desktop.md): the desktop app's suite on Windows: the built app, its panel driven over WebView2's DevTools port, other programs and dialogs given real keyboard and mouse input, and the file it exports.
- [Desktop Rust tests](desktop-rust.md): the Tauri crate's cargo suite, covering the in-module unit tests, the test binaries (property tests included), the real-input integration suite, and how each test classifies itself for CI.
- [Desktop integration tests](integration/desktop.md): the Playwright suite that drives the built desktop frontend against a mocked Tauri backend.
- [Backward-compatibility fixtures](backward-compat.md): the frozen-export corpus that proves an older `.docent.json` still validates by shape against the current schema.

Known gaps, things a person can do that no test does, are listed on each platform's own page: [the extension](e2e.md#what-no-test-does) and [the desktop](desktop-rust.md#what-no-test-does).

## Reserved areas

A folder is created only when its first real doc lands, as in the [documentation map](../README.md).

- `integration/<surface>.md`: a new surface's integration suite, beside [`integration/desktop.md`](integration/desktop.md).
- `e2e/<surface>.md`: each surface's end-to-end suite. The desktop's is [`e2e/desktop.md`](e2e/desktop.md); the extension's is [`e2e.md`](e2e.md).
