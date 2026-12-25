# Test strategy — mutation testing

Mutation testing is a **repo-health signal**. It measures how well the unit suites would _catch_ a regression, not whether they pass. It seeds small faults ("mutants") into the source and checks that some test then fails. A mutant that survives is a line the tests execute but do not pin.

Each rule carries a stable identifier (**MUT-n**) so other documents, reviews,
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

## Cadence

**MUT-1.** Mutation testing runs as a standing **weekly** job
([`.github/workflows/mutation.yml`](../../../.github/workflows/mutation.yml),
scheduled, and manually dispatchable), not on every pull request. It is far too slow
for the per-PR path, and it measures the suite as a whole rather than one diff. A PR
therefore never carries a per-change mutation claim; the weekly run is the gate.

## Two engines

**MUT-2.** Two engines run the mutants, each scoped by a configuration of its own:

- **JavaScript — Stryker.** Three scoped configs, one per package:
  `stryker.config.mjs` (shared), `stryker.extension.mjs`, and `stryker.desktop.mjs`.
  Each mutates only its package's behaviour-defining source (e.g. the shared config
  mutates `packages/shared/lib/**` and `views/**` plus `dispatch-core.js` and
  `sync-client.js`) and states, as its kill set, the tests of that package the
  membership criterion places in it (§MUT-7).
- **Rust — cargo-mutants.** The desktop capture backend, scoped by
  [`packages/desktop/src-tauri/.cargo/mutants.toml`](../../../packages/desktop/src-tauri/.cargo/mutants.toml).

A configuration's list states WHAT RUNS: those tests run against every mutant,
and they are the tests that can kill one. WHAT BELONGS in that list is a
separate question, answered once by the membership criterion below (§MUT-7),
so the two never drift into two definitions of the same term.

## What is mutated, and what is deliberately not

**MUT-3.** The Rust mutate scope is the module set `mutants.toml`'s
`examine_globs` enumerates. That set is a curated enumeration: a module is in
scope because the config lists it, so a module joining or leaving the scope is
one edit to the config and this table together, which the test-inventory gate
holds to each other in both directions
([`scripts/check-test-inventory.js`](../../../scripts/check-test-inventory.js),
`npm run lint:test-inventory`). Each module as the config names it, relative to
the crate:

| Module                           | What it carries                                                                                                                                                                                    |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/capture/action_mapping.rs`  | Native input events mapped onto recorded actions.                                                                                                                                                  |
| `src/capture/element_mapping.rs` | Native element data mapped onto element descriptions and locator candidates.                                                                                                                       |
| `src/capture/coordinate.rs`      | Coordinate math, the multi-monitor and DPI cases included.                                                                                                                                         |
| `src/capture/scroll.rs`          | Scroll accumulation, settling, and the displacement floor; the scope filters' PID base rule and the self-capture exclusion's executable-name ground; the keyboard hook's key attribution (DCP-14). |
| `src/capture/timing.rs`          | The capture layer's timing constants and the windows derived from them.                                                                                                                            |

Outside that set sits the rest of the capture backend. The live-input capture
path among it is unmutated for a reason of its own: the tests that exercise it
either synthesise real OS input — the integration class — or drive it through
process-global input hooks and run serially against them, and the per-mutant
runs keep out both, so its mutants would survive en masse and tell us nothing. That path is covered by the
input-synthesis integration suites and the
[scripted-truth corpus](../../verification/scripted-truth-corpus.md) instead — an
accepted, documented gap of the tool, not an oversight. Widening the scope is a
deliberate edit to the config, weighed per module against the tests the kill set
actually runs. Only that direction is curation: a module already in the scope is
held to being reached by at least one listed test surface (§MUT-7), so one that
nothing in the kill set exercises stays there only behind a recorded exclusion
carrying its ground.

**MUT-4.** The `additional_cargo_test_args` list is the Rust engine's kill set:
`--lib` keeps the in-module unit tests, and each `--test` entry names a test
binary that runs per mutant. The JavaScript configs' per-file test lists state
the same thing for their packages. Each list MUST state exactly the set the
membership criterion derives for its engine (§MUT-7); the test-inventory gate
derives that set from the tree and holds the list to it in both directions, so
a binary or a file joining or leaving a kill set is one edit to the
configuration that states it. The same gate refuses an entry that a rename or a
deletion left behind.

**MUT-7.** A test surface belongs to an engine's kill set exactly when it is fast, deterministic, and exercises a module that engine mutates.

- **Judged** are the files each engine's own registered runner selects: on the JavaScript side the members of the registered `node --test` suites under that package, today exactly the unit suites [unit tests](../unit.md) enumerates, and on the Rust side the binaries of the registered cargo suite. One class is taken out on each side by what it is: the property suites in JavaScript, and in Rust the integration binaries ([Rust test self-classification](test-pyramid.md#rust-test-self-classification) is that rule's home).
- **_Exercises_** means the surface reaches the module through the imports it states with a literal path (`use` paths in Rust), directly or through other files of its own package. An `import()` whose path is computed is not followed. Of the literal ones, exactly these end the reach: a dependency, a file of another package or of none, a synced `shared/` copy and a generated validator.
- **_Deterministic_** turns on the property runner a case drives. A runner that commits the inputs that once falsified a property and replays them, as [`proptest`](https://docs.rs/proptest) does, is deterministic for this purpose. One that keeps none answers differently from run to run, so a file that declares itself a property suite by its name, or states only cases driving such a runner, belongs to no kill set. A file whose property cases sit beside plain ones is admitted on the plain ones, and the gate lists those files.
- **_Fast_**, and determinism outside that instance, stay review judgments, recorded per entry with the ground each stands on.

The criterion binds both directions on both engines: a surface it places in a kill set that the configuration omits reds, and so does a listed surface it places outside. Every module of a mutate scope is reached by at least one listed test surface, or carries a recorded exclusion with its ground, which is the route for a module with nothing a mutant can change. The Rust in-module entry does not count as reaching one, since a module's own `#[cfg(test)]` block would do so by construction. The test-inventory gate derives the sets and holds each configuration to them ([`scripts/check-test-inventory.js`](../../../scripts/check-test-inventory.js), `npm run lint:test-inventory`); its header states how it reads the imports.

## Thresholds

- **MUT-5.** **Stryker breaks just below the measured score.** Each config's `thresholds.break`
  is set two to three points under the last measured mutation score, so a score
  _regression_ reddens the weekly run instead of drifting silently, while normal
  variance does not. As the score improves, ratchet the break threshold upward — it
  is a floor that follows the real number, not a fixed target.
- **MUT-6.** **cargo-mutants is report-only while it baselines.** The Rust job tolerates
  missed mutants (and mutant timeouts) and only reports them in the run summary;
  a genuine build or tool failure still fails the job. Once a few weekly runs
  establish a stable baseline, the exit-code tolerance drops so a Rust mutation
  regression reddens the run.

See [the test pyramid](test-pyramid.md) for how the unit layer these mutants probe
fits the wider suite, and [coverage reporting](coverage.md) for the line/branch
coverage that mutation score complements: coverage says a line _ran_; mutation score
says a fault in it would be _caught_.
