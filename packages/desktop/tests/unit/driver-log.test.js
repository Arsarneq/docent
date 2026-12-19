/**
 * driver-log.test.js — the desktop end-to-end suite keeps the input driver's
 * log of every run a test makes (packages/desktop/tests/e2e/helpers/driver-log.js),
 * so a failed test reports what the driver sent, also for runs that exited 0.
 */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { finishDriverRun, reportDriverLogs } from '../e2e/helpers/driver-log.js';

const ok = (logText) => ({ status: 0, stdout: '', stderr: '', logText });
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A test's info as the reporting reads it: title, attachments, results folder. */
function fakeTestInfo(title) {
  const dir = mkdtempSync(join(tmpdir(), 'driver-log-test-'));
  dirs.push(dir);
  return { title, attachments: [], outputPath: (name) => join(dir, name) };
}
const attached = (testInfo) =>
  testInfo.attachments.map((a) => [a.name, a.contentType, readFileSync(a.path, 'utf8')]);

describe('the driver logs of a test', () => {
  // Regression: #1135 — an AltGr key that typed nothing exited 0, so the
  // spec's helper dropped the driver's log and a red spec could not show it.
  // https://github.com/Arsarneq/docent/issues/1135
  it('regression_1135_a_failed_test_reports_the_log_of_a_run_that_exited_0', () => {
    const testInfo = fakeTestInfo('a spec');
    const held = "2026-12-19T01:28:52.209Z altgr held: left ctrl up, steps' own left ctrl none";
    assert.equal(finishDriverRun(testInfo, ok(held)), held);
    const printed = [];
    reportDriverLogs(testInfo, (line) => printed.push(line));
    assert.equal(printed.length, 1);
    assert.match(printed[0], /^\[driver log 1 of 1\] a spec\n/);
    assert.ok(printed[0].endsWith(held));
    assert.deepEqual(attached(testInfo), [['driver-log-1', 'text/plain', held]]);
  });

  it('reports every run of the test, oldest first, once', () => {
    const testInfo = fakeTestInfo('t');
    finishDriverRun(testInfo, ok('first'));
    finishDriverRun(testInfo, ok('second'));
    const printed = [];
    reportDriverLogs(testInfo, (line) => printed.push(line));
    reportDriverLogs(testInfo, (line) => printed.push(line));
    assert.deepEqual(printed, ['[driver log 1 of 2] t\nfirst', '[driver log 2 of 2] t\nsecond']);
    assert.deepEqual(attached(testInfo), [
      ['driver-log-1', 'text/plain', 'first'],
      ['driver-log-2', 'text/plain', 'second'],
    ]);
  });

  it('reports nothing for a test that ran the driver no time', () => {
    const testInfo = fakeTestInfo('t');
    const printed = [];
    reportDriverLogs(testInfo, (line) => printed.push(line));
    assert.deepEqual(printed, []);
    assert.deepEqual(testInfo.attachments, []);
  });

  it('throws with the log when the driver stops early, and keeps it too', () => {
    const testInfo = fakeTestInfo('t');
    assert.throws(
      () =>
        finishDriverRun(testInfo, { status: 3, stdout: 'out', stderr: 'err', logText: 'the log' }),
      { message: 'drive.ps1: rc 3: outerr\nthe log' },
    );
    const printed = [];
    reportDriverLogs(testInfo, (line) => printed.push(line));
    assert.deepEqual(printed, ['[driver log 1 of 1] t\nthe log']);
  });

  it('keeps no log for a run outside a test', () => {
    assert.equal(finishDriverRun(undefined, ok('x')), 'x');
  });
});

describe('the end-to-end helper', () => {
  const source = readFileSync(
    resolve(fileURLToPath(new URL('.', import.meta.url)), '../e2e/helpers/desktop.js'),
    'utf8',
  );
  const body = (name) => source.slice(source.indexOf(`function ${name}(`)).split('\n}\n')[0];

  it('sends every driver run through the module', () => {
    assert.match(
      body('sendInput'),
      /return finishDriverRun\(currentTestInfo\(\), \{ \.\.\.r, logText \}\);/,
    );
    assert.doesNotMatch(body('sendInput'), /throw /);
  });

  it('reports the driver logs in its failure report', () => {
    assert.match(body('reportScreenOnFailure'), /reportDriverLogs\(testInfo\);/);
  });
});
