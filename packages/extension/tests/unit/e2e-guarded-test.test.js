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

/** The names the runner's package is imported by. */
const THE_RUNNER = ['@playwright/test', 'playwright/test'];

/** Folders of the suite that hold no source of its own. */
const NOT_SOURCE = ['node_modules', 'test-results', 'playwright-report', 'coverage'];

/**
 * Whether `source` takes `test` from the runner's package: by name, as the
 * default (the package's default is `test`), as a whole namespace, or by
 * passing everything on. A named import or export without `test` does not.
 */
function takesTestFromTheRunner(source) {
  const statements = source.matchAll(/\b(?:import|export)\s+([^;'"]*?)\s+from\s*['"]([^'"]+)['"]/g);
  return [...statements].some(([, clause, from]) => {
    if (!THE_RUNNER.includes(from)) return false;
    const named = clause.trim().match(/^(?:type\s+)?\{([^}]*)\}$/);
    if (!named) return true;
    return named[1].split(',').some((name) => name.trim().split(/\s+/)[0] === 'test');
  });
}

/** Every script of the suite, at any depth. */
function sources(folder = '') {
  return readdirSync(resolve(E2E, folder), { withFileTypes: true }).flatMap((entry) => {
    const path = folder ? `${folder}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return NOT_SOURCE.includes(entry.name) ? [] : sources(path);
    return /\.(js|mjs|cjs|ts)$/.test(entry.name) ? [path] : [];
  });
}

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
    assert.ok(sources().filter((file) => file.startsWith('specs/')).length > 30);
  });

  it('takes test from the runner in the guarded test alone', () => {
    const direct = sources().filter((file) =>
      takesTestFromTheRunner(readFileSync(resolve(E2E, file), 'utf8')),
    );
    assert.deepEqual(direct, [THE_GUARDED_TEST]);
  });
});
