/**
 * sufficiency-lint.test.js — replay-sufficiency baseline lock over the corpus.
 *
 * Runs the sufficiency lint (scripts/sufficiency-lint.js — the static
 * predicates of docs/requirements/replay-sufficiency.md, Falsifiability item 1) over the
 * lint's standing corpus — every frozen fixture under tests/fixtures/ plus
 * the scripted-truth corpus's committed truth files under corpus/sessions/ —
 * and asserts the findings equal the committed baseline EXACTLY, in both
 * directions:
 *
 *   - a NEW finding means a predicate or corpus file changed — decide
 *     intentionally, don't silence;
 *   - a VANISHED finding means the baseline is stale (a known gap closed or a
 *     rule was weakened) — regenerate the baseline deliberately, with the
 *     regenerate command SL-5 states in docs/verification/sufficiency-lint.md.
 *
 * Discovery and serialization come FROM the lint (collectFiles/toBaseline),
 * so the walk, filters, sorting, and entry format cannot diverge from what
 * the CLI's --write-baseline produces. The two-root input set itself is
 * stated separately here and in the `sufficiency:check` npm script — both
 * execute, so a divergence between them is not prevented up front; it fails
 * the baseline lock at whichever entry point runs.
 * Validity of every corpus member is asserted by the same pass: lintFile
 * throws on schema-invalid input or an unknown platform stamp.
 *
 * The frozen fixtures are HISTORICAL exports, so this lock guards the rules and
 * the corpus's documented truth — not current capture output. Recordings
 * produced by current code join the corpus with the scripted-truth work, and
 * flow through this same lint unchanged.
 *
 * Also pins each predicate individually on minimal hand-built actions so a
 * predicate that silently stops firing (or fires on legal absence) is caught
 * without depending on what the corpus happens to contain.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  lintFile,
  lintRecordingFile,
  collectFiles,
  toBaseline,
  diffBaselines,
  valueDerivedStrategies,
  assertGapPredicatesCurrent,
  PREDICATES,
  RECORDING_PREDICATES,
} from '../../../../scripts/sufficiency-lint.js';
import { PLATFORMS } from '../../../../scripts/build-schemas.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const FIXTURES_DIR = resolve(__dirname, '../fixtures');
// The scripted-truth corpus's committed truth files are lint corpus members
// too (their gap/fail findings live in the same baseline). Deliberately
// corpus/sessions — never corpus/ — so the gitignored corpus/out/ produced
// envelopes can never leak into the lock after a local produce run.
const CORPUS_SESSIONS_DIR = resolve(__dirname, '../../../../corpus/sessions');
const BASELINE_PATH = join(FIXTURES_DIR, 'sufficiency-baseline.json');

describe('Sufficiency lint: corpus baseline lock', () => {
  it('findings over the frozen corpus equal the committed baseline exactly', () => {
    const expected = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));
    const results = new Map();
    for (const file of collectFiles([FIXTURES_DIR, CORPUS_SESSIONS_DIR])) {
      results.set(file, lintFile(file)); // throws on invalid input
    }
    const diff = diffBaselines(expected, toBaseline(results));
    assert.deepEqual(
      diff,
      [],
      `sufficiency baseline mismatch — decide intentionally, never silence:\n${diff.join('\n')}`,
    );
  });
});

// ─── SL-3: every gap predicate carries a schema probe ────────────────────────

describe('Sufficiency lint: gap predicates carry a schema probe (SL-3)', () => {
  // The platforms the lint composes a contract for, taken from the schema
  // composition map the lint itself reads (SL-1), so a future leaf is covered
  // here without editing this suite.
  const PLATFORMS_UNDER_TEST = Object.keys(PLATFORMS);

  it('a gap predicate with no schema probe halts the lint', () => {
    // The rule's other half: without this, a gap predicate authored without a
    // probe was skipped in silence, and its promised gap→fail flip became a
    // memory exercise — exactly what SL-3 forbids.
    assert.throws(
      () =>
        assertGapPredicatesCurrent('extension', [
          { id: 'synthetic-probeless', class: 'gap', title: 'no probe' },
        ]),
      /synthetic-probeless/,
    );
  });

  it('a probed gap predicate whose probe does not match passes', () => {
    assert.doesNotThrow(() =>
      assertGapPredicatesCurrent('extension', [
        { id: 'synthetic-probed', class: 'gap', title: 'probed', obsoleteProbe: () => null },
      ]),
    );
  });

  it('a probed gap predicate whose probe matches is the obsolete-flip refusal', () => {
    assert.throws(
      () =>
        assertGapPredicatesCurrent('extension', [
          {
            id: 'synthetic-obsolete',
            class: 'gap',
            title: 'probed',
            obsoleteProbe: () => '$.properties.viewport',
          },
        ]),
      /synthetic-obsolete.*obsolete for extension/s,
    );
  });

  it('fail-class predicates are outside the rule — they need no probe', () => {
    assert.doesNotThrow(() =>
      assertGapPredicatesCurrent('extension', [
        { id: 'synthetic-fail', class: 'fail', title: 'no probe needed' },
      ]),
    );
  });

  it('the shipped catalogue satisfies the rule on every platform it lints', () => {
    assert.ok(PLATFORMS_UNDER_TEST.length > 0, 'the composition map named no platform to lint');
    for (const platform of PLATFORMS_UNDER_TEST) {
      assert.doesNotThrow(
        () => assertGapPredicatesCurrent(platform, [...PREDICATES, ...RECORDING_PREDICATES]),
        `catalogue refused for ${platform}`,
      );
    }
  });
});

// ─── Per-predicate pins on minimal documents ─────────────────────────────────

function doc(platform, actions) {
  return {
    docent_format: { platform, schema_version: '0.0.0' },
    recordings: [{ steps: [{ actions }] }],
  };
}

const el = (extra = {}) => ({
  tag: 'button',
  id: null,
  name: null,
  role: null,
  type: null,
  text: null,
  selector: 'x',
  ...extra,
});

function ids(findings) {
  return findings.map((f) => `${f.class}:${f.id}`).sort();
}

describe('Sufficiency lint: predicate pins', () => {
  it('element-locators fires on a locator-less element and passes with one', () => {
    const base = { type: 'click', x: 1, y: 2, context_id: 1, capture_mode: 'dom' };
    const bad = lintRecordingFile(doc('extension', [{ ...base, element: el() }]));
    assert.ok(ids(bad).includes('fail:element-locators'));
    const good = lintRecordingFile(
      doc('extension', [
        { ...base, element: el({ locators: [{ strategy: 'css', value: '#a' }] }) },
      ]),
    );
    assert.ok(!ids(good).includes('fail:element-locators'));
  });

  // Regression: #237 — a conversion mode is written only beside the open
  // status of the input method it was read from.
  // https://github.com/Arsarneq/docent/issues/237
  it('regression_237_key_input_method_pair_fires_on_a_conversion_mode_without_the_open_status', () => {
    const key = { type: 'key', key: 'Enter', context_id: 1, capture_mode: 'accessibility' };
    const lint = (extra) =>
      ids(lintRecordingFile(doc('desktop-windows', [{ ...key, element: el(), ...extra }])));
    assert.ok(lint({ input_method_conversion_mode: 9 }).includes('fail:key-input-method-pair'));
    assert.ok(
      !lint({ input_method_open: true, input_method_conversion_mode: 9 }).includes(
        'fail:key-input-method-pair',
      ),
    );
    assert.ok(!lint({ input_method_open: false }).includes('fail:key-input-method-pair'));
    assert.ok(!lint({}).includes('fail:key-input-method-pair'));
  });

  it('locator-pair-invariants fires on a NUMERIC index without count, not on the legal null', () => {
    const base = { type: 'click', x: 1, y: 2, context_id: 1, capture_mode: 'dom' };
    const orphanNumeric = lintRecordingFile(
      doc('extension', [
        {
          ...base,
          element: el({ locators: [{ strategy: 'css', value: '#a', match_index: 0 }] }),
        },
      ]),
    );
    assert.ok(ids(orphanNumeric).includes('fail:locator-pair-invariants'));
    // match_index: null WITHOUT match_count is the only expressible encoding
    // of "measured, matched zero elements" (match_count has minimum 1) —
    // legal and honest, never a finding.
    const legalNull = lintRecordingFile(
      doc('extension', [
        {
          ...base,
          element: el({ locators: [{ strategy: 'css', value: '#a', match_index: null }] }),
        },
      ]),
    );
    assert.ok(!ids(legalNull).includes('fail:locator-pair-invariants'));
    const outOfRange = lintRecordingFile(
      doc('extension', [
        {
          ...base,
          element: el({
            locators: [{ strategy: 'css', value: '#a', match_count: 1, match_index: 1 }],
          }),
        },
      ]),
    );
    assert.ok(ids(outOfRange).includes('fail:locator-pair-invariants'));
  });

  it('coordinate-geometry requires window_rect on desktop coordinate points', () => {
    const base = {
      type: 'click',
      x: 1,
      y: 2,
      context_id: 1,
      capture_mode: 'coordinate',
      element: el(),
    };
    const bad = lintRecordingFile(doc('desktop-windows', [{ ...base, window_rect: null }]));
    assert.ok(ids(bad).includes('fail:coordinate-geometry'));
    const good = lintRecordingFile(
      doc('desktop-windows', [{ ...base, window_rect: { x: 0, y: 0, width: 10, height: 10 } }]),
    );
    assert.ok(!ids(good).includes('fail:coordinate-geometry'));
  });

  it('coordinate-no-identity-claims fires on locators AND on any identity fact', () => {
    const mk = (elExtra) => ({
      type: 'click',
      x: 1,
      y: 2,
      context_id: 1,
      capture_mode: 'coordinate',
      window_rect: { x: 0, y: 0, width: 10, height: 10 },
      element: el(elExtra),
    });
    const withLocators = lintRecordingFile(
      doc('desktop-windows', [mk({ locators: [{ strategy: 'class_name', value: 'X' }] })]),
    );
    assert.ok(ids(withLocators).includes('fail:coordinate-no-identity-claims'));
    // The full identity-claim set mirrors the desktop capture's
    // strip_identity_claims: provider facts count too, not just locators.
    for (const fact of [
      { position_in_set: 1 },
      { size_of_set: 2 },
      { level: 1 },
      { framework_id: 'Win32' },
      { language: 'da-DK' },
      { described_after_ms: 0 },
    ]) {
      const withFact = lintRecordingFile(doc('desktop-windows', [mk(fact)]));
      assert.ok(
        ids(withFact).includes('fail:coordinate-no-identity-claims'),
        `expected identity-claim finding for ${Object.keys(fact)[0]}`,
      );
    }
  });

  // An emptied field is a fact the file states: a `type` whose value is the
  // empty string. Only a `type` with no value at all says nothing.
  it('type-value-present admits an empty value and fires on a missing one', () => {
    const base = { type: 'type', context_id: 1, capture_mode: 'dom' };
    const emptied = lintRecordingFile(doc('extension', [{ ...base, value: '', element: el() }]));
    assert.ok(!ids(emptied).some((id) => id.startsWith('fail:type-value')));
    const missing = lintRecordingFile(doc('extension', [{ ...base, element: el() }]));
    assert.ok(ids(missing).includes('fail:type-value-present'));
    const notText = lintRecordingFile(doc('extension', [{ ...base, value: 3, element: el() }]));
    assert.ok(ids(notText).includes('fail:type-value-present'));
    const redacted = lintRecordingFile(
      doc('extension', [{ ...base, value: '', element: el({ redacted: true, text: null }) }]),
    );
    assert.ok(!ids(redacted).includes('fail:type-value-present'));
  });

  it('masking-honesty requires the EXACT mask: empty value on a redacted action fails', () => {
    const base = { type: 'type', context_id: 1, capture_mode: 'dom' };
    // An empty value would erase the parameter-slot marker the scope
    // boundaries stand on — only the exact mask glyph is honest.
    const empty = lintRecordingFile(
      doc('extension', [{ ...base, value: '', element: el({ redacted: true, text: null }) }]),
    );
    assert.ok(ids(empty).includes('fail:masking-honesty'));
    const masked = lintRecordingFile(
      doc('extension', [
        { ...base, value: '••••••••', element: el({ redacted: true, text: null }) },
      ]),
    );
    assert.ok(!ids(masked).includes('fail:masking-honesty'));
    const leakedText = lintRecordingFile(
      doc('extension', [
        { ...base, value: '••••••••', element: el({ redacted: true, text: 'leaked' }) },
      ]),
    );
    assert.ok(ids(leakedText).includes('fail:masking-honesty'));
  });

  it('valueDerivedStrategies reads the annotation: {role_name, text} on extension, {} on desktop-windows', () => {
    assert.deepEqual([...valueDerivedStrategies('extension')].sort(), ['role_name', 'text']);
    assert.deepEqual([...valueDerivedStrategies('desktop-windows')], []);
  });

  it('masked-locator-honesty fires on a value-derived entry left unmasked on a redacted element', () => {
    const base = { type: 'type', context_id: 1, capture_mode: 'dom', value: '••••••••' };
    const unmasked = lintRecordingFile(
      doc('extension', [
        {
          ...base,
          element: el({
            redacted: true,
            text: null,
            locators: [{ strategy: 'text', value: 'leaked', match_count: 1, match_index: 0 }],
          }),
        },
      ]),
    );
    assert.ok(ids(unmasked).includes('fail:masked-locator-honesty'));
    // masked: true with a value that is not the exact mask is equally dishonest.
    const wrongValue = lintRecordingFile(
      doc('extension', [
        {
          ...base,
          element: el({
            redacted: true,
            text: null,
            locators: [{ strategy: 'text', value: '', masked: true, match_count: 1, match_index: 0 }], // prettier-ignore
          }),
        },
      ]),
    );
    assert.ok(ids(wrongValue).includes('fail:masked-locator-honesty'));
  });

  it('masked-locator-honesty fires on masked: true on a non-redacted element', () => {
    // No chokepoint masks an entry without also redacting the element — a
    // masked entry on a non-redacted element is a shape only bugs or hand
    // edits produce, and it must not lint clean.
    const bad = lintRecordingFile(
      doc('extension', [
        {
          type: 'click',
          x: 1,
          y: 2,
          context_id: 1,
          capture_mode: 'dom',
          element: el({
            locators: [{ strategy: 'text', value: '••••••••', masked: true, match_count: 1, match_index: 0 }], // prettier-ignore
          }),
        },
      ]),
    );
    assert.ok(ids(bad).includes('fail:masked-locator-honesty'));
  });

  it('masked-locator-honesty fires on an identity entry claiming masked: true', () => {
    const bad = lintRecordingFile(
      doc('extension', [
        {
          type: 'type',
          context_id: 1,
          capture_mode: 'dom',
          value: '••••••••',
          element: el({
            redacted: true,
            text: null,
            locators: [{ strategy: 'id', value: 'card', masked: true, match_count: 1, match_index: 0 }], // prettier-ignore
          }),
        },
      ]),
    );
    assert.ok(ids(bad).includes('fail:masked-locator-honesty'));
  });

  it('masked-locator-honesty: honest in-place masking passes, match stats intact', () => {
    // The honest shape the chokepoint produces: the value-derived entry masked
    // in place with the exact mask + `masked: true`, identity entries verbatim,
    // pre-masking match statistics kept. Passes both masking predicates AND
    // locator-pair-invariants (stats on masked entries are legal).
    const good = lintRecordingFile(
      doc('extension', [
        {
          type: 'type',
          context_id: 1,
          capture_mode: 'dom',
          value: '••••••••',
          element: el({
            redacted: true,
            text: null,
            locators: [
              { strategy: 'text', value: '••••••••', masked: true, match_count: 1, match_index: 0 }, // prettier-ignore
              { strategy: 'id', value: 'card', match_count: 1, match_index: 0 },
            ],
          }),
        },
      ]),
    );
    assert.ok(!ids(good).includes('fail:masked-locator-honesty'));
    assert.ok(!ids(good).includes('fail:masking-honesty'));
    assert.ok(!ids(good).includes('fail:locator-pair-invariants'));
  });

  // docent#211: a `role_name` entry is value-derived in its `name`, and only
  // where `name_from` says the name is the element's own shown text.
  describe('masked-locator-honesty on role_name', () => {
    const roleName = (extra) => ({
      strategy: 'role_name',
      role: 'button',
      role_source: 'explicit',
      match_count: 1,
      match_index: 0,
      ...extra,
    });
    const lint = (redacted, locator) =>
      ids(
        lintRecordingFile(
          doc('extension', [
            {
              type: 'click',
              x: 1,
              y: 2,
              context_id: 1,
              capture_mode: 'dom',
              element: el({ ...(redacted && { redacted: true, text: null }), locators: [locator] }),
            },
          ]),
        ),
      ).includes('fail:masked-locator-honesty');

    for (const name_from of ['content', 'value', 'legend', 'caption', 'svg-title']) {
      it(`fires on a name from ${name_from} left unmasked on a redacted element`, () => {
        assert.equal(lint(true, roleName({ name: 'leaked', name_from })), true);
        assert.equal(lint(true, roleName({ name: 'leaked', name_from, masked: true })), true);
      });

      it(`passes a name from ${name_from} masked in place on a redacted element`, () => {
        assert.equal(lint(true, roleName({ name: '••••••••', name_from, masked: true })), false);
      });
    }

    it('passes a name from a label or an attribute left as written on a redacted element', () => {
      for (const name_from of ['label', 'aria-label', 'aria-labelledby', 'title', 'placeholder']) {
        assert.equal(lint(true, roleName({ name: 'Password', name_from })), false, name_from);
      }
    });

    it('fires on a name from a label or an attribute that claims masked: true', () => {
      assert.equal(
        lint(true, roleName({ name: '••••••••', name_from: 'label', masked: true })),
        true,
      );
    });

    it('fires on masked: true on a non-redacted element, and passes the plain entry there', () => {
      assert.equal(
        lint(false, roleName({ name: '••••••••', name_from: 'content', masked: true })),
        true,
      );
      assert.equal(lint(false, roleName({ name: 'Save', name_from: 'content' })), false);
    });
  });

  // A drop's dragged element is an element description like the one acted
  // on, and both masking predicates read it too.
  const dropWith = (sourceElement) =>
    doc('extension', [
      {
        type: 'drop',
        x: 1,
        y: 2,
        context_id: 1,
        capture_mode: 'dom',
        element: el({ locators: [{ strategy: 'css', value: '#bin' }] }),
        source_element: sourceElement,
      },
    ]);

  it("masking-honesty reads a drop's dragged element", () => {
    const leakedText = lintRecordingFile(dropWith(el({ redacted: true, text: 'leaked' })));
    assert.ok(ids(leakedText).includes('fail:masking-honesty'));
    const honest = lintRecordingFile(dropWith(el({ redacted: true, text: null })));
    assert.ok(!ids(honest).includes('fail:masking-honesty'));
    assert.ok(!ids(lintRecordingFile(dropWith(null))).includes('fail:masking-honesty'));
  });

  it("masked-locator-honesty reads a drop's dragged element", () => {
    const unmasked = lintRecordingFile(
      dropWith(
        el({
          redacted: true,
          text: null,
          locators: [{ strategy: 'text', value: 'leaked', match_count: 1, match_index: 0 }],
        }),
      ),
    );
    assert.ok(ids(unmasked).includes('fail:masked-locator-honesty'));
    const claimed = lintRecordingFile(
      dropWith(el({ locators: [{ strategy: 'text', value: '••••••••', masked: true }] })),
    );
    assert.ok(ids(claimed).includes('fail:masked-locator-honesty'));
    const honest = lintRecordingFile(
      dropWith(
        el({
          redacted: true,
          text: null,
          locators: [{ strategy: 'text', value: '••••••••', masked: true }],
        }),
      ),
    );
    assert.ok(!ids(honest).includes('fail:masked-locator-honesty'));
  });

  it('key-nonempty fires on an empty key', () => {
    const bad = lintRecordingFile(
      doc('extension', [
        {
          type: 'key',
          key: '',
          modifiers: { ctrl: false, shift: false, alt: false, meta: false },
          context_id: 1,
          capture_mode: 'dom',
          element: el(),
        },
      ]),
    );
    assert.ok(ids(bad).includes('fail:key-nonempty'));
  });

  it('context-introduced fires when a second context appears without a lifecycle action', () => {
    const mk = (ctx, type = 'click') => ({
      type,
      x: 1,
      y: 2,
      context_id: ctx,
      capture_mode: 'dom',
      element: el({ locators: [{ strategy: 'css', value: '#a' }] }),
    });
    const bad = lintRecordingFile(doc('extension', [mk(1), mk(2)]));
    assert.ok(ids(bad).includes('fail:context-introduced'));
    const good = lintRecordingFile(
      doc('extension', [
        mk(1),
        { type: 'context_switch', context_id: 2, source: 'https://x', capture_mode: 'dom' },
        mk(2),
      ]),
    );
    assert.ok(!ids(good).includes('fail:context-introduced'));
  });

  it('start-point counts coverage only when the context BEGINS with a stated start', () => {
    const click = {
      type: 'click',
      x: 1,
      y: 2,
      context_id: 1,
      capture_mode: 'dom',
      element: el({ locators: [{ strategy: 'css', value: '#a' }] }),
    };
    const nav = { type: 'navigate', url: 'https://x', context_id: 1, capture_mode: 'dom' };
    const uncovered = lintRecordingFile(doc('extension', [click]));
    assert.ok(ids(uncovered).includes('gap:start-point'));
    const covered = lintRecordingFile(doc('extension', [nav, click]));
    assert.ok(!ids(covered).includes('gap:start-point'));
    // A LATE navigate states where the recording went, not where the earlier
    // click began — the gap must survive it.
    const lateNav = lintRecordingFile(doc('extension', [click, nav]));
    assert.ok(ids(lateNav).includes('gap:start-point'));
  });

  it('viewport-context gap fires once per browser recording with point actions', () => {
    const click = {
      type: 'click',
      x: 1,
      y: 2,
      context_id: 1,
      capture_mode: 'dom',
      element: el({ locators: [{ strategy: 'css', value: '#a' }] }),
    };
    const findings = lintRecordingFile(doc('extension', [click, click]));
    assert.equal(findings.filter((f) => f.id === 'viewport-context').length, 1);
    const desktop = lintRecordingFile(
      doc('desktop-windows', [
        {
          ...click,
          capture_mode: 'accessibility',
          element: el({ locators: [{ strategy: 'class_name', value: 'X' }] }),
        },
      ]),
    );
    assert.ok(!ids(desktop).includes('gap:viewport-context'));
  });
});
