/**
 * e2e-worker-start.test.js — every script of the extension's end-to-end suite
 * that turns recording on or off by writing the `recording` flag itself gets
 * its worker after the worker has started (docs/test/e2e.md, Extension start).
 *
 * Reads the suite's own source: a script that writes the flag takes `test`
 * from the shared fixture, which awaits `waitForWorkerStart`, or awaits it in
 * a fixture of its own. One that does neither fails here. It sees a flag that
 * the write names, and not one in an object built elsewhere.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { suiteScripts } from '../../../shared/tests/support/guarded-suite.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const E2E = resolve(__dirname, '../e2e');

/** The argument text of every `storage.local.set(…)` call in `source`. */
function localWrites(source) {
  return [...source.matchAll(/\bstorage\.local\.set\(/g)].map(({ index, 0: call }) => {
    const start = index + call.length;
    let end = start;
    for (let open = 1; open > 0 && end < source.length; end += 1) {
      if (source[end] === '(') open += 1;
      if (source[end] === ')') open -= 1;
    }
    return source.slice(start, end);
  });
}

/** Whether `source` names the `recording` flag in a write of local storage. */
const writesTheFlag = (source) =>
  localWrites(source).some((written) => /\brecording\b\s*[:,}]/.test(written));

/** Whether `source` takes `test`, under its own name or another, from the shared fixture. */
const takesTheSharedTest = (source) =>
  /\bimport\s*\{[^}]*\btest\b[^}]*\}\s*from\s*['"][./]+\/(?:helpers\/)?extension-fixture\.js['"]/.test(
    source,
  );

/** Whether `source` awaits the worker's start. */
const awaitsTheStart = (source) => /\bawait waitForWorkerStart\(/.test(source);

/** Whether a script with this source can write the flag while its worker is still starting. */
const actsBeforeTheStart = (source) =>
  writesTheFlag(source) && !takesTheSharedTest(source) && !awaitsTheStart(source);

describe('the extension end-to-end suite and the worker’s start', () => {
  const write = 'await chrome.storage.local.set({ recording: true, pendingActions: [] });';

  it('reads a write of the recording flag without the wait', () => {
    assert.equal(actsBeforeTheStart(write), true);
    assert.equal(actsBeforeTheStart('chrome.storage.local.set({\n  recording: value,\n});'), true);
    assert.equal(actsBeforeTheStart('chrome.storage.local.set({ recording });'), true);
    assert.equal(
      actsBeforeTheStart(
        "chrome.storage.local.set({ projects: [{ id: 'a', at: Date.now() }], recording: true });",
      ),
      true,
    );
    assert.equal(
      actsBeforeTheStart(
        `import { clearPendingActions } from '../helpers/extension-fixture.js';\n${write}`,
      ),
      true,
    );
    assert.equal(actsBeforeTheStart(`await waitForWorkerStart(sw);\n${write}`), false);
    assert.equal(
      actsBeforeTheStart(
        `import {\n  test as baseTest,\n  expect,\n} from '../helpers/extension-fixture.js';\n${write}`,
      ),
      false,
    );
    assert.equal(actsBeforeTheStart('chrome.storage.local.set({ recordings: [] });'), false);
    assert.equal(actsBeforeTheStart('const { recording } = await read();'), false);
  });

  // Regression: #1244 — the page a test opened before its recording was the
  // recording's first action, where the worker was still starting
  // https://github.com/Arsarneq/docent/issues/1244
  it('regression_1244_every_script_that_writes_the_flag_awaits_the_start', () => {
    const sources = suiteScripts(E2E).map((file) => [
      file,
      readFileSync(resolve(E2E, file), 'utf8'),
    ]);
    assert.ok(sources.filter(([, source]) => writesTheFlag(source)).length >= 5);
    assert.deepEqual(
      sources.filter(([, source]) => actsBeforeTheStart(source)).map(([file]) => file),
      [],
    );
  });
});
