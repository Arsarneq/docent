// The guard every spec's `test` carries (helpers/guarded-test.js): a test
// that leaves a process, a listening server or a temp folder behind fails
// with TEST LEAK, and one that cleans up passes. Each case runs one file of
// isolation-fixtures/ in a runner of its own, with a temp folder of its own.

import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { runGuardCase } from '../../../../shared/tests/support/guard-case-run.js';
import { test, expect } from '../helpers/guarded-test.js';

const e2eDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const run = (fixture, tmp) => runGuardCase(e2eDir, fixture, tmp);

test.describe('the isolation guard', () => {
  let tmp;
  test.beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'docent-e2e-guard-'));
  });
  test.afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('a test that leaves a process running fails, and the process is stopped', () => {
    const { status, output } = run('leaves-a-process.fixture.js', tmp);
    expect(status).toBe(1);
    expect(output).toContain('TEST LEAK');
    expect(output).toMatch(/process left running: \d+ .*setInterval/);
    const pid = Number(output.match(/process left running: (\d+)/)[1]);
    expect(() => process.kill(pid, 0)).toThrow();
  });

  test('a test that leaves a listening server fails', () => {
    const { status, output } = run('leaves-a-server.fixture.js', tmp);
    expect(status).toBe(1);
    expect(output).toContain('TEST LEAK');
    expect(output).toMatch(/listening server left open: 127\.0\.0\.1:\d+/);
  });

  test('a test that leaves a temp folder fails and names it', () => {
    const { status, output } = run('leaves-a-temp-folder.fixture.js', tmp);
    expect(status).toBe(1);
    expect(output).toContain('TEST LEAK');
    expect(output).toMatch(/temp entry left behind: docent-e2e-left-\w+/);
  });

  test('a test that ends what it started passes', () => {
    const { status, output } = run('cleans-up.fixture.js', tmp);
    expect(output).not.toContain('TEST LEAK');
    expect(status).toBe(0);
  });

  test('what the worker starts once, named to the guard, is not a leak', () => {
    const { status, output } = run('worker-fixture-named.fixture.js', tmp);
    expect(output).not.toContain('TEST LEAK');
    expect(status).toBe(0);
  });

  test('what the worker starts once, not named to the guard, fails the test that needed it first', () => {
    const { status, output } = run('worker-fixture-unnamed.fixture.js', tmp);
    expect(status).toBe(1);
    expect(output).toMatch(/TEST LEAK[\s\S]*process left running: \d+ /);
  });

  test('a trace folder is no leak, stays while the worker runs and is gone after it', () => {
    // The fixture's second test fails unless the first one's entry is still there.
    const { status, output } = run('runner-trace-folder.fixture.js', tmp);
    expect(output).not.toContain('TEST LEAK');
    expect(status).toBe(0);
    expect(fs.readdirSync(tmp).filter((name) => name.startsWith('docent-test-'))).toEqual([]);
  });

  test('another temp entry with the runner name in front is a leak', () => {
    const { status, output } = run('leaves-a-playwright-folder.fixture.js', tmp);
    expect(status).toBe(1);
    expect(output).toMatch(/temp entry left behind: playwright-artifacts-left/);
  });

  test('a test that fails by itself shows its own failure and the leak', () => {
    const { status, output } = run('fails-and-leaves.fixture.js', tmp);
    expect(status).toBe(1);
    expect(output).toContain('the test own failure');
    expect(output).toContain('TEST LEAK');
  });
});
