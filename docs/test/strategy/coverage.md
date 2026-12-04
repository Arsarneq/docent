# Test strategy — coverage reporting

How Docent's test coverage reaches Codecov, and how it is sliced. [The test pyramid](test-pyramid.md) describes the layers it reports on.

Each rule carries a stable identifier (**COV-n**) so other documents, reviews,
and checks can cite it precisely. Identifiers are never renumbered; a retired
identifier stays reserved and is never reused. How each rule is verified — by an
existing named check, by a check that could be built, or by judgment — is
recorded per rule in the [clause registry](../../clause-registry.json). The key
words MUST, MUST NOT, SHOULD, and MAY are to be interpreted as described in
[RFC 2119](https://www.rfc-editor.org/rfc/rfc2119). Keywords appear on a
clause's operative requirement where it has one; definitional clauses bind as
stated without a keyword, and subsidiary absolutes inside a clause inherit its
force. A clause's scope runs from its marker to the next marker or heading;
identifiers reflect minting order and can appear out of numeric sequence.

## How coverage reaches Codecov

**COV-1.** Each coverage-producing test job publishes its `lcov` as a build artifact instead of
uploading to Codecov directly. A single terminal `coverage-upload` job then
collects every artifact and uploads them back-to-back. This keeps the Codecov PR
comment from sitting on a stale intermediate value while jobs finish minutes
apart — the comment only converges once it has seen every upload, so bunching
them makes it correct sooner. If a job is skipped by a path filter, its artifact
is absent and that upload is silently skipped; Codecov `carryforward` keeps the
flag's last-known coverage.

## Flags and components

**COV-2.** Coverage is sliced two ways. **Flags** encode _how_ lines were
covered — the pyramid layer (`unit`, `integration`, `e2e`) crossed with
language (`javascript`, `rust`), exactly the flags `.github/codecov.yml`
defines. **Components** encode _which package_ the code lives in (`extension`,
`desktop`, `shared`) — exactly the path-based filters `.github/codecov.yml`
defines.

## Closed-world tracked-file lists (e2e and desktop integration)

**COV-3.** The two browser-driven Playwright suites cannot instrument source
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
rule — **a Docent source file the suites load reports no e2e/integration
coverage until it is added to the matching `TRACKED_FILES` list** in the same
change. An omitted file still executes under the suites; its lines are silently
absent from the lcov and never a red check on the coverage side, which is why
the lint below holds the rule.

`scripts/check-test-inventory.js` (the `lint` job's test-inventory gate) holds
both directions. Every entry of each registered list names a tracked source
file, an entry that carries both a served-URL match and a source path names one
and the same file, and no file is stated twice. Each suite's loaded scripts are
derived statically — the page's `<script src>` tags, the extension manifest's
service worker and side panel, the scripts the service worker injects, and
everything those reach through literal relative imports within the package — and
a loaded first-party script that is in neither the list nor the registration's
reasoned `excluded` entries reds, as does a listed script nothing loads and an
exclusion with no reason, a repeated one, or one excusing a file already listed
or not loaded. A derivation that reads nothing (no script tag, an unreadable
page, an import it cannot resolve) reds too. Two kinds of loaded file are
outside the lists, and each has its stated reason: the synced `shared/` layer
of both platforms, structurally, since the served copies cannot map back to
their `packages/shared/` sources; and the desktop `tauri-bridge.js`, the one
excluded file, which is served as an esbuild bundle that inlines
`@tauri-apps/api` (`scripts/build-desktop-dist.js`), so its V8 offsets do not
map onto `src/tauri-bridge.js`. What the derivation cannot see is a script
chosen by a computed `import()`; the only one, the extension's validator load,
targets a `shared/` file.
