/**
 * The isolation guard on this suite's `test` (helpers/desktop.js;
 * packages/shared/tests/support/playwright-isolation.js), on Windows: a test
 * that leaves a process running fails with TEST LEAK and the process is
 * stopped, and a test that ends its process passes. Each case runs one file
 * of isolation-fixtures/ in a runner of its own. The guard's other cases run
 * in the extension's end-to-end suite; these two hold the reading of the
 * Windows process list, which no other job runs.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { runGuardCase } from '../../../../shared/tests/support/guard-case-run.js';
import { test, expect } from '../helpers/desktop.js';

const e2eDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const run = (fixture, tmp) => runGuardCase(e2eDir, fixture, tmp);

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
