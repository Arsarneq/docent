/**
 * check-schema-guard.test.js — Unit tests for the schema-change guard
 * (scripts/check-schema-guard.js): the composed schema of each platform is
 * compared with the last released one, a difference that is only wording (a description or a title)
 * passes, and any other difference fails unless a dated entry of the exception
 * list covers it. The suite drives the verdicts through `checkSchemaGuard` over
 * injected schemas and an injected list, the pruning the release run does
 * through `pruneEntries`, and the committed list through `loadEntries`.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as guard from '../../../../scripts/check-schema-guard.js';
import { PLATFORMS as REAL_PLATFORMS } from '../../../../scripts/build-schemas.js';

const { EXCEPTIONS_PATH, checkSchemaGuard, loadEntries } = guard;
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

/** Run the guard; the same released schema for every platform unless given. */
function run({
  released = schema(),
  composed = {},
  entries = [],
  distPlatforms = PLATFORMS,
  platforms = PLATFORMS,
} = {}) {
  return checkSchemaGuard({
    platforms,
    distPlatforms,
    readReleased: typeof released === 'function' ? released : () => released,
    compose: (p) => composed[p] ?? (typeof released === 'function' ? schema() : released),
    entries,
    today: '2026-12-05',
  });
}

const alphaChanged = (c) => ({ composed: { alpha: c } });

describe('check-schema-guard: the verdicts', () => {
  it('passes when the composed schema equals the released one', () => {
    assert.deepEqual(run().problems, []);
  });

  it('passes a difference that is only a description', () => {
    const changed = schema();
    changed.properties.name.description = 'the name, reworded';
    assert.deepEqual(run(alphaChanged(changed)).problems, []);
  });

  it('fails a shape difference no entry covers, naming the platform and the pointer', () => {
    const { problems } = run(alphaChanged(withNewStepField()));
    assert.equal(problems.length, 1);
    assert.match(problems[0], /alpha/);
    assert.match(problems[0], /\/\$defs\/step\/properties\/note/);
  });

  it('passes a difference an entry of the same platform covers, and a parent covers what is below', () => {
    for (const covers of ['/$defs/step/properties/note', '/$defs/step', '']) {
      const entries = [entry({ covers })];
      assert.deepEqual(run({ ...alphaChanged(withNewStepField()), entries }).problems, []);
    }
  });

  it('does not let an entry of another platform cover the difference', () => {
    const { problems } = run({
      ...alphaChanged(withNewStepField()),
      entries: [entry({ platform: 'beta' })],
    });
    assert.ok(problems.some((p) => /alpha/.test(p) && /\/\$defs\/step\/properties\/note/.test(p)));
  });

  it('matches a pointer prefix on whole segments only', () => {
    const entries = [entry({ covers: '/$defs/ste' })];
    const { problems } = run({ ...alphaChanged(withNewStepField()), entries });
    assert.ok(problems.some((p) => /\/\$defs\/step\/properties\/note/.test(p)));
  });

  it('fails a patch-level reason that is not a description (an annotation added)', () => {
    const changed = schema();
    changed.properties.name['x-value-derived'] = true;
    const { problems } = run(alphaChanged(changed));
    assert.ok(
      problems.some((p) => /alpha/.test(p) && /\/properties\/name\/x-value-derived/.test(p)),
    );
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
    assert.ok(run({ released: () => null }).problems.some((p) => /released schema/.test(p)));
  });

  it('fails when the composed schema cannot be built', () => {
    const { problems } = checkSchemaGuard({
      platforms: ['alpha'],
      distPlatforms: ['alpha'],
      readReleased: () => schema(),
      compose: () => {
        throw new Error('layer missing');
      },
      entries: [],
    });
    assert.ok(problems.some((p) => /layer missing/.test(p)));
  });
});

