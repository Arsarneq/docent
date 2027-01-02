# Test strategy — coverage reporting

How Docent's test coverage reaches Codecov, and how it is sliced. [The test pyramid](test-pyramid.md) describes the layers it reports on.

Each rule carries a stable identifier (**COV-n**). [Reading a clause](../../guides/docs-governance.md#reading-a-clause) says how a rule binds, with or without a key word such as MUST, how far its clause runs, what the identifier promises, and where to see how the rule is verified.

## How coverage reaches Codecov

**COV-1.** Each coverage-producing test job publishes its `lcov` as a build artifact instead of
uploading to Codecov directly. A single terminal `coverage-upload` job then
collects every artifact and uploads them back-to-back. This keeps the Codecov PR
comment from sitting on a stale intermediate value while jobs finish minutes
apart — the comment only converges once it has seen every upload, so bunching
them makes it correct sooner. If a job is skipped by a path filter, its artifact
is absent and that upload is silently skipped, and its flag
[carries forward](https://docs.codecov.com/docs/carryforward-flags), so that the
skip does not show as a drop in coverage.

## Flags and components

**COV-2.** Coverage is sliced two ways. **[Flags](https://docs.codecov.com/docs/flags)** encode _how_ lines were
covered — the pyramid layer (`unit`, `integration`, `e2e`) crossed with
language (`javascript`, `rust`), exactly the flags `.github/codecov.yml`
defines. **[Components](https://docs.codecov.com/docs/components)** encode _which package_ the code lives in (`extension`,
`desktop`, `shared`) — exactly the path-based filters `.github/codecov.yml`
defines.

## Closed-world tracked-file lists (e2e and desktop integration)

**COV-3.** The two browser-driven Playwright suites that report coverage cannot instrument source
files the way the unit runners do — they collect raw V8 coverage from live pages
and convert it to lcov afterwards. Each conversion filters the raw entries
against a **hard-coded, closed list** of source files and drops everything else:

- **Extension e2e** — `TRACKED_FILES` in
  `packages/extension/tests/e2e/global-teardown.js` (every script the suite
  loads from the extension's own sidepanel, background, content and `lib/`
  trees).
- **Desktop integration** — `TRACKED_FILES` in
  `packages/desktop/tests/integration/coverage-fixture.js` (the desktop
  frontend scripts, served from `dist/` and reported against `src/`).

The lists are closed worlds on purpose: page coverage sees every script a page
loads (test pages, injected mocks and third-party fixtures among them), and the
list is what keeps the report to Docent's own source. The cost is a maintenance
rule — **a Docent source file a suite loads reports no e2e/integration coverage
until it is added to the matching `TRACKED_FILES` list** in the same change; an
omitted file still executes, and nothing on the coverage side reds.

`scripts/check-test-inventory.js` (the `lint` job) holds the rule in both directions: a loaded first-party script that no list names fails, and so does a listed script nothing loads. A loaded script stays out of a list only through an exclusion with its reason, stated beside the list's registration (`TRACKED_LISTS` in that script). The check refuses a load form it does not read; a computed `import()` is stated in the registration, and the script it chooses stays unseen.
