/**
 * eslint-config.test.js: the rule in `eslint.config.js` that makes a failing
 * property fail its own test.
 *
 * `fc.assert` returns a promise. A test that does not wait for it is reported
 * as passed before the property has run, and the failure then lands on the file
 * instead of on the test. Each case lints one snippet through the repository's
 * own configuration, as a file in a unit suite.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { ESLint } from 'eslint';

const ROOT = path.resolve(import.meta.dirname, '../../../..');
const eslint = new ESLint({ cwd: ROOT });

const PROPERTY = 'fc.property(fc.integer(), (n) => n === n)';

const IMPORT = "import * as fc from 'fast-check';";

/** How many times the property rule reports `body`, linted below `importLine`. */
async function reports(body, importLine = IMPORT, pkg = 'shared') {
  const [result] = await eslint.lintText(`${importLine}\n${body}\n`, {
    filePath: path.join(ROOT, `packages/${pkg}/tests/unit/snippet.test.js`),
  });
  assert.equal(result.fatalErrorCount, 0, JSON.stringify(result.messages));
  return result.messages.filter((m) => m.ruleId === 'no-restricted-syntax').length;
}

describe('the lint rule on fast-check properties', () => {
  it('admits a property its own test waits for, in a loop too', async () => {
    assert.equal(await reports(`it('a', async () => { await fc.assert(${PROPERTY}); });`), 0);
    assert.equal(
      await reports(
        `test('a', async () => { for (const _n of [1]) { await fc.assert(${PROPERTY}); } });`,
      ),
      0,
    );
  });

  it('refuses a property run without `await`, in each unit suite', async () => {
    for (const pkg of ['shared', 'desktop', 'extension']) {
      assert.equal(
        await reports(`it('a', () => { fc.assert(${PROPERTY}); });`, IMPORT, pkg),
        1,
        pkg,
      );
    }
  });

  it('refuses a property in a callback inside the test, whose promise the test can drop', async () => {
    const body = `it('a', () => { [1].forEach(async () => { await fc.assert(${PROPERTY}); }); });`;
    assert.equal(await reports(body), 1);
  });

  it('refuses a property in a helper outside the test', async () => {
    const body = `async function helper() { await fc.assert(${PROPERTY}); }\nit('a', () => { helper(); });`;
    assert.equal(await reports(body), 1);
  });

  it('refuses an import statement that binds fast-check in another form than `import * as fc`', async () => {
    for (const line of [
      "import { assert as check } from 'fast-check';",
      "import * as runner from 'fast-check';",
      "import fc from 'fast-check';",
    ]) {
      assert.equal(await reports('', line), 1, line);
    }
  });
});