describe('check-schema-guard: the entries', () => {
  // Each entry below covers a real difference, so staleness cannot mask the refusal.
  const changed = alphaChanged(withNewStepField());
  const refused = (over, pattern) => {
    const { problems } = run({ ...changed, entries: [entry({ covers: '/$defs/step', ...over })] });
    assert.ok(
      problems.some((p) => pattern.test(p)),
      JSON.stringify(over),
    );
  };

  it('fails an entry that carries no date, or a date that is not a calendar date', () => {
    refused({ date: undefined }, /date/);
    refused({ date: '2026-13-45' }, /date/);
  });

  it('fails an entry that carries no ruling, or one that names none', () => {
    for (const ruling of [undefined, '', 'because we said so']) refused({ ruling }, /ruling/);
  });

  it('accepts a ruling that names an issue or a pull request number', () => {
    const entries = [entry({ ruling: 'docent#208', covers: '/$defs/step' })];
    assert.deepEqual(run({ ...changed, entries }).problems, []);
  });

  it('fails an entry that names a platform the roster lacks', () => {
    refused({ platform: 'gamma' }, /platform/);
  });

  it('fails a covers value that is not a pointer prefix, and "/" as the whole schema', () => {
    for (const covers of ['properties/name', 7, '/', '/a~2b']) refused({ covers }, /covers/);
  });

  it('fails an entry with an unknown key', () => {
    refused({ extra: 1 }, /unknown key "extra"/);
  });

  it('fails an entry that is not an object', () => {
    for (const bad of [null, 'text', 7]) {
      assert.ok(run({ entries: [bad] }).problems.length > 0);
    }
  });

  it('fails a stale entry that covers no current difference, and says why', () => {
    const entries = [entry({ covers: '/$defs/other' })];
    const { problems } = run({ ...changed, entries });
    assert.ok(
      problems.some((p) => /covers no current difference/.test(p) && /schemas\/dist/.test(p)),
    );
  });

  it('fails an entry when its platform has only description differences', () => {
    const c = schema();
    c.properties.name.description = 'reworded';
    const { problems } = run({ ...alphaChanged(c), entries: [entry()] });
    assert.ok(problems.some((p) => /covers no current difference/.test(p)));
  });
});

describe('check-schema-guard: until_major', () => {
  const versioned = (v) => schema({ version: v });
  const withEntry = (over) => [entry({ until_major: 4, ...over })];

  it('exempts a whole-schema entry from staleness while the released major is below it', () => {
    assert.deepEqual(run({ released: versioned('3.0.0'), entries: withEntry() }).problems, []);
  });

  it('fails the entry as expired once the released major reaches it', () => {
    for (const v of ['4.0.0', '5.1.0']) {
      const { problems } = run({ released: versioned(v), entries: withEntry() });
      assert.ok(
        problems.some((p) => /expired/.test(p)),
        v,
      );
    }
  });

  it('refuses until_major on an entry that does not cover the whole schema, or not an integer', () => {
    for (const over of [{ covers: '/$defs/step' }, { until_major: 1.5 }, { until_major: '4' }]) {
      const { problems } = run({
        released: versioned('3.0.0'),
        ...alphaChanged(withNewStepField()),
        entries: withEntry(over),
      });
      assert.ok(
        problems.some((p) => /until_major/.test(p)),
        JSON.stringify(over),
      );
    }
  });

  it('does not exempt an entry without until_major', () => {
    const { problems } = run({ released: versioned('3.0.0'), entries: [entry()] });
    assert.ok(problems.some((p) => /covers no current difference/.test(p)));
  });
});

describe('check-schema-guard: pruneEntries, run by the release pipeline', () => {
  const seeds = [entry({ until_major: 4 }), entry({ platform: 'beta', until_major: 3 })];

  it('removes every entry that carries no until_major', () => {
    assert.deepEqual(
      guard.pruneEntries([entry(), entry({ covers: '/$defs/step' })], { alpha: 1 }),
      [],
    );
  });

  it('keeps an until_major entry while the released major after the run is below it', () => {
    assert.deepEqual(guard.pruneEntries(seeds, { alpha: 3, beta: 2 }), seeds);
  });

  it('drops an until_major entry once its platform reaches the major, and only that one', () => {
    assert.deepEqual(guard.pruneEntries(seeds, { alpha: 4, beta: 2 }), [seeds[1]]);
    assert.deepEqual(guard.pruneEntries(seeds, { alpha: 4, beta: 3 }), []);
  });
});

