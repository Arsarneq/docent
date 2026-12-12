/**
 * guarded-suite.js — which scripts of a Playwright suite take `test` from
 * the runner's own package. A suite under the isolation guard
 * (playwright-isolation.js) has one such script, the one that extends the
 * runner's `test` with the guard; every other script takes `test` from it.
 * A script that goes to the runner itself would run without the guard, and
 * the unit test of each suite fails on it.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

/** The names the runner's package is imported by. */
const THE_RUNNER = ['@playwright/test', 'playwright/test'];

/** Folders of a suite that hold no source of its own. */
const NOT_SOURCE = ['node_modules', 'test-results', 'playwright-report', 'coverage'];

/**
 * Whether `source` takes `test` from the runner's package: by name, as the
 * default (the package's default is `test`), as a whole namespace, or by
 * passing everything on. A named import or export without `test` does not.
 */
export function takesTestFromTheRunner(source) {
  const statements = source.matchAll(/\b(?:import|export)\s+([^;'"]*?)\s+from\s*['"]([^'"]+)['"]/g);
  return [...statements].some(([, clause, from]) => {
    if (!THE_RUNNER.includes(from)) return false;
    const named = clause.trim().match(/^(?:type\s+)?\{([^}]*)\}$/);
    if (!named) return true;
    return named[1].split(',').some((name) => name.trim().split(/\s+/)[0] === 'test');
  });
}

/** Every script of the suite in `suiteDir`, at any depth, as a path within it. */
export function suiteScripts(suiteDir, folder = '') {
  return readdirSync(resolve(suiteDir, folder), { withFileTypes: true }).flatMap((entry) => {
    const path = folder ? `${folder}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      return NOT_SOURCE.includes(entry.name) ? [] : suiteScripts(suiteDir, path);
    }
    return /\.(js|mjs|cjs|ts)$/.test(entry.name) ? [path] : [];
  });
}

/** The scripts of the suite in `suiteDir` that take `test` from the runner's package. */
export function scriptsTakingTestFromTheRunner(suiteDir) {
  return suiteScripts(suiteDir).filter((file) =>
    takesTestFromTheRunner(readFileSync(resolve(suiteDir, file), 'utf8')),
  );
}
