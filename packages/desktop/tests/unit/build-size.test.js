/**
 * build-size.test.js: desktop build size limits.
 *
 * Two kinds of limit, kept distinct.
 *
 *   SOFT limit (a self-imposed regression tripwire): the JS budget below. It
 *   is not a platform requirement. It is raised deliberately when an intended
 *   artifact grows the dist, by the headroom rule in
 *   packages/shared/tests/support/size-budget.js, and is computed below from
 *   its recorded measured size.
 *
 *   HARD limit: there is no external byte cap on the desktop bundle (it ships
 *   inside the Tauri installer, not a store with a size ceiling). The "total
 *   under 1MB" check is a self-imposed sanity bound, not a platform
 *   requirement, and a fixed figure with no recorded measured size.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { budgetKB, formatSize, nextBudget } from '../../../shared/tests/support/size-budget.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const desktopDistDir = resolve(__dirname, '../../dist');

/** The measured size the JS budget is set from (bytes). */
const JS_MEASURED_BYTES = 626_926;
const JS_BUDGET_KB = budgetKB(JS_MEASURED_BYTES);

function getDirSize(dir, extensions = null) {
  let total = 0;
  try {
    const entries = readdirSync(dir, { withFileTypes: true, recursive: true });
    for (const entry of entries) {
      if (entry.isFile()) {
        const fullPath = join(entry.parentPath || entry.path, entry.name);
        if (extensions && !extensions.some((ext) => entry.name.endsWith(ext))) continue;
        try {
          total += statSync(fullPath).size;
        } catch {
          /* skip inaccessible files */
        }
      }
    }
  } catch {
    /* directory doesn't exist */
  }
  return total;
}

describe('Build size: Desktop dist', () => {
  it(`total JS size is under ${JS_BUDGET_KB}KB`, () => {
    const size = getDirSize(desktopDistDir, ['.js']);
    assert.ok(size > 0, 'No JS files found — has build:desktop-dist been run?');
    assert.ok(
      size < JS_BUDGET_KB * 1024,
      `Desktop dist JS is ${formatSize(size)} (${nextBudget(size)}; soft limit: ${JS_BUDGET_KB}KB). This is a regression tripwire, not a platform limit. If the growth is an intended artifact, raise the budget by the headroom rule (packages/shared/tests/support/size-budget.js): record the new measured size in this file and say in the change what grew and why. Otherwise look for an accidental large dependency.`,
    );
  });

  it('total dist size is under 1MB', () => {
    const size = getDirSize(desktopDistDir);
    assert.ok(size > 0, 'Desktop dist directory appears empty');
    assert.ok(size < 1024 * 1024, `Desktop dist total is ${formatSize(size)} (limit: 1MB).`);
  });
});
