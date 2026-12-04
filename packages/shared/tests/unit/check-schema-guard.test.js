/**
 * check-schema-guard.test.js — Unit tests for the schema-change guard
 * (scripts/check-schema-guard.js): the composed schema of each platform is
 * compared with the last released one, a difference that is only a description
 * passes, and any other difference fails unless a dated entry of the exception
 * list covers it. The suite drives the verdicts through `checkSchemaGuard` over
 * injected schemas and an injected list — a covered difference passes, an
 * uncovered one is named by platform and pointer, a malformed entry, one with no
 * date or ruling, and one that covers no current difference each fail, and a
 * released schema that cannot be read fails rather than passes — and a real-tree
 * case holds the committed list and the committed schemas to passing.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  EXCEPTIONS_PATH,
  checkSchemaGuard,
  loadEntries,
  main,
} from '../../../../scripts/check-schema-guard.js';

const PLATFORMS = ['alpha', 'beta'];

function schema(overrides = {}) {
  return {
    version: '1.0.0',
    type: 'object',
    required: ['name'],
    properties: { name: { type: 'string', description: 'the name' } },
    $defs: { step: { type: 'object', properties: { id: { type: 'string' } } } },
    ...overrides,
  };
}

/** A candidate with one new optional property under the `step` definition. */
function withNewStepField() {
  const s = schema();
  s.$defs.step.properties.note = { type: 'string' };
  return s;
}

const entry = (over = {}) => ({
  platform: 'alpha',
  date: '2026-12-04',
  ruling: 'maintainer decision 2026-12-04',
  covers: '',
  ...over,
});

/** Run the guard with the same released schema for both platforms. */
function run({ released = schema(), composed = {}, entries = [], skipStale = false } = {}) {
  return checkSchemaGuard({
    platforms: PLATFORMS,
    readReleased: typeof released === 'function' ? released : () => released,
    compose: (p) => composed[p] ?? released,
    entries,
    skipStale,
  });
}

describe('check-schema-guard', () => {
  it('passes when the composed schema equals the released one', () => {
    assert.deepEqual(run().problems, []);
  });

  it('passes a difference that is only a description', () => {
    const changed = schema();
    changed.properties.name.description = 'the name, reworded';
    assert.deepEqual(run({ composed: { alpha: changed } }).problems, []);
  });

  it('fails a shape difference no entry covers, naming the platform and the pointer', () => {
    const { problems } = run({ composed: { alpha: withNewStepField() } });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /alpha/);
    assert.match(problems[0], /\/\$defs\/step\/properties\/note/);
    assert.match(problems[0], new RegExp(EXCEPTIONS_PATH.replace(/\./g, '\\.')));
  });

  it('passes a difference an entry of the same platform covers', () => {
    const entries = [entry({ covers: '/$defs/step' })];
    assert.deepEqual(run({ composed: { alpha: withNewStepField() }, entries }).problems, []);
  });

  it('passes a difference an entry covering the whole schema covers, by "" and by "/"', () => {
    for (const covers of ['', '/']) {
      const entries = [entry({ covers })];
      assert.deepEqual(run({ composed: { alpha: withNewStepField() }, entries }).problems, []);
    }
  });

  it('does not let an entry of another platform cover the difference', () => {
    const entries = [entry({ platform: 'beta' })];
    const { problems } = run({ composed: { alpha: withNewStepField() }, entries });
    assert.ok(problems.some((p) => /alpha/.test(p) && /\/\$defs\/step\/properties\/note/.test(p)));
  });

  it('matches a pointer prefix on whole segments only', () => {
    const entries = [entry({ covers: '/$defs/ste' })];
    const { problems } = run({ composed: { alpha: withNewStepField() }, entries });
    assert.ok(problems.some((p) => /\/\$defs\/step\/properties\/note/.test(p)));
  });

  it('fails an entry that carries no date', () => {
    const { problems } = run({ entries: [entry({ date: undefined })] });
    assert.ok(problems.some((p) => /date/.test(p)));
  });

  it('fails an entry whose date is not a calendar date', () => {
    const { problems } = run({ entries: [entry({ date: '2026-13-45' })] });
    assert.ok(problems.some((p) => /date/.test(p)));
  });

  it('fails an entry that carries no ruling, or one that names none', () => {
    for (const ruling of [undefined, '', 'because we said so']) {
      const { problems } = run({ entries: [entry({ ruling })] });
      assert.ok(
        problems.some((p) => /ruling/.test(p)),
        `ruling ${JSON.stringify(ruling)}`,
      );
    }
  });

  it('accepts a ruling that names an issue or a pull request number', () => {
    const entries = [entry({ ruling: 'docent#208', covers: '/$defs/step' })];
    const composed = { alpha: withNewStepField() };
    assert.deepEqual(run({ composed, entries }).problems, []);
  });

  it('fails an entry of a malformed shape', () => {
    for (const bad of [
      null,
      'text',
      entry({ platform: 'gamma' }),
      entry({ covers: 'properties/name' }),
      entry({ covers: 7 }),
      { ...entry(), extra: 1 },
    ]) {
      const { problems } = run({ entries: [bad] });
      assert.ok(problems.length > 0, JSON.stringify(bad));
    }
  });

  it('fails a stale entry that covers no current difference', () => {
    const entries = [entry({ covers: '/$defs/other' })];
    const { problems } = run({ composed: { alpha: withNewStepField() }, entries });
    assert.ok(
      problems.some((p) => /covers no current difference/.test(p) && /\/\$defs\/other/.test(p)),
    );
  });

  it('fails an entry when its platform has only description differences', () => {
    const changed = schema();
    changed.properties.name.description = 'reworded';
    const { problems } = run({ composed: { alpha: changed }, entries: [entry()] });
    assert.ok(problems.some((p) => /covers no current difference/.test(p)));
  });

  it('skips the staleness check on the release automation run, and only that check', () => {
    const stale = [entry()];
    assert.deepEqual(run({ entries: stale, skipStale: true }).problems, []);
    const { problems } = run({
      composed: { alpha: withNewStepField() },
      entries: [],
      skipStale: true,
    });
    assert.equal(problems.length, 1);
  });

  it('fails when the released schema cannot be read, and says so plainly', () => {
    const { problems } = run({
      released: () => {
        throw new Error('ENOENT: no such file');
      },
    });
    assert.equal(problems.length, PLATFORMS.length);
    assert.match(problems[0], /released schema/);
    assert.match(problems[0], /ENOENT/);
  });

  it('fails when the released schema is not an object', () => {
    const { problems } = run({ released: () => null });
    assert.ok(problems.some((p) => /released schema/.test(p)));
  });

  it('fails when the composed schema cannot be built', () => {
    const { problems } = checkSchemaGuard({
      platforms: ['alpha'],
      readReleased: () => schema(),
      compose: () => {
        throw new Error('layer missing');
      },
      entries: [],
    });
    assert.ok(problems.some((p) => /layer missing/.test(p)));
  });

  describe('the committed tree', () => {
    it('holds a list of entries that loads and a guard that passes on the tree', () => {
      assert.deepEqual(loadEntries().problems, []);
      assert.equal(main({ env: {}, log: () => {}, error: () => {} }), 0);
    });

    it('fails closed when the list file is missing', () => {
      const errors = [];
      const code = main({
        env: {},
        listPath: 'scripts/does-not-exist.json',
        log: () => {},
        error: (m) => errors.push(m),
      });
      assert.equal(code, 1);
      assert.match(errors.join('\n'), /does-not-exist/);
    });
  });
});
