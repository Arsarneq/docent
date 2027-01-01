/** @type {import('@stryker-mutator/core').PartialStrykerOptions} */
export default {
  mutate: [
    'packages/shared/lib/**/*.js',
    'packages/shared/views/**/*.js',
    'packages/shared/dispatch-core.js',
    'packages/shared/sync-client.js',
  ],
  testRunner: 'command',
  // Each mutant runs the whole kill set below, one run per core at a time on up
  // to four cores, one fewer than the cores above that (Stryker's default; four
  // on the CI runner). The kill set's files run in one process, one at a time
  // (`--test-isolation=none`, `--test-concurrency=1`), so they share that
  // process's globals: a process per file, each spreading over every core,
  // made the parallel runs fight for the cores, and the 2026-12-07 run
  // exceeded its job's bound. Measured on four cores, eight runs four at a
  // time: 12.5 s with a process per file, 5.2 s in one process. One process also
  // means that a hook at the top of a file runs around every test of every file
  // here, so a hook that waits belongs inside its own file's `describe`. No
  // check sees one that stands outside; the weekly job's time shows it.
  commandRunner: {
    command: [
      'node --test-concurrency=1 --test-isolation=none --test',
      'packages/shared/tests/unit/agreed-unit-edit-push.test.js',
      'packages/shared/tests/unit/connection-test.test.js',
      'packages/shared/tests/unit/contract.test.js',
      'packages/shared/tests/unit/declined-review-push.test.js',
      'packages/shared/tests/unit/captured-actions.test.js',
      'packages/shared/tests/unit/dispatch-core.test.js',
      'packages/shared/tests/unit/dispatch-payload.test.js',
      'packages/shared/tests/unit/failed-pull-not-a-deletion.test.js',
      'packages/shared/tests/unit/field-sensitivity.test.js',
      'packages/shared/tests/unit/generated-validators.test.js',
      'packages/shared/tests/unit/held-recording-absent-here-push.test.js',
      'packages/shared/tests/unit/http-transport.test.js',
      'packages/shared/tests/unit/import-acceptance.test.js',
      'packages/shared/tests/unit/import-project.test.js',
      'packages/shared/tests/unit/left-out-recordings.test.js',
      'packages/shared/tests/unit/local-recording-deletion-push.test.js',
      'packages/shared/tests/unit/locked-project-deletion.test.js',
      'packages/shared/tests/unit/metadata-editor.test.js',
      'packages/shared/tests/unit/metadata-list.test.js',
      'packages/shared/tests/unit/new-project-edit-push.test.js',
      'packages/shared/tests/unit/new-recording-edit-push.test.js',
      'packages/shared/tests/unit/placement-contract.test.js',
      'packages/shared/tests/unit/project-deletion-decision.test.js',
      'packages/shared/tests/unit/project-review-decision.test.js',
      'packages/shared/tests/unit/reconcile-step-live-work.test.js',
      'packages/shared/tests/unit/regression.test.js',
      'packages/shared/tests/unit/panel-dialogs.test.js',
      'packages/shared/tests/unit/render.test.js',
      'packages/shared/tests/unit/render-views.test.js',
      'packages/shared/tests/unit/resolve-conflict-fixtures.test.js',
      'packages/shared/tests/unit/revision-r1-scenarios.test.js',
      'packages/shared/tests/unit/schema-composition.test.js',
      'packages/shared/tests/unit/security.test.js',
      'packages/shared/tests/unit/send-gate.test.js',
      'packages/shared/tests/unit/server-recording-deletion-push.test.js',
      'packages/shared/tests/unit/session.test.js',
      'packages/shared/tests/unit/simple-mode.test.js',
      'packages/shared/tests/unit/stamp-compatibility.test.js',
      'packages/shared/tests/unit/sync-capture-toggle.test.js',
      'packages/shared/tests/unit/sync-client.test.js',
      'packages/shared/tests/unit/sync-conflict-ui.test.js',
      'packages/shared/tests/unit/sync-interruption.test.js',
      'packages/shared/tests/unit/sync-large-payload.test.js',
      'packages/shared/tests/unit/sync-settings-state-machine.test.js',
      'packages/shared/tests/unit/uuid-v7.test.js',
      'packages/shared/tests/unit/validate-import.test.js',
      'packages/shared/tests/unit/view-trail.test.js',
    ].join(' '),
  },
  reporters: ['clear-text', 'html'],
  htmlReporter: {
    fileName: 'reports/mutation/index.html',
  },
  // Break just below the measured score (73.39 on the 2026-08-29 local
  // re-measure against the criterion-reconciled kill set) so a mutation-score
  // regression reddens the weekly run instead of drifting silently; ratchet
  // upward as the score improves.
  thresholds: { break: 71 },
  coverageAnalysis: 'off',
  tempDirName: '.stryker-tmp',
  // A mutant whose kill set never ends is a timeout, and a timeout counts as
  // caught; on 2026-12-12 157 of 2,184 mutants hung that way. Stryker waits
  // 1.5 times the kill set's own run plus this many milliseconds before it
  // calls one: fifteen seconds is still about five times what one run takes
  // with four running at a time, so a run that ends is not cut short.
  timeoutMS: 15000,
};
