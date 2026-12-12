/** @type {import('@stryker-mutator/core').PartialStrykerOptions} */
export default {
  mutate: ['packages/desktop/src/persistence.js', 'packages/desktop/src/adapter-tauri.js'],
  testRunner: 'command',
  commandRunner: {
    command: [
      'node --test',
      'packages/desktop/tests/unit/adapter-hook-silent.test.js',
      'packages/desktop/tests/unit/adapter-tauri.test.js',
      'packages/desktop/tests/unit/persistence-unit.test.js',
      'packages/desktop/tests/unit/persistence.test.js',
      'packages/desktop/tests/unit/reorder-buffer.test.js',
      'packages/desktop/tests/unit/seam-contract.test.js',
    ].join(' '),
  },
  reporters: ['clear-text', 'html'],
  htmlReporter: {
    fileName: 'reports/mutation-desktop/index.html',
  },
  // Break just below the measured score (62.08 on the 2026-10-11 local
  // re-measure, against the kill set the command above listed before
  // seam-contract.test.js joined it on 2026-12-05, which can only raise it) so a
  // mutation-score regression reddens the weekly run instead of drifting
  // silently; re-measure whenever the command list above changes, and ratchet
  // upward as the score improves.
  thresholds: { break: 60 },
  coverageAnalysis: 'off',
  tempDirName: '.stryker-tmp',
  timeoutMS: 30000,
};