describe('check-schema-guard: the lifetime of the list, as the release run leaves it', () => {
  const seeds = [entry({ until_major: 4 }), entry({ platform: 'beta', until_major: 3 })];
  const at = (alpha, beta) => (p) => schema({ version: p === 'alpha' ? alpha : beta });
  const state = (alpha, beta, entries) =>
    checkSchemaGuard({
      platforms: PLATFORMS,
      distPlatforms: PLATFORMS,
      readReleased: at(alpha, beta),
      compose: at(alpha, beta),
      entries,
    }).problems;

  it('(i) released equal to composed, with the pruned list, passes', () => {
    assert.deepEqual(state('3.1.0', '2.1.0', guard.pruneEntries(seeds, { alpha: 3, beta: 2 })), []);
  });

  it('(ii) the version PR of a minor release keeps the seeds and passes', () => {
    const kept = guard.pruneEntries(seeds, { alpha: 3, beta: 2 });
    assert.equal(kept.length, 2);
    assert.deepEqual(state('3.1.0', '2.1.0', kept), []);
  });

  it('(iii) the version PR of the major drops the seeds and passes', () => {
    const kept = guard.pruneEntries(seeds, { alpha: 4, beta: 3 });
    assert.deepEqual(kept, []);
    assert.deepEqual(state('4.0.0', '3.0.0', kept), []);
  });

  it('(iii) the unpruned list at the major is red, so the prune is what keeps main green', () => {
    assert.ok(state('4.0.0', '3.0.0', seeds).some((p) => /expired/.test(p)));
  });

  it('(iv) an unpruned ordinary entry fails as stale', () => {
    const ordinary = entry({ covers: '/$defs/step' });
    assert.ok(
      state('3.1.0', '2.1.0', [ordinary]).some((p) => /covers no current difference/.test(p)),
    );
  });
});

describe('check-schema-guard: identity keys, wording and what the classifier does not place', () => {
  const changedBy = (mutate, base = schema()) => {
    const c = structuredClone(base);
    mutate(c);
    return run({ released: base, composed: { alpha: c, beta: base } });
  };

  it('fails a changed $schema or $id, naming its pointer', () => {
    for (const key of ['$schema', '$id']) {
      const { problems } = changedBy((c) => {
        c[key] = 'changed';
      });
      assert.ok(
        problems.some((p) => /alpha/.test(p) && p.includes(`/${key}`)),
        key,
      );
    }
  });

  it('passes a changed title at the root or below it, which is wording like a description', () => {
    assert.deepEqual(
      changedBy((c) => {
        c.title = 'changed';
      }).problems,
      [],
    );
    assert.deepEqual(
      changedBy((c) => {
        c.properties.name.title = 'Name';
      }).problems,
      [],
    );
  });

  it('fails a title that stops being a string', () => {
    const { problems } = changedBy((c) => {
      c.properties.name.title = { text: 'x' };
    });
    assert.ok(problems.length > 0);
  });

  it('lets a whole-schema entry cover a repeated member', () => {
    const base = schema({ allOf: [{ type: 'object' }] });
    const c = schema({ allOf: [{ type: 'object' }, { type: 'object' }] });
    assert.deepEqual(
      run({
        released: base,
        composed: { alpha: c, beta: base },
        entries: [entry({ until_major: 2 })],
      }).problems,
      [],
    );
  });

  it('does not fail on a reordering the classifier reads as no change', () => {
    const c = schema({ required: ['name'] });
    const a = schema({ required: ['a', 'b'] });
    const b = schema({ required: ['b', 'a'] });
    assert.deepEqual(run({ released: a, composed: { alpha: b, beta: a } }).problems, []);
    assert.ok(c);
  });

  it('does not fail on the stamp value that follows the version by design', () => {
    const stamped = (v) =>
      schema({
        $defs: {
          docent_format: { properties: { schema_version: { const: v } } },
        },
      });
    assert.deepEqual(
      run({ released: stamped('1.0.0'), composed: { alpha: stamped('1.1.0') } }).problems,
      [],
    );
  });
});

