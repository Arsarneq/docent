/**
 * classify-schema-change.test.js — Unit tests for the mechanical schema-change
 * classifier that drives auto-versioning. Each test encodes one rule from
 * docs/technical/session-format.md (patch/minor/major) plus the conservative
 * escalate-to-major bias for anything ambiguous.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyChange,
  isWordingOnly,
  reasonPointer,
} from '../../../../scripts/classify-schema-change.js';
import { bumpVersion } from '../../../../scripts/auto-version-schemas.js';

// Minimal realistic schema shaped like the composed platform schemas.
function baseSchema() {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://example/x.schema.json',
    title: 'X',
    version: '1.0.0',
    type: 'object',
    required: ['project', 'recordings'],
    additionalProperties: false,
    properties: {
      project: { $ref: '#/$defs/project' },
    },
    $defs: {
      project: {
        type: 'object',
        required: ['project_id', 'name'],
        additionalProperties: false,
        properties: {
          project_id: { type: 'string' },
          name: { type: 'string' },
          metadata: { type: 'object', description: 'optional' },
        },
      },
      capture_mode: { type: 'string', enum: ['accessibility', 'coordinate'] },
      action_click: {
        properties: { type: { const: 'click' }, x: { type: 'number' } },
        required: ['type', 'x'],
      },
      action: {
        oneOf: [{ $ref: '#/$defs/action_click' }],
      },
    },
  };
}

describe('classifyChange: none', () => {
  it('identical schemas → none', () => {
    assert.equal(classifyChange(baseSchema(), baseSchema()).level, 'none');
  });

  it('ignores a changed root version → none', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.version = '9.9.9';
    assert.equal(classifyChange(a, b).level, 'none');
  });
});

describe('classifyChange: patch (wording-only)', () => {
  it('changed description on a def → patch', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.project.properties.metadata.description = 'clarified wording';
    assert.equal(classifyChange(a, b).level, 'patch');
  });

  it('added description where none existed → patch', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.capture_mode.description = 'now documented';
    assert.equal(classifyChange(a, b).level, 'patch');
  });
});

describe('classifyChange: x- annotations', () => {
  // `x-` keys are contract annotations the tooling reads (e.g.
  // `x-value-derived`). Introducing a KNOWN annotation documents existing
  // behaviour (patch — the add-is-documentation property is verified by
  // drift guards, per annotation kind); introducing an unknown kind, or
  // changing/removing any annotation, rewrites what the contract says, which
  // the classifier escalates (major, never-under-report). The def under
  // annotation exists in BOTH schemas — a wholly new def short-circuits
  // earlier as definition-added and never reaches the interception.

  it('known annotation added with value true → patch', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.action_click['x-value-derived'] = true;
    assert.equal(classifyChange(a, b).level, 'patch');
  });

  it('known annotation added with value false → patch', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.action_click['x-value-derived'] = false;
    assert.equal(classifyChange(a, b).level, 'patch');
  });

  it('unknown annotation kind added → major (never-under-report)', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.action_click['x-replay-critical'] = true;
    assert.equal(classifyChange(a, b).level, 'major');
  });

  it('annotation changed true → false → major', () => {
    const a = baseSchema();
    const b = baseSchema();
    a.$defs.action_click['x-value-derived'] = true;
    b.$defs.action_click['x-value-derived'] = false;
    assert.equal(classifyChange(a, b).level, 'major');
  });

  it('annotation changed false → true → major', () => {
    const a = baseSchema();
    const b = baseSchema();
    a.$defs.action_click['x-value-derived'] = false;
    b.$defs.action_click['x-value-derived'] = true;
    assert.equal(classifyChange(a, b).level, 'major');
  });

  it('annotation removed → major', () => {
    const a = baseSchema();
    const b = baseSchema();
    a.$defs.action_click['x-value-derived'] = true;
    assert.equal(classifyChange(a, b).level, 'major');
  });

  it('object-valued annotation change does not re-enter the walk → major, once', () => {
    const a = baseSchema();
    const b = baseSchema();
    a.$defs.action_click['x-meta'] = { nested: { deep: 1 } };
    b.$defs.action_click['x-meta'] = { nested: { deep: 2 } };
    const result = classifyChange(a, b);
    assert.equal(result.level, 'major');
    assert.equal(
      result.reasons.filter((r) => r.message.includes('x-meta')).length,
      1,
      'the annotation is classified once, not recursed into',
    );
  });
});

describe('classifyChange: minor', () => {
  it('new OPTIONAL property → minor', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.project.properties.note = { type: 'string' };
    assert.equal(classifyChange(a, b).level, 'minor');
  });

  it('new enum value → minor', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.capture_mode.enum = ['accessibility', 'coordinate', 'hybrid'];
    assert.equal(classifyChange(a, b).level, 'minor');
  });

  it('new action type (oneOf branch) → minor', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.action_scroll = { properties: { type: { const: 'scroll' } }, required: ['type'] };
    b.$defs.action.oneOf = [...b.$defs.action.oneOf, { $ref: '#/$defs/action_scroll' }];
    assert.equal(classifyChange(a, b).level, 'minor');
  });

  it('type widened (string → [string, null]) → minor', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.project.properties.name = { type: ['string', 'null'] };
    assert.equal(classifyChange(a, b).level, 'minor');
  });

  it('additionalProperties false → true → minor', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.project.additionalProperties = true;
    assert.equal(classifyChange(a, b).level, 'minor');
  });
});

describe('classifyChange: major', () => {
  it('new REQUIRED property → major', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.project.properties.owner = { type: 'string' };
    b.$defs.project.required = ['project_id', 'name', 'owner'];
    assert.equal(classifyChange(a, b).level, 'major');
  });

  it('removed property → major', () => {
    const a = baseSchema();
    const b = baseSchema();
    delete b.$defs.project.properties.metadata;
    assert.equal(classifyChange(a, b).level, 'major');
  });

  it('field newly required (existing optional) → major', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.project.required = ['project_id', 'name', 'metadata'];
    assert.equal(classifyChange(a, b).level, 'major');
  });

  it('field no longer required → major', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.project.required = ['project_id'];
    assert.equal(classifyChange(a, b).level, 'major');
  });

  it('removed enum value → major', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.capture_mode.enum = ['accessibility'];
    assert.equal(classifyChange(a, b).level, 'major');
  });

  it('changed type → major', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.action_click.properties.x = { type: 'string' };
    assert.equal(classifyChange(a, b).level, 'major');
  });

  it('changed const → major', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.action_click.properties.type = { const: 'tap' };
    assert.equal(classifyChange(a, b).level, 'major');
  });

  it('removed action type (oneOf branch) → major', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.action.oneOf = [];
    assert.equal(classifyChange(a, b).level, 'major');
  });

  it('tightened constraint (added pattern) → major', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.project.properties.project_id = { type: 'string', pattern: '^x' };
    assert.equal(classifyChange(a, b).level, 'major');
  });

  it('additionalProperties true → false → major', () => {
    const a = baseSchema();
    a.$defs.project.additionalProperties = true;
    const b = baseSchema();
    b.$defs.project.additionalProperties = false;
    assert.equal(classifyChange(a, b).level, 'major');
  });
});

describe('classifyChange: highest level wins across mixed changes', () => {
  it('a description tweak + a removed field → major', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.project.properties.metadata.description = 'tweaked';
    delete b.$defs.project.properties.name;
    b.$defs.project.required = ['project_id'];
    assert.equal(classifyChange(a, b).level, 'major');
  });

  it('a description tweak + a new optional field → minor', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.capture_mode.description = 'tweaked';
    b.$defs.project.properties.note = { type: 'string' };
    assert.equal(classifyChange(a, b).level, 'minor');
  });

  it('reasons array records each detected change', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.project.properties.note = { type: 'string' };
    const { reasons } = classifyChange(a, b);
    assert.ok(reasons.some((r) => r.message.includes('note')));
  });
});

describe('bumpVersion', () => {
  it('applies each level correctly', () => {
    assert.equal(bumpVersion('1.2.3', 'major'), '2.0.0');
    assert.equal(bumpVersion('1.2.3', 'minor'), '1.3.0');
    assert.equal(bumpVersion('1.2.3', 'patch'), '1.2.4');
    assert.equal(bumpVersion('1.2.3', 'none'), '1.2.3');
  });

  it('throws on invalid semver', () => {
    assert.throws(() => bumpVersion('1.2', 'patch'));
  });
});

// Regression: introducing a constraint KEYWORD (enum / oneOf / anyOf / allOf)
// on an existing node previously fell through the empty-set diff and read as
// value/branch "additions" (minor) — a tightening shipped as a minor bump,
// violating the never-under-report charter. Found in the review that aligned
// the version-bump rules between this classifier and
// docs/technical/session-format.md (no tracked issue; surfaced in that PR).
describe('classifyChange: constraint-keyword introduction escalates to major', () => {
  it('regression_noissue_enum_introduced_on_unconstrained_field_is_major', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.project.properties.name = { type: 'string', enum: ['a', 'b'] };
    const { level, reasons } = classifyChange(a, b);
    assert.equal(level, 'major');
    assert.ok(reasons.some((r) => r.level === 'major' && r.message.includes('enum introduced')));
  });

  it('regression_noissue_anyOf_introduced_on_existing_node_is_major', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.project.anyOf = [{ required: ['metadata'] }, { required: ['name'] }];
    assert.equal(classifyChange(a, b).level, 'major');
  });

  it('regression_noissue_oneOf_introduced_on_existing_node_is_major', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.capture_mode.oneOf = [{ const: 'accessibility' }, { const: 'coordinate' }];
    assert.equal(classifyChange(a, b).level, 'major');
  });

  it('regression_noissue_allOf_introduced_on_existing_node_is_major', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.project.allOf = [{ required: ['name'] }];
    assert.equal(classifyChange(a, b).level, 'major');
  });

  // Regression: a `properties` map introduced on an existing open object starts
  // constraining per-key values that were previously open; reading it as an
  // addition would ship that tightening as a minor bump. Surfaced in the same
  // review as the constraint keywords above (no tracked issue).
  it('regression_noissue_properties_introduced_on_existing_open_object_is_major', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.project.properties.metadata = {
      type: 'object',
      properties: { jira: { type: 'string' } },
    };
    const { level, reasons } = classifyChange(a, b);
    assert.equal(level, 'major');
    assert.ok(
      reasons.some((r) => r.level === 'major' && r.message.includes('properties introduced')),
    );
  });

  it('a NEW optional property carrying its own enum stays minor', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.project.properties.note = { type: 'string', enum: ['a', 'b'] };
    assert.equal(classifyChange(a, b).level, 'minor');
  });

  it('enum value added to an EXISTING enum stays minor', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.capture_mode.enum = ['accessibility', 'coordinate', 'hybrid'];
    assert.equal(classifyChange(a, b).level, 'minor');
  });
});

describe('reason helpers read by the schema-change guard', () => {
  it('names the pointer a reason is about, "" for the whole schema', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.project.properties.extra = { type: 'string' };
    const { reasons } = classifyChange(a, b);
    assert.deepEqual(reasons.map(reasonPointer), ['/$defs/project/properties/extra']);
    assert.equal(reasonPointer({ message: '(root): shape changed' }), '');
  });

  it('tells a description change from any other patch or change', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.project.properties.metadata.description = 'reworded';
    assert.deepEqual(classifyChange(a, b).reasons.map(isWordingOnly), [true]);
    assert.equal(isWordingOnly({ level: 'patch', message: '(root)/x: annotation added' }), false);
    assert.equal(
      isWordingOnly({ level: 'minor', message: '(root)/x: new optional property' }),
      false,
    );
  });
});

describe('reason pointers are escaped per RFC 6901', () => {
  it('writes a slash as ~1 and a tilde as ~0, and carries the path on the reason', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.project.properties['x/y'] = { type: 'string' };
    b.$defs.project.properties['p~q'] = { type: 'string' };
    const { reasons } = classifyChange(a, b);
    assert.deepEqual(reasons.map(reasonPointer), [
      '/$defs/project/properties/x~1y',
      '/$defs/project/properties/p~0q',
    ]);
  });

  it('reads the pointer from the reason, so a name holding ": " does not cut it short', () => {
    const a = baseSchema();
    const b = baseSchema();
    b.$defs.project.properties['a: b'] = { type: 'string' };
    const { reasons } = classifyChange(a, b);
    assert.deepEqual(reasons.map(reasonPointer), ['/$defs/project/properties/a: b']);
  });
});

describe('classifyChange: identity keys', () => {
  const changed = (mutate) => {
    const a = baseSchema();
    const b = baseSchema();
    mutate(b);
    return classifyChange(a, b);
  };

  it('a changed, added or removed title at any depth → patch, with a reason and pointer', () => {
    const root = changed((b) => {
      b.title = 'Renamed';
    });
    assert.equal(root.level, 'patch');
    assert.deepEqual(root.reasons.map(reasonPointer), ['/title']);
    assert.ok(isWordingOnly(root.reasons[0]));
    const nested = changed((b) => {
      b.$defs.project.title = 'Project';
    });
    assert.equal(nested.level, 'patch');
    assert.deepEqual(nested.reasons.map(reasonPointer), ['/$defs/project/title']);
    const removed = changed((b) => {
      delete b.title;
    });
    assert.equal(removed.level, 'patch');
  });

  it('a changed, added or removed $schema → major, "dialect changed"', () => {
    for (const mutate of [
      (b) => {
        b.$schema = 'https://json-schema.org/draft/2019-09/schema';
      },
      (b) => {
        delete b.$schema;
      },
    ]) {
      const { level, reasons } = changed(mutate);
      assert.equal(level, 'major');
      assert.match(reasons[0].message, /dialect changed/);
      assert.deepEqual(reasons.map(reasonPointer), ['/$schema']);
    }
    const a = baseSchema();
    delete a.$schema;
    assert.equal(classifyChange(a, baseSchema()).level, 'major');
  });

  it('a changed $id → major, which the classifier cannot judge', () => {
    const { level, reasons } = changed((b) => {
      b.$id = 'https://example/other.json';
    });
    assert.equal(level, 'major');
    assert.deepEqual(reasons.map(reasonPointer), ['/$id']);
  });

  it('a property or definition named title or version is classified as any other', () => {
    const added = changed((b) => {
      b.$defs.project.properties.title = { type: 'string' };
      b.$defs.project.properties.version = { type: 'string' };
    });
    assert.equal(added.level, 'minor');
    assert.deepEqual(added.reasons.map(reasonPointer), [
      '/$defs/project/properties/title',
      '/$defs/project/properties/version',
    ]);
    const narrowed = changed((b) => {
      b.$defs.project.properties.metadata = { type: 'object' };
      b.$defs.title = { type: 'string' };
    });
    assert.equal(narrowed.level, 'minor');
    const a = baseSchema();
    a.$defs.version = { type: 'string' };
    const b = baseSchema();
    b.$defs.version = { type: 'integer' };
    assert.equal(classifyChange(a, b).level, 'major');
  });
});

describe('classifyChange: a wording key is wording only where it is a keyword of a schema', () => {
  const withMap = (map, name, schema) => {
    const s = baseSchema();
    s.$defs.project[map] = { [name]: schema };
    return s;
  };

  it('a name in a schema map is a name: changing its schema is major', () => {
    for (const map of ['patternProperties', 'definitions', 'dependentSchemas']) {
      for (const name of ['title', 'description', 'version']) {
        const { level, reasons } = classifyChange(
          withMap(map, name, { type: 'string' }),
          withMap(map, name, { type: 'number' }),
        );
        assert.equal(level, 'major', `${map}.${name}`);
        assert.ok(!reasons.some(isWordingOnly), `${map}.${name}`);
      }
    }
  });

  it('a key in data is compared as a value: major, never wording', () => {
    for (const keyword of ['default', 'examples', 'const']) {
      for (const name of ['title', 'description', 'version']) {
        const make = (v) => {
          const s = baseSchema();
          s.$defs.project.properties.metadata[keyword] =
            keyword === 'examples' ? [{ [name]: v }] : { [name]: v };
          return s;
        };
        const { level, reasons } = classifyChange(make('a'), make('b'));
        assert.equal(level, 'major', `${keyword}.${name}`);
        assert.ok(!reasons.some(isWordingOnly), `${keyword}.${name}`);
      }
    }
  });

  it('a title or description that is not a string on both sides is major', () => {
    for (const key of ['title', 'description']) {
      for (const [from, to] of [
        [{ a: 1 }, { a: 2 }],
        ['text', { a: 1 }],
        [undefined, 7],
        [3, undefined],
      ]) {
        const a = baseSchema();
        const b = baseSchema();
        if (from !== undefined) a.$defs.project[key] = from;
        if (to !== undefined) b.$defs.project[key] = to;
        const { level, reasons } = classifyChange(a, b);
        assert.equal(level, 'major', `${key} ${JSON.stringify(from)} → ${JSON.stringify(to)}`);
        assert.ok(!reasons.some(isWordingOnly));
      }
    }
  });

  it('a wording keyword of a schema inside items or a nested schema is still wording', () => {
    const a = baseSchema();
    const b = baseSchema();
    a.$defs.project.properties.metadata.items = { type: 'string', title: 'A' };
    b.$defs.project.properties.metadata.items = { type: 'string', title: 'B' };
    const { level, reasons } = classifyChange(a, b);
    assert.equal(level, 'patch');
    assert.deepEqual(reasons.map(reasonPointer), [
      '/$defs/project/properties/metadata/items/title',
    ]);
  });
});

describe('classifyChange: version is ignored at the root only', () => {
  it('a changed version below the root is a change', () => {
    const cases = {
      'a keyword of a definition': (s, v) => {
        s.$defs.project.version = v;
      },
      'a key in a default': (s, v) => {
        s.$defs.project.properties.metadata.default = { version: v };
      },
      'a name in patternProperties': (s, v) => {
        s.$defs.project.patternProperties = { version: { type: v } };
      },
    };
    for (const [name, put] of Object.entries(cases)) {
      const a = baseSchema();
      const b = baseSchema();
      put(a, name.includes('pattern') ? 'string' : 1);
      put(b, name.includes('pattern') ? 'number' : 2);
      assert.notEqual(classifyChange(a, b).level, 'none', name);
    }
  });

  it('a changed root version stays none', () => {
    const b = baseSchema();
    b.version = '9.9.9';
    assert.equal(classifyChange(baseSchema(), b).level, 'none');
  });
});

describe('classifyChange: the named schema maps beside properties and $defs', () => {
  const MAPS = ['patternProperties', 'definitions', 'dependentSchemas'];
  const put = (map, value) => {
    const s = baseSchema();
    if (value !== undefined) s.$defs.project[map] = value;
    return s;
  };
  const entry = (extra = {}) => ({
    type: 'object',
    properties: { a: { type: 'string' } },
    ...extra,
  });

  it('a new optional property inside a named entry is minor, at the finer pointer', () => {
    for (const map of MAPS) {
      const b = entry();
      b.properties.extra = { type: 'string' };
      const { level, reasons } = classifyChange(put(map, { n: entry() }), put(map, { n: b }));
      assert.equal(level, 'minor', map);
      assert.deepEqual(reasons.map(reasonPointer), [`/$defs/project/${map}/n/properties/extra`]);
    }
  });

  it('a description inside a named entry is patch', () => {
    for (const map of MAPS) {
      const { level, reasons } = classifyChange(
        put(map, { n: { type: 'string', description: 'a' } }),
        put(map, { n: { type: 'string', description: 'b' } }),
      );
      assert.equal(level, 'patch', map);
      assert.deepEqual(reasons.map(reasonPointer), [`/$defs/project/${map}/n/description`]);
    }
  });

  it('a name added is major, at the name', () => {
    for (const map of MAPS) {
      const { level, reasons } = classifyChange(
        put(map, { n: entry() }),
        put(map, { n: entry(), m: entry() }),
      );
      assert.equal(level, 'major', map);
      assert.deepEqual(reasons.map(reasonPointer), [`/$defs/project/${map}/m`]);
      assert.match(reasons[0].message, /added/);
    }
  });

  it('a name removed is major, at the name', () => {
    for (const map of MAPS) {
      const { level, reasons } = classifyChange(
        put(map, { n: entry(), m: entry() }),
        put(map, { n: entry() }),
      );
      assert.equal(level, 'major', map);
      assert.deepEqual(reasons.map(reasonPointer), [`/$defs/project/${map}/m`]);
      assert.match(reasons[0].message, /removed/);
    }
  });

  it('a map introduced or removed whole is major', () => {
    for (const map of MAPS) {
      assert.equal(
        classifyChange(put(map, undefined), put(map, { n: entry() })).level,
        'major',
        map,
      );
      assert.equal(
        classifyChange(put(map, { n: entry() }), put(map, undefined)).level,
        'major',
        map,
      );
    }
  });

  it('a map that is not an object on either side is major, never skipped', () => {
    for (const map of MAPS) {
      for (const [from, to] of [
        [{ n: entry() }, 'x'],
        ['x', { n: entry() }],
        ['x', 'y'],
        [[1], { n: entry() }],
      ]) {
        const { level, reasons } = classifyChange(put(map, from), put(map, to));
        assert.equal(level, 'major', `${map} ${JSON.stringify(from)} → ${JSON.stringify(to)}`);
        assert.ok(reasons.length > 0);
      }
    }
  });

  it('names that are themselves keywords are names: no throw, a change is major', () => {
    for (const map of MAPS) {
      for (const name of ['type', 'enum', 'required', 'oneOf']) {
        const from = put(map, { [name]: { type: 'string' } });
        const to = put(map, { [name]: { type: 'number' } });
        const { level, reasons } = classifyChange(from, to);
        assert.equal(level, 'major', `${map}.${name}`);
        assert.deepEqual(reasons.map(reasonPointer), [`/$defs/project/${map}/${name}/type`]);
        assert.equal(
          classifyChange(put(map, {}), put(map, { [name]: { type: 'string' } })).level,
          'major',
        );
      }
    }
  });
});

// A `dependentRequired` entry is minor only between optional fields the same
// change adds to an object that accepted no undeclared key (SF-2): no file the
// earlier schema accepted holds any of them there. The pairing of
// `text_truncated` and `text_original_length` on `element` is such an entry
// (https://github.com/Arsarneq/docent/pull/1059). Every other entry is major.
describe('classifyChange: dependentRequired', () => {
  function withFields(schema, names) {
    for (const name of names) schema.$defs.project.properties[name] = { type: 'boolean' };
    return schema;
  }

  it('an entry between optional fields added in the same change to a closed object → minor', () => {
    const a = baseSchema();
    const b = withFields(baseSchema(), ['cut', 'cut_length']);
    b.$defs.project.dependentRequired = { cut: ['cut_length'], cut_length: ['cut'] };
    const { level, reasons } = classifyChange(a, b);
    assert.equal(level, 'minor');
    assert.deepEqual(
      reasons.filter((r) => r.path.includes('dependentRequired')).map((r) => [r.level, r.path]),
      [
        ['minor', '(root)/$defs/project/dependentRequired/cut'],
        ['minor', '(root)/$defs/project/dependentRequired/cut_length'],
      ],
    );
  });

  it('an entry added to an existing dependentRequired, naming only fields added with it → minor', () => {
    const a = withFields(baseSchema(), ['cut', 'cut_length']);
    a.$defs.project.dependentRequired = { cut: ['cut_length'] };
    const b = withFields(structuredClone(a), ['mark', 'mark_length']);
    b.$defs.project.dependentRequired.mark = ['mark_length'];
    assert.equal(classifyChange(a, b).level, 'minor');
  });

  it('an entry whose own field existed before → major', () => {
    const a = baseSchema();
    const b = withFields(baseSchema(), ['cut_length']);
    b.$defs.project.dependentRequired = { metadata: ['cut_length'] };
    const { level, reasons } = classifyChange(a, b);
    assert.equal(level, 'major');
    assert.ok(reasons.some((r) => r.level === 'major' && r.message.includes('constraint added')));
  });

  it('an entry that asks for a field that existed before → major', () => {
    const a = baseSchema();
    const b = withFields(baseSchema(), ['cut']);
    b.$defs.project.dependentRequired = { cut: ['metadata'] };
    assert.equal(classifyChange(a, b).level, 'major');
  });

  it('an entry naming a field the object does not declare → major', () => {
    const a = baseSchema();
    const b = withFields(baseSchema(), ['cut']);
    b.$defs.project.dependentRequired = { cut: ['undeclared'] };
    assert.equal(classifyChange(a, b).level, 'major');
    const c = withFields(baseSchema(), ['cut_length']);
    c.$defs.project.dependentRequired = { undeclared: ['cut_length'] };
    assert.equal(classifyChange(a, c).level, 'major');
  });

  it('on an object that accepted undeclared keys → major', () => {
    // An undeclared key is one a file the earlier schema accepted may hold.
    const entry = { cut: ['cut_length'], cut_length: ['cut'] };
    const open = (schema) => {
      const click = schema.$defs.action_click;
      click.properties.cut = { type: 'boolean' };
      click.properties.cut_length = { type: 'integer' };
      return click;
    };
    const a = baseSchema();
    const b = baseSchema();
    open(b).dependentRequired = entry;
    assert.equal(classifyChange(a, b).level, 'major');

    for (const admit of [
      { additionalProperties: true },
      { additionalProperties: { type: 'boolean' } },
      { additionalProperties: false, patternProperties: { '^c': {} } },
    ]) {
      const c = baseSchema();
      Object.assign(c.$defs.project, admit);
      const d = withFields(structuredClone(c), ['cut', 'cut_length']);
      d.$defs.project.dependentRequired = entry;
      assert.equal(classifyChange(c, d).level, 'major', JSON.stringify(admit));
    }
  });

  it('on an object with no properties map of its own → major', () => {
    const a = baseSchema();
    a.$defs.bare = { type: 'object', additionalProperties: false };
    const b = structuredClone(a);
    b.$defs.bare.dependentRequired = { cut: ['cut_length'] };
    assert.equal(classifyChange(a, b).level, 'major');
  });

  it('an entry removed, or its list changed → major', () => {
    const a = withFields(baseSchema(), ['cut', 'cut_length', 'mark']);
    a.$defs.project.dependentRequired = { cut: ['cut_length'], cut_length: ['cut'] };
    const removed = structuredClone(a);
    delete removed.$defs.project.dependentRequired.cut_length;
    assert.equal(classifyChange(a, removed).level, 'major');
    const whole = structuredClone(a);
    delete whole.$defs.project.dependentRequired;
    assert.equal(classifyChange(a, whole).level, 'major');
    const grown = structuredClone(a);
    grown.$defs.project.dependentRequired.cut = ['cut_length', 'mark'];
    assert.equal(classifyChange(a, grown).level, 'major');
  });

  it('a value that is no map of field lists → major', () => {
    const a = baseSchema();
    for (const value of [['cut'], 'cut', { cut: 'cut_length' }, { cut: [1] }]) {
      const b = withFields(baseSchema(), ['cut', 'cut_length']);
      b.$defs.project.dependentRequired = value;
      assert.equal(classifyChange(a, b).level, 'major', JSON.stringify(value));
    }
  });

  it('the fields of the rule added as required → major', () => {
    const a = baseSchema();
    const b = withFields(baseSchema(), ['cut', 'cut_length']);
    b.$defs.project.required = ['project_id', 'name', 'cut'];
    b.$defs.project.dependentRequired = { cut: ['cut_length'] };
    assert.equal(classifyChange(a, b).level, 'major');
  });
});
