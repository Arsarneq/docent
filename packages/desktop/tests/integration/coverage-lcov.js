/**
 * The desktop integration coverage conversion: one tracked file's raw V8
 * coverage entries in, its lcov record out.
 *
 * Kept apart from `coverage-fixture.js` so the conversion runs without the
 * Playwright harness: the fixture's report step calls it once per tracked
 * file, and the desktop unit suite drives it directly
 * (`packages/desktop/tests/unit/coverage-lcov.test.js`).
 */

import fs from 'fs';
import path from 'path';
import v8toIstanbul from 'v8-to-istanbul';

/**
 * Convert the V8 coverage entries one tracked file collected into its lcov
 * record, named under `packages/desktop/src/` so Codecov merges it with the
 * unit suites' coverage of the same file.
 *
 * Several entries (one per page) are merged by taking the highest hit count
 * per line, function and branch: v8-to-istanbul's applyCoverage replaces
 * rather than merges.
 *
 * @param {object} args
 * @param {string} args.filename the tracked file's name, e.g. `panel.js`
 * @param {Array<{ functions: object[] }>} args.entries the V8 script coverage
 *   entries collected for it
 * @param {string} args.distPath absolute path of `packages/desktop/dist`,
 *   the tree the integration run serves
 * @returns {Promise<string>} the lcov record, or `''` when the served file
 *   does not exist
 */
export async function lcovRecord({ filename, entries, distPath }) {
  // V8's offsets index into the text the page was served, so they are mapped
  // against that text. The served file's lines are the source file's lines:
  // the dist build's import rewrite changes text within a line only.
  const servedFile = path.resolve(distPath, filename);
  if (!fs.existsSync(servedFile)) return '';

  const mergedLineHits = {};
  const mergedFnHits = {};
  let fnMap = null;
  let branchMap = null;
  const mergedBranchHits = {};

  for (const entry of entries) {
    const converter = v8toIstanbul(servedFile);
    await converter.load();
    converter.applyCoverage(entry.functions);
    const istanbulCoverage = converter.toIstanbul();
    converter.destroy();

    for (const fileCoverage of Object.values(istanbulCoverage)) {
      if (fileCoverage.statementMap) {
        for (const [id, count] of Object.entries(fileCoverage.s)) {
          const line = fileCoverage.statementMap[id].start.line;
          mergedLineHits[line] = Math.max(mergedLineHits[line] || 0, count);
        }
      }
      if (fileCoverage.fnMap) {
        if (!fnMap) fnMap = fileCoverage.fnMap;
        for (const [id, count] of Object.entries(fileCoverage.f)) {
          mergedFnHits[id] = Math.max(mergedFnHits[id] || 0, count);
        }
      }
      if (fileCoverage.branchMap) {
        if (!branchMap) branchMap = fileCoverage.branchMap;
        for (const [id, counts] of Object.entries(fileCoverage.b)) {
          if (!mergedBranchHits[id]) mergedBranchHits[id] = [];
          for (let i = 0; i < counts.length; i++) {
            mergedBranchHits[id][i] = Math.max(mergedBranchHits[id][i] || 0, counts[i]);
          }
        }
      }
    }
  }

  // Use path relative to repo root so Codecov can merge with unit test coverage
  const reportPath = `packages/desktop/src/${filename}`;

  let lcov = `TN:\n`;
  lcov += `SF:${reportPath}\n`;

  if (fnMap) {
    for (const fn of Object.values(fnMap)) {
      lcov += `FN:${fn.loc.start.line},${fn.name || '(anonymous)'}\n`;
    }
    lcov += `FNF:${Object.keys(fnMap).length}\n`;
    let fnHit = 0;
    for (const [id, count] of Object.entries(mergedFnHits)) {
      lcov += `FNDA:${count},${fnMap[id]?.name || '(anonymous)'}\n`;
      if (count > 0) fnHit++;
    }
    lcov += `FNH:${fnHit}\n`;
  }

  if (branchMap) {
    let branchFound = 0;
    let branchHit = 0;
    for (const [id, branch] of Object.entries(branchMap)) {
      const counts = mergedBranchHits[id] || [];
      for (let i = 0; i < counts.length; i++) {
        lcov += `BRDA:${branch.loc.start.line},${id},${i},${counts[i] || 0}\n`;
        branchFound++;
        if ((counts[i] || 0) > 0) branchHit++;
      }
    }
    lcov += `BRF:${branchFound}\n`;
    lcov += `BRH:${branchHit}\n`;
  }

  if (Object.keys(mergedLineHits).length > 0) {
    let linesFound = 0;
    let linesHit = 0;
    for (const [line, count] of Object.entries(mergedLineHits)) {
      lcov += `DA:${line},${count}\n`;
      linesFound++;
      if (count > 0) linesHit++;
    }
    lcov += `LF:${linesFound}\n`;
    lcov += `LH:${linesHit}\n`;
  }

  lcov += `end_of_record\n`;
  return lcov;
}