describe('check-schema-guard: description is an annotation only where its value is a string in a schema object', () => {
  it('fails a change to a property that is named description', () => {
    const base = (extra) =>
      schema({
        properties: { name: { type: 'string' }, description: { type: 'string', ...extra } },
      });
    const { problems } = run({
      released: base({}),
      composed: { alpha: base({ maxLength: 5 }), beta: base({}) },
    });
    assert.ok(problems.some((p) => /\/properties\/description/.test(p)));
  });

  it('fails a property named description that is added', () => {
    const c = schema();
    c.properties.description = { type: 'string' };
    assert.ok(run(alphaChanged(c)).problems.some((p) => /\/properties\/description/.test(p)));
  });

  it('fails a changed description inside a const, which is data and not an annotation', () => {
    const base = (d) => schema({ properties: { kind: { const: { description: d } } } });
    const { problems } = run({
      released: base('a'),
      composed: { alpha: base('b'), beta: base('a') },
    });
    assert.ok(problems.length > 0);
  });
});

describe('check-schema-guard: pointer segments are escaped per RFC 6901', () => {
  it('names a property with a slash or a tilde in the escaped form', () => {
    const c = schema();
    c.properties['a/b'] = { type: 'string' };
    c.properties['c~d'] = { type: 'string' };
    const { problems } = run(alphaChanged(c));
    assert.ok(problems.some((p) => p.includes('/properties/a~1b')));
    assert.ok(problems.some((p) => p.includes('/properties/c~0d')));
  });

  it('matches an entry written in the escaped form', () => {
    const c = schema();
    c.properties['a/b'] = { type: 'string' };
    const entries = [entry({ covers: '/properties/a~1b' })];
    assert.deepEqual(run({ ...alphaChanged(c), entries }).problems, []);
  });

  it('does not let an entry for a/b cover a property a with a child b', () => {
    const c = schema();
    c.properties.a = { type: 'object', properties: { b: { type: 'string' } } };
    const entries = [entry({ covers: '/properties/a~1b' })];
    assert.ok(run({ ...alphaChanged(c), entries }).problems.length > 0);
  });
});

describe('check-schema-guard: the platform set', () => {
  it('fails a dist schema with no platform in the roster', () => {
    const { problems } = run({ distPlatforms: [...PLATFORMS, 'gamma'] });
    assert.ok(problems.some((p) => /gamma/.test(p) && /roster|platform/.test(p)));
  });

  it('fails a platform with no dist file, closed', () => {
    const { problems } = run({ distPlatforms: ['alpha'] });
    assert.ok(problems.some((p) => /beta/.test(p) && /no released schema/.test(p)));
  });

  it('passes a platform with no dist file when a whole-schema entry covers it', () => {
    const { problems } = run({
      distPlatforms: ['alpha'],
      entries: [entry({ platform: 'beta' })],
    });
    assert.deepEqual(problems, []);
  });

  it('does not let an entry below the whole schema cover a platform with no dist file', () => {
    const { problems } = run({
      distPlatforms: ['alpha'],
      entries: [entry({ platform: 'beta', covers: '/$defs/step' })],
    });
    assert.ok(problems.some((p) => /beta/.test(p) && /no released schema/.test(p)));
  });
});

