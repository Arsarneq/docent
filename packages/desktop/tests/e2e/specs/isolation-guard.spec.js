/**
 * The isolation guard on this suite's `test` (helpers/desktop.js;
 * packages/shared/tests/support/playwright-isolation.js), on Windows: a test
 * that leaves a process running fails with TEST LEAK and the process is
 * stopped, and a test that ends its process passes. Each case runs one file
 * of isolation-fixtures/ in a runner of its own. The guard's other cases run
 * in the extension's end-to-end suite; these two hold the reading of the
 * Windows process list, which no other job runs.
 */

import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { test, expect } from '../helpers/desktop.js';

const e2eDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(e2eDir, 'node_modules', '@playwright', 'test', 'cli.js');

function run(fixture, tmp) {
  const result = spawnSync(
    process.execPath,
    [
      cli,
      'test',
      '--config',
      'isolation-fixtures/playwright.config.js',
      // Its own results folder: the default is this suite's, which a run clears.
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

test.describe('the isolation guard', () => {
  let tmp;
  test.beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'docent-e2e-guard-'));
  });
  test.afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  });

  test('a test that leaves a process running fails, and the process is stopped', () => {
    const { status, output } = run('leaves-a-process.fixture.js', tmp);
    expect(output).toContain('TEST LEAK');
    expect(output).toMatch(/process left running: \d+ .*setInterval/);
    expect(status).toBe(1);
    const pid = Number(output.match(/process left running: (\d+)/)[1]);
    expect(() => process.kill(pid, 0)).toThrow();
  });

  test('a test that ends its process passes', () => {
    const { status, output } = run('ends-its-process.fixture.js', tmp);
    expect(output).not.toContain('TEST LEAK');
    expect(status).toBe(0);
  });
});
