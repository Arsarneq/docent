# JavaScript unit tests

This guide is for a contributor who looks for or adds a unit test, and for a reviewer checking how a clause is verified. It sets out the unit layer of Docent's JavaScript suites: the shared modules in `packages/shared`, the desktop frontend in `packages/desktop`, and the Chrome extension in `packages/extension`, each with its own `tests/unit` directory. They run on Node's built-in test runner against pure modules, injected fakes, and composed schemas, with no browser, no Tauri backend, and no network involved. The machinery and size-budget suites also run against the committed tree and the built artifacts themselves.

Where to look:

| You want to                                                | Go to                                                                                                                                                                                                                     |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Find what a test file covers                               | Its tree's table: [Shared modules](#shared-modules), [Desktop application](#desktop-application) or [Chrome extension](#chrome-extension)                                                                                 |
| Find the cases behind a clause's check-ref                 | The check-ref names the test file, or a check `scripts/check-<name>.js` whose cases are `check-<name>.test.js` in [Shared modules](#shared-modules)                                                                       |
| Add, rename or remove a test file                          | The same table: keep the file's one-line row there in step. `npm run lint:test-inventory` holds each table to its directory, and the paragraph just before [Shared modules](#shared-modules) states the shape a row takes |
| Run a suite                                                | [CONTRIBUTING § Running Tests](../../.github/CONTRIBUTING.md#running-tests)                                                                                                                                               |
| Know whether a suite runs the shipped code or a copy of it | The paragraph right after this table, and [CONTRIBUTING § Single-source logic](../../.github/CONTRIBUTING.md#single-source-logic)                                                                                         |
| See how this layer sits beneath the others                 | [The test pyramid](strategy/test-pyramid.md)                                                                                                                                                                              |

Where a suite does not run the shipped code it describes, it drives an extracted module, a copy of the shipped text, or a replica reshaped from it. A content script and a panel that awaits at the top level cannot be imported under the runner, nor can a module-private function. The service worker imports under the runner behind a fake `chrome` global, which is how the background sync-host and navigation-proxy suites drive it. The copies named in [CONTRIBUTING § Single-source logic](../../.github/CONTRIBUTING.md#single-source-logic) carry parity guards that hold them to the text that ships. The following are reshaped from the shipped code, and pin only themselves where they stand in for it or seed it:

- In the extension tree: the worker's replicated handlers beyond its append chokepoint, its frame-registration fixture, the panel suite's simulated send, cancel and export handlers, and the capture-timing suite's recent-action decision.
- In the shared tree: the settings state-machine suite's panel settings logic and, as fixture seeds, the sync suites' allowlisted projections (their baseline and payload builders).
- In the desktop tree: the import suite's stand-in validator.

Where a suite holds the module's output to one of those projections, the projection serves as an oracle there, and a drift fails the comparison.

Every tree is discovered the same way: a `node --test` glob over the test files at the top of its `tests/unit` directory. A file joins its suite by matching `*.test.js` there. A helper beside the tests is outside the suite because its name does not match. A file one directory deeper is outside it because the glob reads only the top level.

Every runner invocation (`node`, its own flags, `--test`) carries `--import` of `packages/shared/tests/support/git-env-preload.js`, by a path relative to where it runs: in the scripts of the root, the extension's and each reference implementation's `package.json`, and in each direct invocation of the test workflow. Each test file's process loads the preload ahead of the file. It drops every `GIT_*` name from that process's environment, so a caller's exported git variable (a hook's, a parent git process's, a CI step's) reaches no suite those invocations run. The helpers in `child-env.js` serve the suites that read, spawn or poison on purpose. The harness locks in `check-cli-smoke.test.js` hold the preload and its wiring on each of those surfaces.

The same preload loads `packages/shared/tests/support/isolation-guard.js`, which fails a test that leaves its process changed for the next test of its file. The tests of one file share one process. The guard notes the things in the table below before each test, ahead of the file's `beforeEach` hooks, and compares them after the test and the file's `afterEach` hooks have run, so what a `beforeEach` sets up, an `afterEach` puts back. A difference fails that test with `TEST LEAK` and one line per item:

| What is compared                                                                                                                                                                                                                                                   | Its `TEST LEAK` line                               | What the guard does not see                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| The own properties of `globalThis`, each by identity                                                                                                                                                                                                               | `global added`, `global changed`, `global removed` | A change inside an object a global already holds (a property set on `globalThis.chrome`, a method mocked on `Math`) |
| The timers that keep the process running, as the test ends                                                                                                                                                                                                         | `still running: Timeout`                           | A timer released with `unref`                                                                                       |
| The immediates queued. The guard waits one turn of the event loop so that a queued immediate has run before the next test starts (Node's own `fetch` queues one as a response ends); one still queued after that turn, because it queues itself again, is reported | `still running: Immediate`                         |                                                                                                                     |
| The names and values in `process.env`                                                                                                                                                                                                                              | `environment changed`                              |                                                                                                                     |
| The working directory                                                                                                                                                                                                                                              | `working directory changed`                        |                                                                                                                     |

A listener added to `process` is not seen either. What the guard does not see stays the test's own to put back and review's to read. A test that needs one of these changed puts it back itself, in its body or in an `afterEach`. What a file sets up once, at load or in a `before` hook, is part of what each of its tests finds and is not compared. The guard takes the tests of a file to run one at a time; under a `describe` with `concurrency` it would name the wrong test. `test-isolation-guard.test.js` holds the guard.

ESLint reads every JavaScript file under each package's `tests` directory, through `npm run lint:js` and the pre-push hook alike, with each runtime's globals declared in `eslint.config.js`. The commands that run each suite live in the [contributing guide](../../.github/CONTRIBUTING.md#running-tests). How this layer sits beneath the others is in [the test pyramid](strategy/test-pyramid.md), and how its coverage reaches Codecov is in [coverage reporting](strategy/coverage.md).

The tables below enumerate each tree. [`check-test-inventory.js`](../../scripts/check-test-inventory.js) holds them to the directories they describe on every pull request: a test file with no row, or a row naming something the tree's discovery does not select, fails the build. Each row is one line. [When a passage grows](../guides/docs-governance.md#when-a-passage-grows) says what to do with a Covers cell that grows. The tables are written unpadded under a `<!-- prettier-ignore -->` marker, so editing a row changes that line alone. The same check holds this shape.

## Shared modules

`packages/shared/tests/unit` — the session model and the format tooling around
it, the sync client with its detection, resolution, and scheduling layers, the
dispatch path, the shared rendering module, and the unit suites of the CI
machinery under `scripts/`.

<!-- prettier-ignore -->
| Test file | Covers |
| --- | --- |
| `abort-on-unretainable.property.test.js` | An inability to retain a version in recoverable form aborts the operation while preserving state, at both points a version is retained. |
| `accept-review.property.test.js` | Accepting a Review-and-Accept item applies the incoming change (for a project held here, its own name and metadata alone), advances the baseline per unit, and marks the item applied. |
| `agreed-unit-edit-push.test.js` | A recording, or a project's own name and metadata, that both sides agree on and that is changed here again, or a recording or project deleted here, before a pull brought back its push: when it is pushed, when it is offered for review, when it is a conflict, and which versions sent are kept, also after the person's decision on it. |
| `attention-indicator-derivation.property.test.js` | Derivation of the attention indicators from a sync state: which Units need attention, Review versus Conflict, and the row each sits on. |
| `auth-failure-halt.property.test.js` | An authentication rejection halts the cycle and leaves every deferred Conflict and Review recoverable. |
| `backward-compat.test.js` | Every frozen fixture export still validates against the current platform schema composed from its source layers. |
| `baseline-advancement.property.test.js` | The baseline advances only on confirmed agreement or adoption, never on push, and only for the unit agreed or adopted (a recording, the project's own name and metadata, or the whole project); and which stored reviews and conflicts a pull clears that finds both sides equal. |
| `brand-new-auto-add.property.test.js` | Brand-new Units are auto-added and recorded in the baseline, while a Unit absent locally but present in the baseline is never resurrected. |
| `build-size.test.js` | Size tripwires over the schema files, which stay lean because both platforms ship them. |
| `captured-actions.test.js` | What both panels show of the captured actions in no step, over a small stand-in for the page: rows that stay while the same and are drawn in the order given, another recording's replacing them, the note on how many were captured earlier, and the number named on each recording's row. |
| `capture-active-halt.property.test.js` | While capture is active a cycle starts no work at all, and the same state is allowed to sync once capture ends. |
| `changed-incoming-review.property.test.js` | An incoming change to a locally unchanged recording is deferred to Review whenever the toggle is off or the change is not a fast-forward. |
| `changed-local-outgoing-push.property.test.js` | A routine one-sided local change is pushed automatically, and only eligible Units reach the wire as local. |
| `check-action-pins.test.js` | The Actions pin guard: every `uses:` pins to a commit SHA, with local refs exempt, and every `codecov/codecov-action` step states `fail_ci_if_error: true`; the three shapes of a read that found nothing (no file, no `uses:` reference, no Codecov step) are refused on the check's own exit code, and each of the command line's verdicts is taken over a tree it scans. |
| `check-adapter-surface.test.js` | The adapter-seam admission test: the seam typedef's members held both ways against each concrete adapter the filename rule derives, and against the seam document's links (SC-3). |
| `check-architecture-figures.test.js` | The architecture-figure lint: the views a model declares, the digest of its sources, the pictures a document shows, the digest of a picture, and one message per way model, pictures and documents disagree. |
| `check-area-map.test.js` | The area-map admission test: each way `scripts/area-map.json` can rot, its pattern semantics, the exceptions and declarations it earns file by file, and the governing docs a file resolves to. |
| `check-capture-surface.test.js` | The capture-surface admission test: both platforms' closed enumerations, the scanned population and the admission list keyed over it, and the extractors' refusals. |
| `check-ci-filter.test.js` | The CI path-filter admission test: the test workflow's filter split, the held-flag holdings maps held to their filters both ways, and the script closure each heavy job gates on. |
| `check-clause-governance.test.js` | The clause-governance check: a file a clause cites owes the clause's document under the area map, with recorded exceptions keyed by the citation. |
| `check-clause-form.test.js` | The clause-form check: one home per rule and grown clause units, over an injected registry, documents and baseline. |
| `check-clause-preamble.test.js` | The clause-preamble admission test: the canonical line, its computed per-document variables, the section it links to, and the lowercase-keyword allowlist. |
| `check-clause-registry.test.js` | The clause-registry parity check: clause markers and `docs/clause-registry.json` rows agree, and each row's grammar, citations and test cases resolve, and a row whose check-ref claims a pin names its cases. |
| `check-cli-smoke.test.js` | End-to-end smoke tests that a check-script wrapper runs green over the committed tree, and the harness locks over the `child-env.js` helpers and the git-environment preload. |
| `check-clippy-invocation.test.js` | The clippy-invocation admission test: the workflow's Clippy run line, the CI guide's gates row and the spans the guides state agree (CI-1). |
| `check-command-surface.test.js` | The desktop command-surface admission test: commands, the event channel and the capability grants held to the application-shell clause (DSH-1). |
| `check-doc-closure.test.js` | The doc-closure admission test: the CI guides' job, gate-row and runner-cell claims held to the workflows both ways, and each `npm run` and script-key citation in tracked markdown to a defined script key. |
| `check-doc-reachability.test.js` | The reachability lint: an unlinked document fails, links inside code fences are never followed, and a tracked listing naming no document is refused on the check's own exit code rather than answering over nothing. |
| `check-docs-disposition.test.js` | The pull-request body format check, and its welds to the surfaces it reads: CONTRIBUTING, the PR template, the publish workflows, and each scheduled workflow's cron and guide cell. |
| `check-extension-surface.test.js` | The extension-surface admission test: manifest permissions, the message dispatcher, capture-path payloads and the introspection handle held to EPM-1, ERT-4 and ERT-5. |
| `check-fresh-clone-setup.test.js` | The documented extension setup check: the contributing guide's Chrome Extension block, extracted, built into a script and run. |
| `check-guide-controls.test.js` | The guide control-name lint over injected reads: each bold name and quoted text a user guide marks is held to the panel's sources (a bold name to control-bearing files only), the fragment readers for markup, scripts and Rust, and the admitted-spans list held both ways. |
| `check-licenses-npm.test.js` | The default-deny npm license gate: its denial paths and the SPDX expression evaluation behind them. |
| `check-no-release-outputs.test.js` | The release-output guard's two modes: a feature branch touches no release output, the automation branch carries nothing else, and which mode a run takes. |
| `check-npm-advisories.test.js` | The npm advisory gate, whose verdicts its header lists. |
| `check-tauri-versions.test.js` | The Tauri version-pair check: each `@tauri-apps/*` npm package against its crate on major.minor. |
| `check-pin-history.test.js` | The pin-history probe over an injected reader: each SHA-pinned action held to its upstream's default-branch history, and each verdict its command line takes. |
| `check-pr-title.test.js` | The Conventional Commits title validator, whose verdict becomes the squashed commit subject. |
| `check-proptest-seeds.test.js` | The proptest seed-file check over injected reads: each committed seed file keeps proptest's header and a dated review note on every seed line. |
| `check-release-tag.test.js` | A release tag's pre-release suffix and the release's pre-release flag agree in both directions. |
| `check-schema-echo.test.js` | The schema-echo admission test: the session-format and sync-protocol tables held to the composed schemas in both directions. |
| `schema-release-prune.test.js` | The release's two write paths, `auto-version-schemas.js` and `bump-schema.js`, each run over a throwaway copy of the tree: both leave the schema exception list emptied except an `until_major` entry whose platform has not reached that major; and a release run over a changed title, `$schema`, `$id` or nested `version` leaves the guard green. |
| `check-schema-guard.test.js` | The schema-change guard over injected schemas and an injected exception list: wording-only (description or title) and covered differences pass, an uncovered or unplaced one is named by platform and pointer, each way an entry is refused, `until_major` and the release run's pruning, the platform set, and the failure output. |
| `check-test-inventory.test.js` | The test-inventory lint: the suite tables and their row shape, the test index's suites table, the coverage lists (held to the scripts their suites load), suite registration and the mutation kill sets held to the tree. |
| `check-tracked-ignored.test.js` | The tracked-but-ignored lint: no tracked file matches a `.gitignore` rule and no tracked entry is a symbolic link. |
| `check-verification-inventory.test.js` | The verification-inventory admission test: the documented inventories, the strict-flip watch, and the suite each named CI job is held to run. |
| `check-version-sync.test.js` | The version-table check, and the platform roster that `update-version-table.js` and `bump-schema.js`, which have no suite of their own, read from `build-schemas.js`. |
| `check-workflow-bounds.test.js` | The workflow-bounds and cache-claims admission test: each job's `timeout-minutes` bound, and the CI guide's cache-key and pinned-tool tables held to the workflows. |
| `install-system-packages.test.js` | The composite action that installs Ubuntu packages in CI, over a stand-in command: the download attempts, the change of mirror, the install after them and what turns the step red; and that the suite workflow installs packages through it alone, in steps whose bounds have room for every attempt. |
| `setup-rust.test.js` | The composite action that installs Rust in CI, over stand-ins for rustup and rustc: the version it demands and a second toolchain file. |
| `test-workflow-concurrency.test.js` | The suite workflow's concurrency setting: a new push to a PR cancels the run on its older head, and a run on `main` or a publish call is never cancelled. |
| `classify-decision-table.property.test.js` | The graded classification decision table is total and correct against an independently re-derived oracle. |
| `classify-deterministic.property.test.js` | Classification is deterministic, settings-independent, and free of user-input or I/O interaction. |
| `classify-schema-change.test.js` | The mechanical schema-change classifier behind auto-versioning, one case per rule and its escalate-when-ambiguous bias, the identity keys `title`, `$schema` and `$id`, and the pointer and wording helpers the schema-change guard reads. |
| `conformance-vectors.test.js` | Hygiene locks over the committed conformance vectors: six locks per vector (match counts and committed-field equalities), the snapshot walker and the per-strategy coverage ledger. |
| `connection-test.test.js` | The connection probe's outcome classification, the settings fingerprint that invalidates a prior pass, the status line shown for the stored outcome of the current settings, and the Auto-Sync hint. |
| `contract.test.js` | Built payloads and export data validate against the platform schemas, which are the source of truth for the shapes. |
| `corpus-compare.test.js` | The corpus comparator: normalization classes, action alignment, relaxations, baseline mechanics, the session walk over an already-parsed catalogue, and its exit-code contract. |
| `corpus-port-reserved.test.js` | The suite workflow reserves the [corpus page server's port](../verification/scripted-truth-corpus.md#run-surface) in each job that starts the server, before the job installs or tests anything and in the same shard. |
| `decline-review.property.test.js` | Declining a Review keeps local, dismisses exactly that incoming version (for a project, its own name and metadata), pushes nothing, and advances no baseline. |
| `declined-review-push.test.js` | A server change the person declined is never pushed over: later syncs send its pulled version, a project whose deletion waits for review or was declined is not pushed back, and a newer server version or a local edit is classified afresh. |
| `delete-stale-branches.test.js` | The stale-branch cleanup over an injected GitHub: which branches it lists, keeps and deletes, and that an answer it cannot read deletes nothing; its deleting push against a repository on disk; and what its workflow may do and when. |
| `delete-vs-change-conflict.property.test.js` | A Unit deleted on one side and changed on the other is deferred as a Conflict retaining the changed side, at both granularities; a project held in the baseline whose own fields hold no agreement counts as changed, so its deletion on one side is a Conflict too. |
| `deletion-propagation.property.test.js` | A cycle re-adds no deletion it sees and never silently applies one: a recording deleted here through the push and the cycle after it, a project deleted here, which stays on the server and which a later sync adds back, and one the server deleted. |
| `digest-unrecognized-fields.property.test.js` | The digest projection admits no unlisted field and invents no listed one. |
| `dispatch-cooldown.test.js` | The post-send cooldown that guards a rapid resend, driven by an injectable clock. |
| `dispatch-core.test.js` | Endpoint-URL validation, the send path's error and retry handling, and the payload builder's edge cases. |
| `dispatch-payload.test.js` | Payload assembly with metadata, and the simple-mode step fields it carries. |
| `divergence-conflict.property.test.js` | A diverged Unit records a Conflict retaining both versions and applies no version during the cycle. |
| `docs-disposition-audit.test.js` | The weekly disposition audit's probable-miss labeller, and the shapes it deliberately stays quiet on. |
| `eslint-config.test.js` | The lint rule that makes a failing property fail its own test: it refuses `fc.assert` without `await`; an awaited one in a helper, or in a callback inside the test; and an `import` statement that binds fast-check in any form other than `import * as fc`. |
| `failed-add-isolation.property.test.js` | A failed brand-new add is isolated: that Unit is left unsynced and the rest of the cycle still completes. |
| `failed-pull-not-a-deletion.test.js` | A project the pull did not accept, or one absent from a manifest that does not name every project, is neither read as deleted nor pushed, its sync state untouched. |
| `fast-forward-superset.property.test.js` | An auto-applied fast-forward requires an append-only superset that holds every baseline step record unchanged and no other record under its identity; anything else is held for Review even with the toggle on. |
| `field-sensitivity.test.js` | The shared sensitive-field and URL redaction: masking on strong signals, no over-masking of legitimate fields, and the masking of each element of an action, a drop's dragged element included. |
| `gating-parity.property.test.js` | The live-work gating is identical however the cycle was triggered. |
| `generated-validators.test.js` | The generated standalone validators accept valid payloads and reject the cases that matter, the format stamp included. |
| `held-recording-absent-here-push.test.js` | A recording deleted here that the server changed is a conflict and stays on the server at its pulled version through a push for other local work, across syncs; one the server did not change is deleted on the server; a new server recording whose adoption here failed stays on the server until it is adopted. |
| `http-transport.test.js` | The platform HTTP seam: the default global transport, a bound one, the lazy read, and the reset. |
| `idempotent-detection.property.test.js` | Repeated cycles over unchanging inputs neither duplicate a deferred record nor flip a Unit between Review and Conflict. |
| `import-acceptance.test.js` | Import acceptance on each platform's real schema: every row of the stamp rule's outcome table, and a lower same-major file the schema refuses. |
| `import-project.test.js` | The shared import builder and reader: a reconstructed project re-exports to a file that still validates, a copy gets new recording ids and keeps the file's creation time, no key the format does not define is kept, an export missing its project, a project or recording id, or its recordings list is refused, and a leading byte-order mark is read past. |
| `interaction-free-automatic.property.test.js` | The automatic half of a cycle completes with no user interaction and adopts no deferred incoming change. |
| `internal-failure-blocking.property.test.js` | An internal detection or resolution failure blocks the cycle and leaves the durable store exactly as it was. |
| `item-type-routing-guard.property.test.js` | The routing guard rejects the other type's interface for a deferred item, without mutating any state. |
| `lint-glob-quoting.test.js` | Every root `lint:*` script hands its arguments to the underlying tool in a form both shells deliver intact; the pre-push hook's ESLint and rustfmt calls are held to what `lint:js` and rustfmt read, and every tracked JavaScript file under `packages/` to `lint:js` or the ignores. |
| `local-recording-deletion-push.test.js` | A recording deleted here is pushed as a deletion and stays deleted, after a push that succeeds, fails or halts and also when it was new here; when it is a delete-vs-change conflict instead; what is kept of it until a pull settles it; what an older stored state gives; and what is pushed of a project kept here after the server deleted it. |
| `lock-unlock-round-trip.property.test.js` | Closing a lock makes the recording eligible again on the very next cycle, and with it a server deletion of the project that holds it. |
| `left-out-recordings.test.js` | What a cycle reports of the recordings it left out under a lock: which ones, by name and with the reason, and which not. |
| `locked-project-deletion.test.js` | A server deletion of a project that holds a locked recording: neither applied, offered nor undone while the lock holds, and classified again once it is gone; and one of a project changed here, which is a conflict. |
| `locked-recording-exclusion.property.test.js` | A locked recording is excluded from the inbound merge while every other Unit in the same cycle still reconciles. |
| `locked-recording-push-preservation.property.test.js` | A locked recording the server still holds stays in the outbound payload at its pulled version, never at its un-reconciled local edits; a project the server deleted while it holds one is not pushed at any version. |
| `metadata-editor.test.js` | Both panels' metadata editor, run against the shared editor module: the rows a stored map is drawn as, the map a save writes, and a save over a stored map that changed since the list was drawn. |
| `metadata-list.test.js` | The metadata list both panels show, over a small stand-in for the page: its rows and their named remove buttons, a newer map that waits while the user works in the list, and rows that share a key. |
| `panel-dialogs.test.js` | The panels' own question and message dialog against stand-in elements: the answer each button, Enter and a dialog closed by itself give, where focus starts, one question at a time in order, and a notice that takes no focus. |
| `new-project-edit-push.test.js` | A project new here, renamed or deleted before a pull confirmed its push: when the rename is pushed, when it is a conflict, which versions sent are kept, and a recording that has its project's id. |
| `new-recording-edit-push.test.js` | A recording new here, edited before a pull confirmed its push: when the edit is pushed, when it is a conflict, and which versions sent are kept. |
| `next-release-version.test.js` | The commit-to-semver bump classifier and the increment arithmetic it relies on, the release base the bump is applied to (the latest final tag, or the app file when no tag is found), the per-platform suggestion built on it, and the read of a git log larger than the default child-process buffer. |
| `no-baseline-no-one-sided-change.property.test.js` | With no recorded baseline, the conflict detector never attributes a change to one side. |
| `no-discard-no-overwrite.property.test.js` | A cycle discards nothing and overwrites nothing without a resolution. |
| `no-permanent-loss.property.test.js` | Across cycles interleaved with resolutions, no committed local step record is ever permanently lost. |
| `no-resolution-execution.test.js` | A repository-level guard that the resolution procedure is implemented in no shipped runtime path. |
| `pending-action-protection.property.test.js` | The pre-flight gate halts before any transport when a recording holding pending actions is unprotected. |
| `per-unit-push-assembly.property.test.js` | The outbound payload is assembled per unit: with nothing deleted on either side, no recording present on any side is dropped, and no un-reconciled version clobbers the server. |
| `performance.test.js` | Time budgets for the data layer's core operations on large sessions — a guard against accidental quadratic work. |
| `placement-contract.test.js` | Where the shared logic lives, where each platform imports the sync, the workflow and the resolution, that both build a kept version with the shared builder, the endpoints a cycle and the connection probe use, and that the trigger adds no request of its own. |
| `playwright-isolation.test.js` | Which processes the Playwright [isolation guard](e2e.md#isolation-guard) counts as a test's: the children of the worker at any depth and no other process; where entries carry a creation time, none created before the process its parent id names; and none that a process from before the test stands above. |
| `policy-settings-scope.property.test.js` | The reconciliation-policy settings move only the local-unchanged cases and never auto-resolve a divergence. |
| `project-deletion-decision.test.js` | A decision that removes a whole project, over a host holding its projects: accepting the server's deletion, or resolving a deletion conflict by it, leaves the other projects alone and nothing stored of the project's recordings, declining it keeps the project, and later cycles run; a cycle over stored lists that hold null; and what a cycle that stops writes to the console, with the messages it withholds. |
| `project-review-decision.test.js` | Accepting or declining a review of a project's own name and metadata decides those fields alone and leaves the recordings' versions, reviews, conflicts and dismissals; when a declined rename is offered again; and a review of a project the server deleted, which is decided whole. |
| `pull-precedes-push.property.test.js` | Every pull precedes every push, and a push runs only after a reconcile that did not halt. |
| `reconcile-step-live-work.test.js` | Work done while a sync runs, over a host holding its projects and a server whose pull or push is held: what the running cycle takes in and what the next one does, a decision or a settings change taken meanwhile, a persist that fails, a host that holds its model off, and callers that pass no read and adopt. |
| `regression.test.js` | Regression cases for the session model: fixes named by the PR that landed them, edge cases by the behaviour they hold. |
| `render-views.test.js` | The shared list and detail rendering functions, the structure of the fragment they render into, and the question that confirms deleting a project. |
| `render.test.js` | The shared rendering helpers: escaping, action description, and the canonical active-view resolver they run through, and the accessible names of the icon-only controls. |
| `report-clause-doc-words.test.js` | The word report for documents that hold clauses: words before, after and the difference per changed document (a removed or renamed one included), the job summary copy, an exit code growth never changes, and exit 2 on a base ref with no merge base. |
| `reported-counts.property.test.js` | A completed cycle's reported sets equal the sets the cycle actually produced. |
| `resolution-append-only-tombstone.property.test.js` | Resolution preserves the append-only history and never resurrects a tombstoned step, and which content is held for a step record that the two sides hold with different contents. |
| `resolution-clear-vs-retain.property.test.js` | A completed resolution clears its record; one that fails or is abandoned retains it and changes nothing. |
| `resolution-propagates-next-cycle.property.test.js` | A resolution issues no push, and the resolved state propagates on the next cycle per the resolved-against baseline, also a recording deleted here after a kept version of its project. |
| `resolution-recoverability.property.test.js` | Both sides' step records stay in a recording's history through a successful resolution, a kept project leaves every recording as held here, and the retained snapshot is never cleared. |
| `resolve-conflict-fixtures.test.js` | Hand-built fixtures for step histories that are easy to get wrong (interleaved re-records, tombstones, delete-versus-change), what a kept version keeps through the shared builder, and a project deleted here while its conflict waits. |
| `resolve-explicit-logical-id.property.test.js` | A per-step divergence requires explicit input, and histories are never combined unless the user supplies the combination. |
| `revision-r1-scenarios.test.js` | Hand-built multi-cycle storylines pinning the round-trips the pull-first order enables. |
| `safeguard-composition.property.test.js` | Stamp compatibility, schema validation, and per-project error isolation compose without any of them becoming a Conflict. |
| `schema-composition.test.js` | The layered schema build contract: every platform composes consistently, and each layer keeps to its own scope. |
| `schema-split.test.js` | The per-platform published schemas carry their own platform's content and share the cross-platform definitions. |
| `security.test.js` | Escaping, secret isolation in exports and payloads, import validation, injection scope, and storage-key naming. |
| `send-gate.test.js` | Both panels' send gate, run against the shared send-gate module: button state, recording selection and the confirmation summary; the cancel path is simulated. |
| `server-recording-deletion-push.test.js` | A recording the server deleted that the client keeps is left out of every push until the person decides; what an edit or a keep then does; and recordings with no baseline entry. |
| `session-format-example.test.js` | The session-format document's section "One recording, whole" held to the corpus truth file it links: the action it shows as JSON equals that action in the file, and its table's rows name the types of the step's actions in order. |
| `session.test.js` | The session model: project, recording, and step creation, step versioning, active-view resolution, deletion, and reordering. |
| `simple-mode.test.js` | Simple-mode step creation and rendering, from creation through deletion and reordering. |
| `stamp-compatibility.test.js` | The stamp rule: each outcome row, the version form, and the reason each refusal gives. |
| `sufficiency-lint.test.js` | The replay-sufficiency baseline lock over the lint's standing corpus, in both directions, plus a pin per predicate. |
| `sync-baseline.test.js` | The baseline read and advance helpers, including the recoverable deep copy each advance records. |
| `sync-capture-toggle.test.js` | Capture beginning while a cycle is in progress: the work in flight completes and no new work starts. |
| `sync-client.test.js` | The shared sync client: its push, pull, and cycle functions against a stubbed `fetch`, and the payload builders and pull projection called directly — held to the composed schemas and to each other. |
| `sync-conflict-ui.test.js` | The shared resolution-workflow renderer: each item's controls and descriptions, the step records the two sides hold with different contents, the question a keep asks before it discards one, the redirect from the wrong view, the indicators, the review of a project's own fields, and the texts and notices a sync that ends or halts gives. |
| `sync-interruption.test.js` | Interruption and concurrency edges: partial failures reported accurately, and no duplicated projects. |
| `sync-large-payload.test.js` | Large projects round-trip through push and pull without truncation, corruption, or shape loss. |
| `sync-scheduler.property.test.js` | The cooldown-debounced scheduler's invariants over arbitrary interleavings of triggers, settles, and restarts. |
| `sync-scheduler.test.js` | Focused example checks of the scheduler's coalescing state machine and the trigger that drives it. |
| `sync-settings-state-machine.test.js` | The policy toggles and the background-sync enable state machine, driven against the real shared settings layer, with the settings an automatic cycle rejected for its key leaves on both hosts. |
| `sync-store-roundtrip.property.test.js` | A sync state survives a save and load round trip through the store adapter. |
| `sync-store.test.js` | The deferred-item record helpers: idempotence, mutual exclusion, the none state, and the client-local settings. |
| `test-isolation-guard.test.js` | The guard the runner preload loads: each change it reports with `TEST LEAK`, what passes, and a timer released with `unref`, which it does not see. |
| `uuid-v7.test.js` | UUID v7 generation: format, monotonic ordering, uniqueness, and the comparison helpers around it. |
| `validate-import.test.js` | The shared ingestion validator wrapper and import check: its bounds checks, its delegation to an injected schema validator with the client's own version, and the import check's two degraded paths. |
| `view-trail.test.js` | The views a person came through in the panel: whether a view shown is gone on to, come back to or a redraw, which control it was left from, and which project or recording was open, past views that show neither. |
| `vector-meta-schema.test.js` | The conformance-vector meta-schema module, whose committed-vector walk (`committedVectorFiles`, each vector parsed) the suite reads the committed vectors through. |

## Desktop application

`packages/desktop/tests/unit` — the desktop frontend's adapter to the Tauri
backend, its persistence, export, import, dispatch, and settings paths, and the
ordering buffer the capture stream arrives through. The Rust side of the
application has its own suite, documented in
[Desktop Rust tests](desktop-rust.md).

<!-- prettier-ignore -->
| Test file | Covers |
| --- | --- |
| `adapter-hook-silent.test.js` | The Tauri adapter and the `hook_silent` notice (DCP-22): it reaches the notice listeners and never the pending list or the live action list. |
| `adapter-tauri.test.js` | The Tauri adapter: settings, theme, recording mode, schema loading, send, the completeness-barrier wrappers, redaction, the native reason of a request that could not be sent, the pending actions kept for each recording, and the panel's mirror-back beside a seam save over one shared session store. |
| `auto-sync-host.test.js` | The desktop background sync host: one shared cycle that hands the merge to the panel's live state, coalesced triggers, triggers dropped while capture runs, and the failure policy. |
| `build-size.test.js` | Size tripwires over the built desktop bundle: the JavaScript budget and the total. |
| `coverage-lcov.test.js` | The desktop integration suite's coverage conversion: a V8 range in the served `dist/` text is reported on the same lines of the `src/` file the record names, and every tracked file has as many lines in `dist/` as in `src/`. |
| `driver-log.test.js` | The desktop end-to-end suite's driver logs (`helpers/driver-log.js`): which runs keep a log, what a failed test prints and attaches, an early stop, and that `helpers/desktop.js` sends every run through the module. |
| `export.test.js` | A built export validates against the desktop schema contract and carries every recording, full step history, and project metadata. |
| `import.test.js` | A duplicate import produces a distinct copy, and a non-conforming file is rejected with the local list unchanged. |
| `integration-suite-locks.test.js` | Locks over the desktop integration suite: specs read the fixture's shared shapes and its invoke record only where allowed, the helper lists, the guide's config sentence, plain UTF-8, and the coverage report converting only through `coverage-lcov.js`. |
| `persistence-unit.test.js` | The persistence module's public surface, from the empty state through the load and save paths. |
| `persistence.test.js` | Serializing a session state and reading it back yields an equivalent state; the sync-state store over the session hands out a copy, and a save that fails leaves the session as it was; and a session file that holds null or no list where projects belong. |
| `playwright-guarded-test.test.js` | Both Playwright suites of the desktop application run under the [isolation guard](e2e.md#isolation-guard): in each, one script takes `test` from the runner's package and extends it with the guard (`coverage-fixture.js`, `helpers/desktop.js`), and no other script of the suite does. |
| `reorder-buffer.test.js` | Ordered insertion over the adapter: sequence ordering, immediate delivery, an action without a sequence id, completeness, id stripping, in-place redaction (a drop's dragged element included, and a key that may have gone to a sensitive field before the focus moved), and the held keys an action names once its step is complete. |
| `rust-action-types-lock.test.js` | The Rust action-mapping test's `VALID_ACTION_TYPES` list equals, as a set, the action types the composed desktop schema declares. |
| `schema-validation.test.js` | Desktop export data validates against the desktop schema composed from its source layers, negative cases included. |
| `seam-contract.test.js` | The shared seam contract (`packages/shared/tests/support/seam-contract.js`) over the desktop's own sync-state store and HTTP transport. |

## Chrome extension

`packages/extension/tests/unit` — the extension's adapter, panel, and background
paths: the capture logic extracted from the content script, the service worker's
message handlers and navigation listeners, this tree's parity guards, named in
[CONTRIBUTING § Single-source logic](../../.github/CONTRIBUTING.md#single-source-logic),
and the static-source guards over what the content script and the service
worker may contain. The browser-driven
half of the extension is documented in
[End-to-end tests](e2e.md).

<!-- prettier-ignore -->
| Test file | Covers |
| --- | --- |
| `adapter-chrome.test.js` | The Chrome adapter: settings, theme, recording mode, schema loading, the captured actions read for each recording and their notice, the sync-end subscription, the panel's view reported on its port with the panel's own id, also after a disconnect, and send. |
| `auto-sync-host.test.js` | The background sync host wired in the service worker: one shared cycle, run headless, with its state persisted for the panel; what requests a cycle and what does not; an automatic cycle rejected for its key; a capture started while a cycle is held; the recordings a sync locks; a manual sync a panel asks for; and what the worker writes for the panels. |
| `build-size.test.js` | Size tripwires over the extension bundle: a budget each for its JS, CSS and HTML and one for every other shipped file, and a ceiling on the four budgets together that keeps the package far below the store's cap. |
| `capture-timing.test.js` | The capture-timing constants' validity and relative ordering, and the recent-user-action decision they drive. |
| `control-channel-host.test.js` | The local control channel's host, run against the shipped module with a fake socket: off by default, one code per turn-on, the export grant fixed at turn-on and the trace of each export, redialling and its cap, and every route that turns the channel off. |
| `control-channel.test.js` | The local control channel's pure core: the loopback address, the pairing code and the labelled proof in each direction, the indicator's export line, frame parsing, the closed command set and its bounds, and the session's pairing and command handling. |
| `control-commands.test.js` | The mapping from a control-channel command to a panel action: the state each command needs, its refusals, and its result. |
| `dispatch.test.js` | Settings round-trip, endpoint validation, payload fidelity and the authorization header. |
| `e2e-guarded-test.test.js` | Every file of the extension's end-to-end suite takes `test` from the suite's guarded test, which carries the [isolation guard](e2e.md#isolation-guard): only `helpers/guarded-test.js` takes `test` from the runner's package, by name, as its default, as a namespace or by passing everything on, in any script of the suite at any depth. |
| `e2e-suite-locks.test.js` | The end-to-end guide's retry, attempt, trace, timeout and worker sentences held to the Playwright config, each key read as text and set exactly once. |
| `e2e-worker-start.test.js` | Every script of the extension's end-to-end suite that names the `recording` flag in a write of its own takes `test` from the shared fixture or awaits `waitForWorkerStart`, so that no recording begins while the worker is still [starting](e2e.md#extension-start). |
| `frame-trust.test.js` | The sender predicates: the per-frame trust deciding whether an appended action may enter a recording, and whether a panel request comes from a page of the extension's own. |
| `held-keys-relay.test.js` | The keys held across a tab's frames: named to its other frames; forgotten at a release, a blur, a drag, the Meta key's release, a frame's leaving and a new recorder in a frame; handed over at a pointer press; the watch an action's keys are taken through; one recorder's numbered reports. |
| `naming.property.test.js` | Extension actions carry the platform-neutral naming and capture mode the extension schema contract states, each type one the composed extension schema declares. |
| `navigation-logic.test.js` | The navigation and tab-creation capture decisions across transition types and timing states, and a static-source guard that the worker's listeners decide through the module. |
| `page-opened-tabs.test.js` | The page-opened tab set: a tab taken once, no tab it was not given, one key per tab, and its tabs kept for a set made again over the same storage, as after a worker suspension. |
| `passive-observer.test.js` | The recorder takes no part in the page (core CP-20): the extension places only the recorder in a page, and the recorder makes no listed call or assignment that cancels or stops a page's event or writes to the page. |
| `project-export.test.js` | The panel's export build, run against the shipped module: the project open in the panel asked for by its id, the stamped document, and failures answered in-band. |
| `recorder-logic.test.js` | The extracted content-script logic (selectors, locators, element description, the key-press decision with its shortcut modifiers, which Alt waits as pressed alone, the sensitive-element and no-typed-text rules held equal to the worker's, part-by-part fields, the scroll decision) and the recorder's inline copies of the timing values. |
| `recorder-mirror-parity.test.js` | The recorder's two copies of the capture logic stay textually identical under the mechanical transformation. |
| `role-name-label.test.js` | The `role_name` and `label` locator candidates: the role attribute rule and each row of the role table, each naming rule in its order, the text rule and what it leaves out (hidden parts, entry controls and what they hold), the three label mechanisms, the measured pairs and their 100-element bound. Its pages are built with the test-only tree of `packages/shared/tests/unit/vector-measurement-dom.js`. |
| `recording-mode.test.js` | Recording-mode persistence through the Chrome adapter. |
| `regression-294-window-rect.test.js` | A static-source guard that the extension emits no desktop-only window rectangle field. |
| `schema-validation.test.js` | Extension export data validates against the extension schema composed from its source layers, negative cases included. |
| `seam-contract.test.js` | The shared seam contract (`packages/shared/tests/support/seam-contract.js`) over the extension's own sync-state store and HTTP transport. |
| `secret-crypto.test.js` | At-rest key encryption: the envelope shape, the round trip, the path taken after a restart, and tampered ciphertext. |
| `service-worker-held-keys.test.js` | The worker adding the keys held in a tab's other frames to an action: the holding frame asked first, behind a standing hold too; a late release not named; the keys of a silent or gone frame or an earlier document forgotten, as at a navigation, a tab or window switch, and a stop. |
| `service-worker-import.test.js` | The shipped worker imports through the shared builder: each step through the step allowlist, a copy that keeps the file's `created_at` and gets new recording ids, and a file with no recordings list refused with nothing stored. |
| `service-worker-mirror-parity.test.js` | The append chokepoint's and the active-unit helpers' second copies stay textually identical to the shipped functions, the chokepoint under indentation only. |
| `service-worker-navigation.test.js` | The worker's navigation proxy through its registered listeners: the duplicate check, the last-URL marker and its self-clear, and the new-tab link path. |
| `service-worker-static-import.test.js` | A static-source guard that the background path uses the statically imported validator, never a dynamic import. |
| `service-worker-stored-non-list-projects.test.js` | A worker started over a stored projects value that is no list takes it as it is, so a save does not write an empty list over it. |
| `service-worker-stored-null-project.test.js` | A worker started over a stored projects list holding null where an earlier version removed a project: it lists the projects alone and deletes a project from such a list. |
| `service-worker-waiting-actions.test.js` | Captured actions belong to their recording: what opening, creating, deleting, committing, re-recording and Clear do to them, a start or a stop that ends after a move to another recording, and a list an earlier version stored with no recording. |
| `service-worker-wake-unread.test.js` | A worker whose read of its stored state failed, through its registered listener: it answers every panel request with that error and writes nothing over the stored projects. |
| `service-worker-wake.test.js` | The worker's first messages after a wake, behind a storage that answers late: projects listed and created before the stored state is read are kept with the stored ones, a recording can be created in such a project, and a panel request from a sender that is not an extension page is refused before the read. |
| `service-worker-quota-wake.test.js` | A worker that wakes with the storage reported full keeps capture stopped while usage has not dropped, and refuses Keep recording. |
| `service-worker-write-path.test.js` | The worker's writes of the pending buffer: an append dropped for storage or whose write failed answered as failed, the appends after a failed write stored, an append in flight at a step commit taken into that step, and the one-way capture-path messages left unanswered. |
| `service-worker-context-introduction.test.js` | The switch the worker writes ahead of an action in a tab the recording has not introduced in this browser session: when it is written and when not, the entries around it, and its tab location, masked as a navigate url is. |
| `service-worker.test.js` | The worker's message handlers: the panel protocol, export, the trusted-sender gate of an append and the extension-page gate of a panel request, redaction, storage-failure recovery, a sync whose state the worker cannot write, the end of typing asked of every frame, and the decisions on reviews and conflicts a panel sends, a keep only on the conflict the panel showed. |
| `storage-quota.test.js` | The storage-pressure classifier: the warn band's threshold and the resume hysteresis, and a full quota that stays full until usage is below the resume line. |
| `sync-step-worker.test.js` | What the worker knows of the person's live work at a sync's reconcile step, also across a start of the worker: which recordings are locked and until when, a panel that does not report its view or a message that does not end, which halts the cycle within the step's bound; the panel list and senders shaped as Chrome gives them; a web page as sender, which is refused; a cycle cut off, and work or a decision that meets a running cycle or a later change here. Also the worker kept running through a long cycle, its backstop alarm over a start, and the Chrome version the manifest states. |