describe('check-schema-guard: the failure output', () => {
  const failing = () => run(alphaChanged(withNewStepField()));

  it('puts each difference on one short line and the advice once, with a filled-in entry', () => {
    const result = failing();
    assert.equal(result.problems.length, 1);
    assert.ok(!/\n/.test(result.problems[0]));
    assert.ok(result.problems[0].length < 200);
    const text = result.closing;
    assert.match(text, /"platform": "alpha"/);
    assert.match(text, /"covers": "\/\$defs\/step\/properties\/note"/);
    assert.match(text, /"date": "2026-12-05"/);
    assert.match(text, /parent/);
    assert.match(text, /schemas\/dist/);
    assert.match(text, /whole-schema/);
    assert.match(text, /docs\/guides\/ci\.md/);
  });

  it('prints the advice once however many differences there are', () => {
    const c = withNewStepField();
    c.$defs.step.properties.other = { type: 'string' };
    const result = run(alphaChanged(c));
    assert.equal(result.problems.length, 2);
    assert.equal(result.closing.split('"platform"').length - 1, 1);
  });

  it('has no advice when nothing is uncovered', () => {
    assert.equal(run().closing ?? '', '');
  });

  it('names the exception list path', () => {
    assert.ok(failing().closing.includes(EXCEPTIONS_PATH));
  });
});

describe('check-schema-guard: the committed list', () => {
  it('loads and is well formed', () => {
    const loaded = loadEntries();
    assert.deepEqual(loaded.problems, []);
    assert.ok(Array.isArray(loaded.entries));
  });

  it('carries an "about" string that points to the docs row', () => {
    const raw = JSON.parse(guard.readListText ? guard.readListText() : '{}');
    assert.match(raw.about, /docs\/guides\/ci\.md/);
  });

  it('fails closed when the list file is missing', () => {
    const errors = [];
    const code = guard.main({
      listPath: 'scripts/does-not-exist.json',
      log: () => {},
      error: (m) => errors.push(m),
    });
    assert.equal(code, 1);
    assert.match(errors.join('\n'), /does-not-exist/);
  });

  it('prints one count line per platform, and the closing line only when it passes', () => {
    // The tree's own state decides the exit code (lint holds the tree), so this
    // case reads what is printed for either outcome.
    const lines = [];
    const code = guard.main({ log: (m) => lines.push(m), error: () => {} });
    const counts = lines.filter((l) =>
      /^• \S+: \d+ wording-only \(description or title\), \d+ covered by an entry$/.test(l),
    );
    assert.equal(counts.length, Object.keys(REAL_PLATFORMS).length);
    const closing = lines.filter(
      (l) => l.startsWith('✓ ') && l.includes('a description or a title'),
    );
    assert.equal(closing.length, code === 0 ? 1 : 0);
  });
});

describe('check-schema-guard: a difference next to a covered one is still seen', () => {
  const covering = [entry({ covers: '/$defs/step' })];
  const unplaced = (mutate) => {
    const c = withNewStepField();
    mutate(c);
    return run({ ...alphaChanged(c), entries: covering });
  };

  it('fails a changed $id or $schema beside a covered difference, and passes a changed title', () => {
    for (const key of ['$id', '$schema']) {
      const { problems } = unplaced((c) => {
        c[key] = 'changed';
      });
      assert.ok(
        problems.some((p) => /alpha/.test(p) && p.includes(`/${key}`)),
        key,
      );
    }
    assert.deepEqual(
      unplaced((c) => {
        c.title = 'changed';
      }).problems,
      [],
    );
  });

  it('fails closed on a repeated member of an allOf, anyOf or oneOf the classifier reads as a set', () => {
    for (const keyword of ['allOf', 'anyOf', 'oneOf']) {
      const member = { type: 'string' };
      const released = schema({ [keyword]: [member, { type: 'number' }] });
      const composed = {
        ...released,
        [keyword]: [member, { type: 'number' }, member],
        $defs: withNewStepField().$defs,
      };
      const { problems } = run({
        released,
        composed: { alpha: composed, beta: released },
        entries: covering,
      });
      assert.ok(
        problems.some((p) => /could not be placed/.test(p)),
        keyword,
      );
    }
  });

  it('fails when a description stops being a string', () => {
    for (const value of [{ text: 'x' }, 7, null]) {
      const c = schema();
      c.properties.name.description = value;
      const { problems } = run(alphaChanged(c));
      assert.ok(problems.length > 0, JSON.stringify(value));
    }
  });

  it('names a changed description inside a data value, which is not an annotation', () => {
    const base = (text) =>
      schema({ properties: { name: { type: 'string', default: { description: text } } } });
    const released = base('a');
    const composed = base('b');
    composed.$defs = withNewStepField().$defs;
    const { problems } = run({
      released,
      composed: { alpha: composed, beta: released },
      entries: covering,
    });
    assert.ok(problems.some((p) => /\/properties\/name\/default/.test(p)));
  });

  it('passes when everything that differs is covered', () => {
    const c = withNewStepField();
    c.title = 'changed';
    assert.deepEqual(
      run({ ...alphaChanged(c), entries: [entry({ covers: '' })] }).problems.filter(
        (p) => !/covers no/.test(p),
      ),
      [],
    );
  });
});

