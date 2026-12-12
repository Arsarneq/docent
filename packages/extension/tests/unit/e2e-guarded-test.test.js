/**
 * e2e-guarded-test.test.js — every end-to-end spec of the extension starts
 * from the suite's guarded `test` (tests/e2e/helpers/guarded-test.js), the
 * one that fails a test leaving a process, a listening server or a temp
 * folder behind.
 *
 * Reads the suite's own source: a file that takes `test` from the runner
 * itself would run without the guard, and fails here.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  scriptsTakingTestFromTheRunner,
  suiteScripts,
  takesTestFromTheRunner,
} from '../../../shared/tests/support/guarded-suite.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const E2E = resolve(__dirname, '../e2e');

/** The one file that extends the runner's own `test`. */
const THE_GUARDED_TEST = 'helpers/guarded-test.js';

describe('the extension end-to-end suite', () => {
  it('reads an import of test from the runner, under its own name or another', () => {
    assert.equal(takesTestFromTheRunner("import { test, expect } from '@playwright/test';"), true);
    assert.equal(
      takesTestFromTheRunner("import {\n  chromium,\n  test as base,\n} from '@playwright/test';"),
      true,
    );
    assert.equal(takesTestFromTheRunner("import test, { expect } from '@playwright/test';"), true);
    assert.equal(takesTestFromTheRunner("import * as runner from '@playwright/test';"), true);
    assert.equal(takesTestFromTheRunner("import { test } from 'playwright/test';"), true);
    assert.equal(takesTestFromTheRunner("export * from '@playwright/test';"), true);
    assert.equal(takesTestFromTheRunner("import { chromium } from '@playwright/test';"), false);
    assert.equal(takesTestFromTheRunner("export { expect } from '@playwright/test';"), false);
    assert.equal(
      takesTestFromTheRunner("import { test, expect } from '../helpers/guarded-test.js';"),
      false,
    );
  });

  it('has specs to read', () => {
    assert.ok(suiteScripts(E2E).filter((file) => file.startsWith('specs/')).length > 30);
  });

  it('takes test from the runner in the guarded test alone', () => {
    const direct = scriptsTakingTestFromTheRunner(E2E);
    assert.deepEqual(direct, [THE_GUARDED_TEST]);
  });
});
