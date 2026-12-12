/**
 * guard-case-run.js — how a suite's isolation-guard spec runs one case: one
 * file of the suite's `isolation-fixtures/` in a runner of its own, with
 * `tmp` as the machine's temp folder. Returns the runner's exit status and
 * what it printed.
 */

import { spawnSync } from 'node:child_process';
import path from 'node:path';

/** `e2eDir` is the suite's folder, which holds its runner and the fixtures. */
export function runGuardCase(e2eDir, fixture, tmp) {
  const result = spawnSync(
    process.execPath,
    [
      path.join(e2eDir, 'node_modules', '@playwright', 'test', 'cli.js'),
      'test',
      '--config',
      'isolation-fixtures/playwright.config.js',
      // Its own results folder: the default is the suite's, which a run clears.
      '--output',
      path.join(tmp, 'results'),
      fixture,
    ],
    {
      cwd: e2eDir,
      encoding: 'utf8',
      env: { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp },
    },
  );
  return { status: result.status, output: result.stdout + result.stderr };
}
