/**
 * build-size.test.js: extension build size limits.
 *
 * Two kinds of limit live here; do not conflate them.
 *
 *   SOFT limits (self-imposed regression tripwires): four budgets that
 *   together hold every shipped file exactly once: the JS, the CSS, the HTML,
 *   and every other shipped file (the session schema, the reading guidance,
 *   the icons, the manifest). They are not platform requirements. Each is
 *   raised deliberately when an intended artifact grows it, by the headroom
 *   rule in packages/shared/tests/support/size-budget.js: the JS budget and
 *   the other-files budget are computed below from their recorded measured
 *   sizes. The CSS and HTML budgets are fixed figures with no recorded
 *   measured size yet; a raise of either records one.
 *
 *   HARD limit (external): the Chrome Web Store caps an extension at 10MB
 *   ZIPPED. Its check holds the sum of the four budgets under 2MB. A zipped
 *   package is no larger than its files uncompressed plus a small header per
 *   file, so shipped files inside the budgets stay under a fifth of the cap,
 *   and the budgets can grow by routine raises to nearly twice their size
 *   today before that check asks for a look.
 *
 * Requires `npm run sync-shared` to have been run first.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { budgetKB, formatSize, nextBudget } from '../../../shared/tests/support/size-budget.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const extensionDir = resolve(__dirname, '../..');

/**
 * Sums the sizes of the files under `dir`, optionally only those ending in one
 * of `extensions`, or only those ending in none of `excludeExtensions`,
 * skipping every file that sits inside a directory named in `excludeDirs`. A directory is matched by whole name among the path segments
 * below `dir`, so where the checkout itself lives never decides what counts.
 */
function getDirSize(dir, extensions = null, excludeDirs = [], excludeExtensions = []) {
  let total = 0;
  try {
    const entries = readdirSync(dir, { withFileTypes: true, recursive: true });
    for (const entry of entries) {
      if (entry.isFile()) {
        const fullPath = join(entry.parentPath || entry.path, entry.name);
        const dirSegments = relative(dir, fullPath).split(sep).slice(0, -1);
        if (dirSegments.some((segment) => excludeDirs.includes(segment))) continue;
        if (extensions && !extensions.some((ext) => entry.name.endsWith(ext))) continue;
        if (excludeExtensions.some((ext) => entry.name.endsWith(ext))) continue;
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

const extensionExcludes = ['node_modules', 'tests', '.git', 'coverage'];

/** The file types that have a budget of their own; every other shipped file is in the other-files budget. */
const TYPED = ['.js', '.css', '.html'];

/** Measured sizes the computed budgets are set from (bytes). */
const JS_MEASURED_BYTES = 885_505;
const OTHER_MEASURED_BYTES = 59_261;

const JS_BUDGET_KB = budgetKB(JS_MEASURED_BYTES);
const CSS_BUDGET_KB = 50;
const HTML_BUDGET_KB = 100;
const OTHER_BUDGET_KB = budgetKB(OTHER_MEASURED_BYTES);

/** The ceiling the four budgets stay under together, far below the store's 10MB zipped cap. */
const STORE_GUARD_KB = 2048;

/** The tripwire's two outcomes, for a failure message. */
const RAISE_OR_LOOK = (what) =>
  `This is a regression tripwire, not a platform limit. If the growth is an intended artifact, raise the budget by the headroom rule (packages/shared/tests/support/size-budget.js): record the new measured size in this file and say in the change what grew and why. Otherwise look for ${what}.`;

describe('Build size: Extension', () => {
  it(`total JS size is under ${JS_BUDGET_KB}KB (uncompressed)`, () => {
    const size = getDirSize(extensionDir, ['.js'], extensionExcludes);
    assert.ok(size > 0, 'No JS files found — has sync-shared been run?');
    assert.ok(
      size < JS_BUDGET_KB * 1024,
      `Extension JS is ${formatSize(size)} (${nextBudget(size)}; soft limit: ${JS_BUDGET_KB}KB). ${RAISE_OR_LOOK('an accidental large dependency')}`,
    );
  });

  it(`total CSS size is under ${CSS_BUDGET_KB}KB`, () => {
    const size = getDirSize(extensionDir, ['.css'], extensionExcludes);
    assert.ok(size > 0, 'No CSS files found — has sync-shared been run?');
    assert.ok(
      size < CSS_BUDGET_KB * 1024,
      `Extension CSS is ${formatSize(size)} (${nextBudget(size)}; soft limit: ${CSS_BUDGET_KB}KB). ${RAISE_OR_LOOK('an accidental large stylesheet')}`,
    );
  });

  it(`total HTML size is under ${HTML_BUDGET_KB}KB`, () => {
    const size = getDirSize(extensionDir, ['.html'], extensionExcludes);
    assert.ok(size > 0, 'No HTML files found — has sync-shared been run?');
    assert.ok(
      size < HTML_BUDGET_KB * 1024,
      `Extension HTML is ${formatSize(size)} (${nextBudget(size)}; soft limit: ${HTML_BUDGET_KB}KB). ${RAISE_OR_LOOK('an accidental large page')}`,
    );
  });

  it(`every other shipped file together is under ${OTHER_BUDGET_KB}KB`, () => {
    const size = getDirSize(extensionDir, null, extensionExcludes, TYPED);
    assert.ok(size > 0, 'No other shipped files found — has sync-shared been run?');
    assert.ok(
      size < OTHER_BUDGET_KB * 1024,
      `The extension's shipped files other than JS, CSS and HTML are ${formatSize(size)} (${nextBudget(size)}; soft limit: ${OTHER_BUDGET_KB}KB). ${RAISE_OR_LOOK('a stray file in the package')}`,
    );
  });

  it(`the four budgets together stay under ${STORE_GUARD_KB}KB, far below the store's 10MB zipped cap`, () => {
    const sum = JS_BUDGET_KB + CSS_BUDGET_KB + HTML_BUDGET_KB + OTHER_BUDGET_KB;
    assert.ok(
      sum < STORE_GUARD_KB,
      `The four budgets add up to ${sum}KB (limit: ${STORE_GUARD_KB}KB). This guards the HARD external limit: the Chrome Web Store caps extensions at 10MB zipped. Before raising this figure, check that the zipped package stays well inside that cap.`,
    );
  });
});
