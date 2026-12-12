// The guard every spec's `test` carries (helpers/guarded-test.js): a test
// that leaves a process, a listening server or a temp folder behind fails
// with TEST LEAK, and one that cleans up passes. Each case runs one file of
// isolation-fixtures/ in a runner of its own, with a temp folder of its own.

import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { test, expect } from '../helpers/guarded-test.js';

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

  test('a temp entry of the runner own is neither a leak nor removed', () => {
    const { status, output } = run('runner-temp-entry.fixture.js', tmp);
    expect(output).not.toContain('TEST LEAK');
    expect(status).toBe(0);
    const kept = fs
      .readdirSync(tmp)
      .filter((name) => fs.existsSync(path.join(tmp, name, 'playwright-tracing-kept')));
    expect(kept).toHaveLength(1);
  });

  test('a test that fails by itself shows its own failure and the leak', () => {
    const { status, output } = run('fails-and-leaves.fixture.js', tmp);
    expect(status).toBe(1);
    expect(output).toContain('the test own failure');
    expect(output).toContain('TEST LEAK');
  });
});
