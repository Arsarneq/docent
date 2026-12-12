/**
 * test-isolation-guard.test.js — holds the guard the runner preload loads
 * (packages/shared/tests/support/isolation-guard.js): a test that leaves a
 * global, a running timer or immediate, the environment or the working
 * directory changed for the next test fails, a test that cleans up passes,
 * and the stated limits hold (see docs/test/unit.md).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const PRELOAD = path.join(ROOT, 'packages/shared/tests/support/git-env-preload.js');

/**
 * Runs one fixture file under the runner with the preload and returns the
 * runner's exit status and output. The environment is built here, not
 * inherited: a nested runner that inherits the runner's own `NODE_TEST_`
 * mark skips its files and exits 0 either way.
 */
function runFixture(lines) {
  const dir = mkdtempSync(path.join(tmpdir(), 'docent-isolation-guard-'));
  const fixture = path.join(dir, 'fixture.test.mjs');
  writeFileSync(fixture, ["import { test, afterEach } from 'node:test';", ...lines, ''].join('\n'));
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith('NODE_TEST_')) delete env[name];
  try {
    const run = spawnSync(
      process.execPath,
      ['--test', '--test-reporter=tap', '--import', pathToFileURL(PRELOAD).href, fixture],
      { cwd: ROOT, encoding: 'utf8', env, timeout: 30_000 },
    );
    return { status: run.status, output: run.stdout + run.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('the test isolation guard', () => {
  it('fails the test that leaves a new global behind, and names it', () => {
    const run = runFixture([
      "test('leaves a global', () => { globalThis.leftBehind = 1; });",
      "test('the next test', () => {});",
    ]);
    assert.notEqual(run.status, 0, run.output);
    assert.match(run.output, /TEST LEAK/);
    assert.match(run.output, /global added: leftBehind/);
    assert.match(run.output, /not ok 1 - leaves a global/);
    assert.match(run.output, /\nok 2 - the next test/);
  });

  it('fails the test that leaves a global changed', () => {
    const run = runFixture(["test('swaps fetch', () => { globalThis.fetch = () => {}; });"]);
    assert.notEqual(run.status, 0, run.output);
    assert.match(run.output, /global changed: fetch/);
  });

  it('fails the test that leaves a global removed', () => {
    const run = runFixture(["test('drops fetch', () => { delete globalThis.fetch; });"]);
    assert.notEqual(run.status, 0, run.output);
    assert.match(run.output, /global removed: fetch/);
  });

  it('fails the test that leaves a timer running', () => {
    const run = runFixture(["test('starts a timer', () => { setTimeout(() => {}, 200); });"]);
    assert.notEqual(run.status, 0, run.output);
    assert.match(run.output, /still running: Timeout/);
  });

  it('fails the test that leaves an immediate queuing itself again', () => {
    const run = runFixture([
      // Fifty turns of the loop: long enough to outlast the test, and it ends.
      "test('queues a loop', () => { let left = 50; const again = () => { if (left-- > 0) setImmediate(again); }; again(); });",
    ]);
    assert.notEqual(run.status, 0, run.output);
    assert.match(run.output, /still running: Immediate/);
  });

  it('passes a test whose one immediate runs before the next test starts', () => {
    // The runtime's own client queues one as a response ends.
    const run = runFixture([
      'let ran = false;',
      "test('queues an immediate', () => { setImmediate(() => { ran = true; }); });",
      "test('the next test finds it has run', () => { if (!ran) throw new Error('not run yet'); });",
    ]);
    assert.equal(run.status, 0, run.output);
  });

  it('fails the test that leaves a short timer beside an immediate, every time', () => {
    // The wait for the immediate is long enough for the timer to end.
    const run = runFixture([
      "test('queues both', () => { setImmediate(() => { const until = Date.now() + 20; while (Date.now() < until); }); setTimeout(() => {}, 1); });",
    ]);
    assert.notEqual(run.status, 0, run.output);
    assert.match(run.output, /still running: Timeout/);
  });

  it('reports a queued immediate where the test replaced setImmediate with a mock', () => {
    const run = runFixture([
      'const real = setImmediate;',
      "test('mocks and queues', (t) => {",
      "  t.mock.timers.enable({ apis: ['setImmediate'] });",
      '  let left = 50; const loop = () => { if (left-- > 0) real(loop); }; loop();',
      '});',
    ]);
    assert.notEqual(run.status, 0, run.output);
    assert.match(run.output, /still running: Immediate/);
  });

  it('does not see a timer released with unref', () => {
    const run = runFixture([
      "test('starts a released timer', () => { setTimeout(() => {}, 200).unref(); });",
    ]);
    assert.equal(run.status, 0, run.output);
  });

  it("compares what the file's beforeEach sets up, so an afterEach has to put it back", () => {
    const run = runFixture([
      "import { beforeEach } from 'node:test';",
      'beforeEach(() => { globalThis.setUpEachTime = 1; });',
      "test('finds what beforeEach set up', () => {});",
    ]);
    assert.notEqual(run.status, 0, run.output);
    assert.match(run.output, /global added: setUpEachTime/);
  });

  it('does not count what the runtime installs by itself on a first fetch', () => {
    const run = runFixture([
      "test('fetches for the first time', async () => {",
      "  await fetch('http://127.0.0.1:1/').catch(() => {});",
      '});',
    ]);
    assert.equal(run.status, 0, run.output);
  });

  it('fails the test that leaves the environment changed', () => {
    const run = runFixture([
      "test('sets a variable', () => { process.env.DOCENT_ISOLATION_PROBE = '1'; });",
    ]);
    assert.notEqual(run.status, 0, run.output);
    assert.match(run.output, /environment changed: DOCENT_ISOLATION_PROBE/);
  });

  it('fails the test that leaves the working directory changed', () => {
    const run = runFixture(["test('moves', () => { process.chdir('/'); });"]);
    assert.notEqual(run.status, 0, run.output);
    assert.match(run.output, /working directory changed/);
  });

  it("passes a test that puts back what it changed, in its body or in the file's afterEach", () => {
    const run = runFixture([
      'const real = globalThis.fetch;',
      'afterEach(() => { globalThis.fetch = real; delete globalThis.scratch; });',
      "test('restores in afterEach', () => { globalThis.fetch = () => {}; globalThis.scratch = 1; });",
      "test('restores in its body', async () => {",
      "  process.env.DOCENT_ISOLATION_PROBE = '1';",
      '  const timer = setTimeout(() => {}, 5000);',
      '  clearTimeout(timer);',
      '  delete process.env.DOCENT_ISOLATION_PROBE;',
      '});',
    ]);
    assert.equal(run.status, 0, run.output);
  });
});
