/**
 * Unit tests for the desktop integration coverage conversion
 * (packages/desktop/tests/integration/coverage-lcov.js).
 *
 * The integration suite serves the built `packages/desktop/dist/` files, so the
 * offsets V8 reports index into the served text. The dist build rewrites each
 * `'../shared/` import to `'./shared/` (scripts/build-desktop-dist.js), which
 * makes the served text shorter than the `src/` file it is reported under. One
 * case feeds a known V8 range through the conversion and reads where the report
 * puts it; the other holds every tracked file to the same number of lines in
 * dist as in src. Run `npm run dev:desktop` first: they read the built dist.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { lcovRecord } from '../integration/coverage-lcov.js';
import { readListEntries } from '../../../../scripts/check-test-inventory.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcPath = path.resolve(__dirname, '../../src');
const distPath = path.resolve(__dirname, '../../dist');
const fixturePath = path.resolve(__dirname, '../integration/coverage-fixture.js');

/**
 * The 1-based line an offset of `text` falls on.
 *
 * @param {string} text
 * @param {number} offset
 * @returns {number}
 */
function lineAt(text, offset) {
  return text.slice(0, offset).split('\n').length;
}

/**
 * The span of the last top-level function declaration in `text`: from its
 * `function` keyword (or the `async` before it) at column 0 to the end of its
 * closing brace at column 0.
 *
 * @param {string} text
 * @returns {{ name: string, start: number, end: number }}
 */
function lastTopLevelFunction(text) {
  const declarations = [...text.matchAll(/^(?:async )?function ([A-Za-z_$][\w$]*)\(/gm)];
  const last = declarations.at(-1);
  assert.ok(last, 'the file declares no top-level function');
  const close = text.indexOf('\n}', last.index);
  assert.ok(close > last.index, `function ${last[1]} has no closing brace at column 0`);
  return { name: last[1], start: last.index, end: close + 2 };
}

/**
 * Parse an lcov record's function lines and line hits.
 *
 * @param {string} record
 * @returns {{ sourceFile: string, fnLines: Map<string, number>, lineHits: Map<number, number> }}
 */
function parseRecord(record) {
  const fnLines = new Map();
  const lineHits = new Map();
  let sourceFile = '';
  for (const line of record.split('\n')) {
    if (line.startsWith('SF:')) sourceFile = line.slice(3);
    const fn = /^FN:(\d+),(.*)$/.exec(line);
    if (fn) fnLines.set(fn[2], Number(fn[1]));
    const da = /^DA:(\d+),(\d+)$/.exec(line);
    if (da) lineHits.set(Number(da[1]), Number(da[2]));
  }
  return { sourceFile, fnLines, lineHits };
}

describe('lcovRecord()', () => {
  // A function the integration run never called, placed after the rewritten
  // imports, must be reported on its own lines of the file the record names.
  // The report named the src/ file but measured the served dist text against
  // it, so every range after a rewritten import landed one character earlier
  // per rewrite: the function's header was reported on a line above it and
  // its closing brace counted as run.
  // Regression: #909 — https://github.com/Arsarneq/docent/issues/909
  it('regression_909_dist_offsets_reported_on_src_lines', async () => {
    const filename = 'panel.js';
    const served = fs.readFileSync(path.join(distPath, filename), 'utf8');
    const reported = fs.readFileSync(path.join(srcPath, filename), 'utf8');

    const inServed = lastTopLevelFunction(served);
    const inReported = lastTopLevelFunction(reported);
    assert.equal(inServed.name, inReported.name);
    // The case guards the rewrite only while one precedes the function.
    assert.notEqual(
      served.slice(0, inServed.start),
      reported.slice(0, inReported.start),
      `no rewritten import precedes ${inServed.name} in dist/${filename}; pick a subject that has one`,
    );

    // One page's coverage: the module ran, the function was never called.
    const entry = {
      url: `http://127.0.0.1/${filename}`,
      functions: [
        {
          functionName: '',
          isBlockCoverage: true,
          ranges: [{ startOffset: 0, endOffset: served.length, count: 1 }],
        },
        {
          functionName: inServed.name,
          isBlockCoverage: true,
          ranges: [{ startOffset: inServed.start, endOffset: inServed.end, count: 0 }],
        },
      ],
    };

    const record = parseRecord(await lcovRecord({ filename, entries: [entry], distPath }));

    assert.equal(record.sourceFile, `packages/desktop/src/${filename}`);
    const first = lineAt(reported, inReported.start);
    const last = lineAt(reported, inReported.end - 1);
    assert.equal(record.fnLines.get(inReported.name), first, 'function line');
    for (let line = first; line <= last; line++) {
      assert.equal(record.lineHits.get(line), 0, `line ${line} of ${inReported.name} not run`);
    }
    assert.equal(record.lineHits.get(first - 1), 1, `line ${first - 1}, before it, ran`);
  });

  // The record names the src/ file while its lines are counted in the served
  // dist text, which holds only while the dist build keeps every line of every
  // file the fixture reports on.
  it('every tracked file has as many lines in dist as in src', () => {
    const list = readListEntries(fs.readFileSync(fixturePath, 'utf8'), 'TRACKED_FILES');
    assert.ok(!('error' in list), list.error);
    for (const filename of list.entries) {
      const lines = (dir) => fs.readFileSync(path.join(dir, filename), 'utf8').split('\n').length;
      assert.equal(lines(distPath), lines(srcPath), `dist/${filename} and src/${filename} lines`);
    }
  });
});
