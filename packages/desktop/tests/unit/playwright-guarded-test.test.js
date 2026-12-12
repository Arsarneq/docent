/**
 * playwright-guarded-test.test.js — both Playwright suites of the desktop
 * application run under the isolation guard
 * (packages/shared/tests/support/playwright-isolation.js): in each, one
 * script extends the runner's `test` with the guard, and every other script
 * takes `test` from it.
 *
 * Reads the suites' own source: a script that takes `test` from the runner
 * itself would run without the guard, and fails here.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  scriptsTakingTestFromTheRunner,
  suiteScripts,
} from '../../../shared/tests/support/guarded-suite.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));

/** Each suite's folder and the one script that extends the runner's `test`. */
const SUITES = [
  { name: 'the panel integration suite', folder: '../integration', guarded: 'coverage-fixture.js' },
  { name: 'the end-to-end suite', folder: '../e2e', guarded: 'helpers/desktop.js' },
];

for (const suite of SUITES) {
  describe(suite.name, () => {
    const dir = resolve(__dirname, suite.folder);

    it('has specs to read', () => {
      assert.ok(suiteScripts(dir).filter((file) => file.endsWith('.spec.js')).length > 4);
    });

    it('takes test from the runner in one script alone', () => {
      assert.deepEqual(scriptsTakingTestFromTheRunner(dir), [suite.guarded]);
    });

    it('extends that test with the guard', () => {
      const source = readFileSync(resolve(dir, suite.guarded), 'utf8');
      assert.match(source, /playwright-isolation\.js['"]/);
      assert.match(source, /base\.extend\(\{\s*\.\.\.isolationFixtures,/);
    });
  });
}
