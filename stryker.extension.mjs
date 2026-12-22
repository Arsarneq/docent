/** @type {import('@stryker-mutator/core').PartialStrykerOptions} */
export default {
  mutate: ['packages/extension/lib/**/*.js', 'packages/extension/content/recorder-logic.js'],
  testRunner: 'command',
  commandRunner: {
    command: [
      'node --test',
      'packages/extension/tests/unit/adapter-chrome.test.js',
      'packages/extension/tests/unit/auto-sync-host.test.js',
      'packages/extension/tests/unit/capture-timing.test.js',
      'packages/extension/tests/unit/frame-trust.test.js',
      'packages/extension/tests/unit/held-keys-relay.test.js',
      'packages/extension/tests/unit/navigation-logic.test.js',
      'packages/extension/tests/unit/page-opened-tabs.test.js',
      'packages/extension/tests/unit/recorder-logic.test.js',
      'packages/extension/tests/unit/role-name-label.test.js',
      'packages/extension/tests/unit/recording-mode.test.js',
      'packages/extension/tests/unit/schema-validation.test.js',
      'packages/extension/tests/unit/seam-contract.test.js',
      'packages/extension/tests/unit/service-worker.test.js',
      'packages/extension/tests/unit/service-worker-held-keys.test.js',
      'packages/extension/tests/unit/service-worker-import.test.js',
      'packages/extension/tests/unit/service-worker-navigation.test.js',
      'packages/extension/tests/unit/service-worker-stored-non-list-projects.test.js',
      'packages/extension/tests/unit/service-worker-stored-null-project.test.js',
      'packages/extension/tests/unit/service-worker-waiting-actions.test.js',
      'packages/extension/tests/unit/service-worker-wake.test.js',
      'packages/extension/tests/unit/service-worker-wake-unread.test.js',
      'packages/extension/tests/unit/service-worker-quota-wake.test.js',
      'packages/extension/tests/unit/service-worker-write-path.test.js',
      'packages/extension/tests/unit/service-worker-context-introduction.test.js',
      'packages/extension/tests/unit/storage-quota.test.js',
    ].join(' '),
  },
  reporters: ['clear-text', 'html'],
  htmlReporter: {
    fileName: 'reports/mutation-extension/index.html',
  },
  // Break just below the measured score (77.40 on the 2026-08-29 local
  // re-measure against the criterion-reconciled kill set) so a mutation-score
  // regression reddens the weekly run instead of drifting silently; ratchet
  // upward as the score improves.
  thresholds: { break: 75 },
  coverageAnalysis: 'off',
  tempDirName: '.stryker-tmp',
  // A mutant whose kill set never ends is a timeout, and a timeout counts as
  // caught. Stryker waits 1.5 times the kill set's own run plus this many
  // milliseconds before it calls one: about 22 seconds here, three times what
  // one run takes with four running at a time (seven seconds, measured
  // 2026-12-12), so a run that ends is not cut short.
  timeoutMS: 15000,
};
