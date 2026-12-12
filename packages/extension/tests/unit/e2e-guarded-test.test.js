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
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const E2E = resolve(__dirname, '../e2e');

/** The one file that extends the runner's own `test`. */
const THE_GUARDED_TEST = 'helpers/guarded-test.js';

/** Whether `source` imports the binding `test` from the runner's package. */
function takesTestFromTheRunner(source) {
  const imports = source.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]@playwright\/test['"]/g);
  return [...imports].some(([, names]) =>
    names.split(',').some((name) => name.trim().split(/\s+/)[0] === 'test'),
  );
}

function sources() {
  return ['specs', 'corpus', 'helpers', 'isolation-fixtures'].flatMap((folder) =>
    readdirSync(resolve(E2E, folder))
      .filter((name) => name.endsWith('.js'))
      .map((name) => `${folder}/${name}`),
  );
}

describe('the extension end-to-end suite', () => {
  it('reads an import of test from the runner, under its own name or another', () => {
    assert.equal(takesTestFromTheRunner("import { test, expect } from '@playwright/test';"), true);
    assert.equal(
      takesTestFromTheRunner("import {\n  chromium,\n  test as base,\n} from '@playwright/test';"),
      true,
    );
    assert.equal(takesTestFromTheRunner("import { chromium } from '@playwright/test';"), false);
    assert.equal(
      takesTestFromTheRunner("import { test, expect } from '../helpers/guarded-test.js';"),
      false,
    );
  });

  it('has specs to read', () => {
    assert.ok(sources().filter((file) => file.startsWith('specs/')).length > 30);
  });

  it('takes test from the runner in the guarded test alone', () => {
    const direct = sources().filter((file) =>
      takesTestFromTheRunner(readFileSync(resolve(E2E, file), 'utf8')),
    );
    assert.deepEqual(direct, [THE_GUARDED_TEST]);
  });
});