describe('check-schema-guard: until_major is bounded', () => {
  it('refuses an until_major that is not the released major plus one', () => {
    for (const until of [5, 99]) {
      const { problems } = run({
        released: schema({ version: '3.1.0' }),
        entries: [entry({ until_major: until })],
      });
      assert.ok(
        problems.some((p) => /until_major/.test(p) && /4/.test(p)),
        String(until),
      );
    }
  });

  it('accepts the released major plus one', () => {
    const { problems } = run({
      released: schema({ version: '3.1.0' }),
      entries: [entry({ until_major: 4 })],
    });
    assert.deepEqual(problems, []);
  });
});

describe('check-schema-guard: the advice for the whole schema', () => {
  it('says a whole-schema entry is the way when a platform has no released schema', () => {
    const { closing } = run({ distPlatforms: ['alpha'] });
    assert.match(closing, /whole-schema entry/);
    assert.ok(!/do not add a whole-schema entry/i.test(closing));
  });

  it('says not to add one for an ordinary pointer', () => {
    const { closing } = run(alphaChanged(withNewStepField()));
    assert.match(closing, /do not add a whole-schema entry/i);
  });
});

describe('check-schema-guard: a difference that is the only one, and unplaced', () => {
  const kinds = {
    'a repeated member': (c) => {
      c.allOf = [{ type: 'object' }, { type: 'object' }];
    },
  };
  const released = () => schema({ allOf: [{ type: 'object' }] });
  const changed = (mutate) => {
    const c = released();
    mutate(c);
    return c;
  };

  for (const [name, mutate] of Object.entries(kinds)) {
    it(`${name}: fails without an entry`, () => {
      const { problems } = run({ released: released(), composed: { alpha: changed(mutate) } });
      assert.ok(problems.some((p) => /alpha/.test(p) && /could not be placed/.test(p)));
    });

    it(`${name}: a plain whole-schema entry covers it and is used, so it is not stale`, () => {
      const { problems } = run({
        released: released(),
        composed: { alpha: changed(mutate) },
        entries: [entry()],
      });
      assert.deepEqual(problems, []);
    });

    it(`${name}: a narrow entry does not cover it, and its staleness is true`, () => {
      const { problems } = run({
        released: released(),
        composed: { alpha: changed(mutate) },
        entries: [entry({ covers: '/$defs/step' })],
      });
      assert.ok(problems.some((p) => /could not be placed/.test(p)));
      assert.ok(problems.some((p) => /covers no current difference/.test(p)));
    });
  }

  it('advises a dated whole-schema entry without until_major', () => {
    const { closing } = run({
      released: released(),
      composed: { alpha: changed(kinds['a repeated member']) },
    });
    assert.match(closing, /whole-schema entry/);
    assert.ok(!/"until_major"/.test(closing));
    assert.ok(!/has no narrower pointer/.test(closing));
  });
});

describe('check-schema-guard: an entry covers what lies under it that no reason places', () => {
  it('a repeated member under a covered pointer does not fail', () => {
    const released = schema({
      $defs: { step: { type: 'object', properties: { id: { oneOf: [{ type: 'string' }] } } } },
    });
    const composed = structuredClone(released);
    composed.$defs.step.properties.id.oneOf = [{ type: 'string' }, { type: 'string' }];
    composed.$defs.step.properties.note = { type: 'string' };
    const { problems } = run({
      released,
      composed: { alpha: composed, beta: released },
      entries: [entry({ covers: '/$defs/step' })],
    });
    assert.deepEqual(problems, []);
  });
});

describe('check-schema-guard: pruneExceptionList with a platform that has no released schema', () => {
  it('prunes by the dist files it finds, treating a missing one as no major yet', () => {
    const root = mkdtempSync(join(tmpdir(), 'docent-guard-'));
    try {
      mkdirSync(join(root, 'schemas', 'dist'), { recursive: true });
      mkdirSync(join(root, 'scripts'), { recursive: true });
      writeFileSync(join(root, 'schemas', 'dist', 'extension.schema.json'), '{"version":"3.0.0"}');
      const seed = entry({ platform: 'desktop-windows', until_major: 1 });
      const list = { about: 'x', entries: [entry({ platform: 'extension', covers: '/a' }), seed] };
      writeFileSync(join(root, guard.EXCEPTIONS_PATH), JSON.stringify(list));
      assert.deepEqual(guard.pruneExceptionList({ root }), { before: 2, after: 1 });
      assert.deepEqual(
        JSON.parse(readFileSync(join(root, guard.EXCEPTIONS_PATH), 'utf8')).entries,
        [seed],
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('still fails on a dist file it cannot read for another reason', () => {
    const root = mkdtempSync(join(tmpdir(), 'docent-guard-'));
    try {
      mkdirSync(join(root, 'schemas', 'dist'), { recursive: true });
      mkdirSync(join(root, 'scripts'), { recursive: true });
      mkdirSync(join(root, 'schemas', 'dist', 'extension.schema.json')); // EISDIR, not ENOENT
      writeFileSync(join(root, guard.EXCEPTIONS_PATH), '{"entries":[]}');
      assert.throws(() => guard.pruneExceptionList({ root }));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('check-schema-guard: a narrow entry above a difference no reason places', () => {
  const stepSchema = () =>
    schema({
      $defs: {
        step: {
          type: 'object',
          properties: { id: { type: 'string', oneOf: [{ type: 'string' }] } },
        },
      },
    });
  const above = [entry({ covers: '/$defs/step' })];
  const kinds = {
    'a repeated member': (c) => {
      c.$defs.step.properties.id.oneOf = [{ type: 'string' }, { type: 'string' }];
    },
  };

  for (const [name, mutate] of Object.entries(kinds)) {
    it(`${name} under it: the entry covers it and is used`, () => {
      const released = stepSchema();
      const composed = stepSchema();
      mutate(composed);
      assert.deepEqual(
        run({ released, composed: { alpha: composed, beta: released }, entries: above }).problems,
        [],
      );
    });
  }

  it('is still stale when nothing under it differs', () => {
    const released = stepSchema();
    const composed = stepSchema();
    composed.properties.other = { type: 'string' };
    const { problems } = run({
      released,
      composed: { alpha: composed, beta: released },
      entries: above,
    });
    assert.ok(problems.some((p) => /covers no current difference/.test(p)));
  });

  it('is still stale when only a description or a title under it differs', () => {
    for (const key of ['description', 'title']) {
      const released = stepSchema();
      const composed = stepSchema();
      composed.$defs.step.properties.id[key] = 'reworded';
      const { problems } = run({
        released,
        composed: { alpha: composed, beta: released },
        entries: above,
      });
      assert.ok(
        problems.some((p) => /covers no current difference/.test(p)),
        key,
      );
    }
  });
});
