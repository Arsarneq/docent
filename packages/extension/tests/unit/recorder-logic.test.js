/**
 * recorder-logic.test.js — Unit tests for extracted content script logic.
 *
 * Tests selector derivation, locator measurement, element description, the
 * scroll decision, and the
 * content script's inline copies of the timing values against the timing module
 * with mock DOM elements. No browser required: the measurement root is a
 * fake `ownerDocument` whose querySelectorAll is backed by a Map from
 * selector string → element array (or the 'throw' sentinel).
 *
 * Covers issue #31; extended for #132 (measured locators[]) and #172
 * (uniqueness-aware selector derivation).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  SCROLL_DEBOUNCE,
  SCROLL_MIN_DISTANCE_PX,
  SELECT_SYNTHETIC_CLICK_WINDOW,
} from '../../lib/capture-timing.js';
import {
  selectorFor,
  describeElement,
  declaredLanguage,
  buildLocators,
  matchStats,
  cssEscape,
  cssString,
  tagSelectorFor,
  normalizeText,
  shouldCaptureScroll,
  mayTakeText,
  takesTextByParts,
  PART_ENTRY_INPUT_TYPES,
  keyPressKind,
  isKeysOwnText,
  isShortcut,
  modifiersOf,
  leftCtrlLetGoWithinAltGr,
  altWaitingAlone,
  isSensitiveElement,
  takesNoTypedText,
  NON_TEXT_TAGS,
  NON_TEXT_ROLES,
  SENSITIVE_AUTOCOMPLETE,
  SENSITIVE_NAME_RE,
  isExpiryName,
  isCardNumberOrCodeName,
  isOneTimeCodeName,
  nameWords,
  keyActionName,
  MODIFIER_KEYS,
  NON_ENTRY_INPUT_TYPES,
  TEST_ID_ATTRS,
  TEXT_MEASURE_MAX,
} from '../../content/recorder-logic.js';
import {
  isSensitiveField,
  SENSITIVE_AUTOCOMPLETE as SHARED_AUTOCOMPLETE,
  SENSITIVE_NAME_RE as SHARED_NAME_RE,
  isExpiryName as sharedIsExpiryName,
  isCardNumberOrCodeName as sharedIsCardNumberOrCodeName,
  isOneTimeCodeName as sharedIsOneTimeCodeName,
  nameWords as sharedNameWords,
} from '../../../shared/lib/field-sensitivity.js';
import {
  keyEntersText,
  takesNoTypedText as workerTakesNoTypedText,
  NON_TEXT_INPUT_TYPES as WORKER_NON_TEXT_INPUT_TYPES,
  NON_TEXT_TAGS as WORKER_NON_TEXT_TAGS,
  NON_TEXT_ROLES as WORKER_NON_TEXT_ROLES,
} from '../../lib/redaction-logic.js';

// ─── Mock DOM helpers ─────────────────────────────────────────────────────────

function createElement(
  tag,
  { id, type, name, role, text, value, autocomplete, parent, siblings, attrs, namespaceURI } = {},
) {
  const bag = { ...(attrs ?? {}) };
  if (name != null) bag.name = name;
  if (role != null) bag.role = role;
  if (type != null) bag.type = type;
  if (autocomplete != null) bag.autocomplete = autocomplete;
  const el = {
    tagName: namespaceURI ? tag : tag.toUpperCase(),
    id: id || '',
    type: type || null,
    innerText: text,
    value: value,
    parentElement: parent || null,
    children: [],
    namespaceURI,
    getAttribute(attr) {
      return bag[attr] ?? null;
    },
  };
  if (parent) {
    if (!parent.children.includes(el)) {
      parent.children.push(el);
    }
  }
  if (siblings) {
    // Add siblings to parent's children
    for (const sib of siblings) {
      if (!el.parentElement.children.includes(sib)) {
        el.parentElement.children.push(sib);
      }
    }
  }
  return el;
}

/**
 * A fake measurement root: querySelectorAll resolves from `map`
 * (selector → element array, or 'throw' to simulate an invalid selector).
 * Unknown selectors resolve to an empty list.
 */
function makeDoc(map = {}, { body } = {}) {
  const doc = {
    body: body ?? null,
    querySelectorAll(sel) {
      const hit = map[sel];
      if (hit === 'throw') throw new SyntaxError(`invalid selector: ${sel}`);
      return hit ?? [];
    },
  };
  return doc;
}

/** Attach a fake ownerDocument to an element chain (el and all ancestors). */
function withDoc(el, doc) {
  let node = el;
  while (node) {
    node.ownerDocument = doc;
    node = node.parentElement;
  }
  return el;
}

// ─── cssEscape ────────────────────────────────────────────────────────────────

describe('cssEscape (CSSOM serialize-an-identifier)', () => {
  it('escapes special characters', () => {
    assert.equal(cssEscape('my.class'), 'my\\.class');
    assert.equal(cssEscape('has:colon'), 'has\\:colon');
    assert.equal(cssEscape('with space'), 'with\\ space');
  });

  it('does not escape alphanumeric and hyphens', () => {
    assert.equal(cssEscape('normal-id'), 'normal-id');
    assert.equal(cssEscape('btn_submit'), 'btn_submit');
    assert.equal(cssEscape('item123'), 'item123');
  });

  // The old regex escape left leading digits untouched, producing the INVALID
  // selector "#123abc" — querySelectorAll throws on it, which would have made
  // every measurement of such an element fail once the mirror became the
  // measurement path. https://github.com/Arsarneq/docent/issues/172
  it('regression_172_digit_leading_id_produces_valid_selector', () => {
    assert.equal(cssEscape('123abc'), '\\31 23abc');
    assert.equal(cssEscape('1'), '\\31 ');
  });

  it('escapes a digit after a leading hyphen as a code point', () => {
    assert.equal(cssEscape('-5x'), '-\\35 x');
  });

  it('escapes a lone hyphen', () => {
    assert.equal(cssEscape('-'), '\\-');
  });

  it('replaces NUL with U+FFFD and hex-escapes control characters', () => {
    assert.equal(cssEscape('a\u0000b'), 'a\uFFFDb');
    assert.equal(cssEscape('a\u0001b'), 'a\\1 b');
  });
});

// ─── cssString / tagSelectorFor / normalizeText ───────────────────────────────

describe('cssString', () => {
  it('escapes backslashes, quotes, and newlines for attribute values', () => {
    assert.equal(cssString('plain'), 'plain');
    assert.equal(cssString('say "hi"'), 'say \\"hi\\"');
    assert.equal(cssString('back\\slash'), 'back\\\\slash');
    assert.equal(cssString('line\nbreak'), 'line\\a break');
  });
});

describe('tagSelectorFor', () => {
  it('lower-cases HTML-namespace tags', () => {
    const el = createElement('BUTTON');
    assert.equal(tagSelectorFor(el), 'button');
  });

  // CSS type selectors match foreign elements case-sensitively: a lowercased
  // "clippath" selector can never match an SVG <clipPath> element.
  it('regression_172_svg_camelcase_type_selector_preserved', () => {
    const el = createElement('clipPath', {
      namespaceURI: 'http://www.w3.org/2000/svg',
    });
    assert.equal(tagSelectorFor(el), 'clipPath');
  });
});

describe('normalizeText', () => {
  it('trims and collapses internal whitespace runs', () => {
    assert.equal(normalizeText('  Add   to\n cart '), 'Add to cart');
    assert.equal(normalizeText(''), '');
  });
});

// ─── matchStats ───────────────────────────────────────────────────────────────

describe('matchStats', () => {
  it('reports count and 0-based index in document order', () => {
    const el = createElement('button');
    const other = createElement('button');
    const doc = makeDoc({ button: [other, el] });
    assert.deepEqual(matchStats(doc, 'button', el), { match_count: 2, match_index: 1 });
  });

  it('reports match_index null when the element is not in the match list', () => {
    const el = createElement('button');
    const other = createElement('button');
    const doc = makeDoc({ button: [other] });
    assert.deepEqual(matchStats(doc, 'button', el), { match_count: 1, match_index: null });
  });

  it('measures a zero-count result as a zero pair, never as not measured', () => {
    const el = createElement('button');
    assert.deepEqual(matchStats(makeDoc({}), 'button', el), { match_count: 0, match_index: null });
  });

  it('returns null for an invalid selector instead of throwing', () => {
    const el = createElement('button');
    assert.equal(matchStats(makeDoc({ bad: 'throw' }), 'bad', el), null);
  });

  it('returns null without a queryable document', () => {
    const el = createElement('button');
    assert.equal(matchStats(null, 'button', el), null);
    assert.equal(matchStats({}, 'button', el), null);
  });
});

// ─── selectorFor ──────────────────────────────────────────────────────────────

describe('selectorFor (no measurement root — legacy-shaped degradation)', () => {
  it('returns #id when element has an id', () => {
    const el = createElement('button', { id: 'submit-btn' });
    assert.equal(selectorFor(el), '#submit-btn');
  });

  it('escapes special characters in id', () => {
    const el = createElement('div', { id: 'my.element' });
    assert.equal(selectorFor(el), '#my\\.element');
  });

  it('returns tag name when no id and no parent', () => {
    const el = createElement('button');
    assert.equal(selectorFor(el), 'button');
  });

  it('adds nth-of-type when siblings have same tag', () => {
    const parent = createElement('div');
    const sib1 = createElement('button', { parent });
    const sib2 = createElement('button', { parent });
    parent.children = [sib1, sib2];
    sib1.parentElement = parent;
    sib2.parentElement = parent;

    assert.equal(selectorFor(sib1), 'div > button:nth-of-type(1)');
    assert.equal(selectorFor(sib2), 'div > button:nth-of-type(2)');
  });

  it('does not add nth-of-type when only child of its type', () => {
    const parent = createElement('div');
    const child = createElement('button', { parent });
    const otherChild = createElement('span', { parent });
    parent.children = [child, otherChild];
    child.parentElement = parent;

    assert.equal(selectorFor(child), 'div > button');
  });

  it('stops walking at the document body', () => {
    const body = createElement('body');
    const parent = createElement('div', { parent: body });
    parent.parentElement = body;
    body.children = [parent];
    const child = createElement('button', { parent });
    child.parentElement = parent;
    parent.children = [child];
    withDoc(child, makeDoc({}, { body }));

    const selector = selectorFor(child);
    assert.ok(!selector.includes('body'));
    assert.equal(selector, 'div > button');
  });

  it('stops early when ancestor has id', () => {
    const parent = createElement('div', { id: 'container' });
    const child = createElement('button', { parent });
    child.parentElement = parent;
    parent.children = [child];

    const selector = selectorFor(child);
    assert.equal(selector, '#container > button');
  });

  it('regression_172_body_target_yields_body', () => {
    const body = createElement('body');
    withDoc(body, makeDoc({}, { body }));
    assert.equal(selectorFor(body), 'body');
  });
});

describe('selectorFor (uniqueness-aware, measured — #172)', () => {
  it('returns a unique #id after a single probe', () => {
    const el = createElement('button', { id: 'a' });
    withDoc(el, makeDoc({ '#a': [el] }));
    assert.equal(selectorFor(el), '#a');
  });

  it('walks past a DUPLICATED id and anchors on an ancestor test attribute', () => {
    const parent = createElement('div', { attrs: { 'data-testid': 'panel' } });
    const el = createElement('button', { id: 'dup', parent });
    el.parentElement = parent;
    parent.children = [el];
    const impostor = createElement('button', { id: 'dup' });
    withDoc(
      el,
      makeDoc({
        '#dup': [impostor, el], // duplicated id: not unique, walk continues
        'div[data-testid="panel"] > #dup': [el],
      }),
    );
    assert.equal(selectorFor(el), 'div[data-testid="panel"] > #dup');
  });

  it('prefers a test-attribute anchor over positional refinement', () => {
    const parent = createElement('div', { attrs: { 'data-testid': 'panel' } });
    const el = createElement('button', { parent });
    el.parentElement = parent;
    parent.children = [el];
    const stray = createElement('button');
    withDoc(
      el,
      makeDoc({
        button: [stray, el],
        'div[data-testid="panel"] > button': [el],
      }),
    );
    assert.equal(selectorFor(el), 'div[data-testid="panel"] > button');
  });

  it('adds nth-of-type only for the ambiguous level, deepest first', () => {
    const parent = createElement('div');
    const sib1 = createElement('button', { parent });
    const el = createElement('button', { parent });
    parent.children = [sib1, el];
    sib1.parentElement = parent;
    el.parentElement = parent;
    withDoc(
      el,
      makeDoc({
        button: [sib1, el],
        'div > button': [sib1, el],
        'div > button:nth-of-type(2)': [el],
      }),
    );
    const selector = selectorFor(el);
    assert.equal(selector, 'div > button:nth-of-type(2)');
    assert.ok(!selector.startsWith('div:nth-of-type'), 'unambiguous level must not carry position');
  });

  it('falls back to the fully positional path when nothing is unique', () => {
    const parent = createElement('div');
    const sib1 = createElement('button', { parent });
    const el = createElement('button', { parent });
    parent.children = [sib1, el];
    sib1.parentElement = parent;
    el.parentElement = parent;
    // Every probe returns 2 matches — pathological page, nothing unique.
    withDoc(
      el,
      makeDoc({
        button: [sib1, el],
        'div > button': [sib1, el],
        'div > button:nth-of-type(2)': [sib1, el],
      }),
    );
    assert.equal(selectorFor(el), 'div > button:nth-of-type(2)');
  });

  it('never returns a "unique" selector that selects a different element', () => {
    const el = createElement('button', { id: 'ghost' });
    const impostor = createElement('button');
    // The selector matches exactly one element — but not el (shadow-tree case).
    withDoc(el, makeDoc({ '#ghost': [impostor] }));
    // match_index !== 0 for el → not unique → degrade to the structural path.
    assert.equal(selectorFor(el), '#ghost');
  });

  it('tolerates a throwing (invalid) candidate selector', () => {
    const el = createElement('button');
    withDoc(el, makeDoc({ button: 'throw' }));
    assert.equal(selectorFor(el), 'button');
  });
});

// ─── buildLocators ────────────────────────────────────────────────────────────

describe('buildLocators (#132)', () => {
  it('emits every applicable strategy in schema declaration order with measured pairs', () => {
    const el = createElement('button', {
      id: 'save',
      name: 'save-btn',
      text: 'Save',
      attrs: { 'data-testid': 'save-tid', title: 'Save the form' },
    });
    const doc = makeDoc({
      '[id="save"]': [el],
      '[data-testid="save-tid"]': [el],
      '[name="save-btn"]': [el],
      button: [el],
      '[title="Save the form"]': [el],
      '#save': [el],
    });
    withDoc(el, doc);
    const locators = buildLocators(el, '#save');
    assert.deepEqual(
      locators.map((l) => l.strategy),
      ['id', 'test_id', 'name', 'tag_name', 'role_name', 'text', 'title', 'css'],
    );
    // This double holds no child nodes and its document answers only the
    // selectors mapped above, so the name here is the `title` attribute and
    // the role query finds nothing: a measured zero (match_index null, no
    // match_count). role-name-label.test.js holds the rules.
    assert.deepEqual(
      locators.find((l) => l.strategy === 'role_name'),
      {
        strategy: 'role_name',
        role: 'button',
        role_source: 'implicit',
        name: 'Save the form',
        name_from: 'title',
        match_index: null,
      },
    );
    for (const entry of locators.filter((l) => l.strategy !== 'role_name')) {
      assert.equal(entry.match_count, 1, `${entry.strategy} should be measured unique`);
      assert.equal(entry.match_index, 0);
    }
    assert.equal(locators.find((l) => l.strategy === 'test_id').attribute, 'data-testid');
    assert.equal(locators.find((l) => l.strategy === 'css').value, '#save');
  });

  it('writes one test_id entry per test attribute present, in precedence order', () => {
    const both = createElement('button', {
      attrs: { 'data-testid': 'a', 'data-cy': 'b' },
    });
    const loneQa = createElement('button', { attrs: { 'data-qa': 'q' } });
    const tidBoth = buildLocators(both, 'button').filter((l) => l.strategy === 'test_id');
    assert.deepEqual(
      tidBoth.map((l) => [l.attribute, l.value]),
      [
        ['data-testid', 'a'],
        ['data-cy', 'b'],
      ],
    );
    const all = createElement('button', {
      attrs: {
        'data-cy': '5',
        'data-qa': '4',
        'data-test-id': '3',
        'data-test': '2',
        'data-testid': '1',
      },
    });
    assert.deepEqual(
      buildLocators(all, 'button')
        .filter((l) => l.strategy === 'test_id')
        .map((l) => l.attribute),
      ['data-testid', 'data-test', 'data-test-id', 'data-qa', 'data-cy'],
    );
    const tidQa = buildLocators(loneQa, 'button').find((l) => l.strategy === 'test_id');
    assert.equal(tidQa.attribute, 'data-qa');
    assert.equal(tidQa.value, 'q');
  });

  it('counts DUPLICATE ids via the attribute selector', () => {
    const impostor = createElement('div', { id: 'dup' });
    const el = createElement('div', { id: 'dup' });
    withDoc(el, makeDoc({ '[id="dup"]': [impostor, el] }));
    const idEntry = buildLocators(el, '#dup').find((l) => l.strategy === 'id');
    assert.equal(idEntry.match_count, 2);
    assert.equal(idEntry.match_index, 1);
  });

  it('reports match_index null when a candidate does not match the element', () => {
    const other = createElement('button', { attrs: { 'data-testid': 't' } });
    const el = createElement('button', { attrs: { 'data-testid': 't' } });
    withDoc(el, makeDoc({ '[data-testid="t"]': [other] }));
    const tid = buildLocators(el, 'button').find((l) => l.strategy === 'test_id');
    assert.equal(tid.match_count, 1);
    assert.equal(tid.match_index, null);
  });

  it('writes a measured zero as match_index null with no match_count (shadow-tree target)', () => {
    const el = createElement('button', {
      id: 'in-shadow',
      text: 'Go',
      attrs: { 'data-testid': 't' },
    });
    // Document-rooted matching cannot see the element: every list is empty.
    withDoc(el, makeDoc({}));
    const entries = buildLocators(el, '#in-shadow');
    const measured = entries.filter((e) => e.strategy !== 'role_name' && e.strategy !== 'label');
    assert.ok(measured.length >= 4, 'id, test_id, tag_name, text and css are measured');
    for (const entry of measured) {
      assert.equal('match_count' in entry, false, `${entry.strategy} must not carry a count`);
      assert.equal(entry.match_index, null, `${entry.strategy} writes the measured zero`);
    }
  });

  it('normalizes text whitespace and reuses the tag list for its pair', () => {
    const twin = createElement('button', { text: 'Add   to cart' });
    const el = createElement('button', { text: '  Add to\ncart ' });
    const stranger = createElement('button', { text: 'Checkout' });
    withDoc(el, makeDoc({ button: [twin, el, stranger] }));
    const textEntry = buildLocators(el, 'button').find((l) => l.strategy === 'text');
    assert.equal(textEntry.value, 'Add to cart');
    assert.equal(textEntry.match_count, 2);
    assert.equal(textEntry.match_index, 1);
  });

  it('omits the text candidate when normalized text exceeds 100 chars', () => {
    const el = createElement('p', { text: 'A'.repeat(150) });
    withDoc(el, makeDoc({ p: [el] }));
    assert.equal(
      buildLocators(el, 'p').find((l) => l.strategy === 'text'),
      undefined,
    );
  });

  it('ships the text pair absent when the same-tag set exceeds the measurement cap', () => {
    const el = createElement('span', { text: 'hi' });
    const crowd = [el];
    for (let i = 0; i <= TEXT_MEASURE_MAX; i++) crowd.push(createElement('span', { text: 'x' }));
    withDoc(el, makeDoc({ span: crowd }));
    const textEntry = buildLocators(el, 'span').find((l) => l.strategy === 'text');
    assert.equal(textEntry.value, 'hi');
    assert.equal('match_count' in textEntry, false);
  });

  it('a password input emits no text candidate (values are not rendered text)', () => {
    const el = createElement('input', { type: 'password', value: 'secret123' });
    withDoc(el, makeDoc({ input: [el] }));
    const locators = buildLocators(el, 'input');
    assert.equal(
      locators.find((l) => l.strategy === 'text'),
      undefined,
    );
    assert.ok(locators.find((l) => l.strategy === 'tag_name'));
  });

  it('omits empty-valued candidates entirely', () => {
    const el = createElement('button');
    withDoc(el, makeDoc({ button: [el] }));
    const strategies = buildLocators(el, 'button').map((l) => l.strategy);
    assert.deepEqual(strategies, ['tag_name', 'css']);
  });
});

// ─── declaredLanguage (docent#142) ────────────────────────────────────────────

describe('declaredLanguage', () => {
  it("returns the element's own lang attribute", () => {
    const el = createElement('button', { attrs: { lang: 'da' } });
    assert.equal(declaredLanguage(el), 'da');
  });

  it('takes the nearest declaring ancestor, not the outermost', () => {
    const html = createElement('html', { attrs: { lang: 'da' } });
    const section = createElement('section', { parent: html, attrs: { lang: 'en-GB' } });
    const div = createElement('div', { parent: section });
    const el = createElement('button', { parent: div });
    assert.equal(declaredLanguage(el), 'en-GB');
  });

  it('returns null when nothing at or above the element declares one', () => {
    const html = createElement('html');
    const el = createElement('button', { parent: html });
    assert.equal(declaredLanguage(el), null);
  });

  it('writes an empty declaration as written and does not look past it', () => {
    const html = createElement('html', { attrs: { lang: 'da' } });
    const el = createElement('p', { parent: html, attrs: { lang: '' } });
    assert.equal(declaredLanguage(el), '');
  });

  it('writes the attribute as the application wrote it, unvalidated', () => {
    const el = createElement('p', { attrs: { lang: 'Dansk ' } });
    assert.equal(declaredLanguage(el), 'Dansk ');
  });

  it('crosses from a shadow tree to its host', () => {
    const html = createElement('html', { attrs: { lang: 'da' } });
    const host = createElement('x-card', { parent: html });
    const inner = createElement('button');
    inner.parentNode = { host };
    assert.equal(declaredLanguage(inner), 'da');
  });

  it('stops at the top of its own document', () => {
    const html = createElement('html');
    html.parentNode = {};
    assert.equal(declaredLanguage(html), null);
  });
});

// ─── describeElement ──────────────────────────────────────────────────────────

describe('describeElement', () => {
  it('returns all fields for a basic element', () => {
    const el = createElement('button', { id: 'btn', text: 'Click me', role: 'button' });
    const desc = describeElement(el);

    assert.equal(desc.tag, 'BUTTON');
    assert.equal(desc.id, 'btn');
    assert.equal(desc.role, 'button');
    assert.equal(desc.text, 'Click me');
    assert.equal(desc.selector, '#btn');
  });

  it('states the declared language of the element', () => {
    const html = createElement('html', { attrs: { lang: 'da' } });
    const el = createElement('button', { parent: html, text: 'Gem' });
    assert.equal(describeElement(el).language, 'da');
  });

  it('writes a null language when none is declared', () => {
    const desc = describeElement(createElement('button', { text: 'Save' }));
    assert.ok('language' in desc);
    assert.equal(desc.language, null);
  });

  // Regression: a textarea's or an editable region's text was the text in it,
  // which is what the person entered; an element's text never carries an
  // entered value, as an input's does not (session format, element `text`).
  it('regression_noissue_text_of_a_textarea_or_editable_region_is_null', () => {
    const area = createElement('textarea', { text: 'hello you', value: 'hello you' });
    assert.equal(describeElement(area).text, null);
    const region = createElement('div', { text: 'hello you' });
    region.isContentEditable = true;
    assert.equal(describeElement(region).text, null);
  });

  // Regression: an editable region's text locator held what the person typed
  // in it, the entered value the element's text leaves out.
  it('regression_noissue_an_editable_region_has_no_text_locator', () => {
    const region = createElement('div', { text: 'hello you' });
    region.isContentEditable = true;
    withDoc(region, makeDoc({ div: [region] }));
    const strategies = (describeElement(region).locators ?? []).map((l) => l.strategy);
    assert.ok(!strategies.includes('text'), `got ${strategies}`);
  });

  /** A wrapper that takes no entry and holds an editable region whose text
   *  its innerText takes in. */
  function wrapperAround(region) {
    const wrapper = createElement('div', { text: 'Note: hello you' });
    wrapper.isContentEditable = false;
    wrapper.querySelectorAll = (sel) => (sel === '[contenteditable]' ? [region] : []);
    return wrapper;
  }

  // Regression: a click on a wrapper that holds an editable region wrote the
  // wrapper's innerText as its text, and the browser's innerText takes in what
  // the person typed in the region.
  it('regression_noissue_text_of_an_element_holding_an_editable_region_is_null', () => {
    const region = createElement('div', { text: 'hello you' });
    region.isContentEditable = true;
    assert.equal(describeElement(wrapperAround(region)).text, null);
  });

  it('regression_noissue_an_element_holding_an_editable_region_has_no_text_locator', () => {
    const region = createElement('div', { text: 'hello you' });
    region.isContentEditable = true;
    const wrapper = wrapperAround(region);
    withDoc(wrapper, makeDoc({ div: [wrapper, region] }));
    const strategies = (describeElement(wrapper).locators ?? []).map((l) => l.strategy);
    assert.ok(!strategies.includes('text'), `got ${strategies}`);
  });

  // Regression: a part switched off inside an editable region (a chip the page
  // puts in a note, say) wrote its own text, and what sits inside the region
  // can be what the person entered there.
  it('regression_noissue_text_of_a_part_switched_off_inside_an_editable_region_is_null', () => {
    const region = createElement('div', { text: 'hello you' });
    region.isContentEditable = true;
    const island = createElement('span', { text: 'you', parent: region });
    island.isContentEditable = false;
    assert.equal(describeElement(island).text, null);
  });

  it('regression_noissue_a_part_switched_off_inside_an_editable_region_has_no_text_locator', () => {
    const region = createElement('div', { text: 'hello you' });
    region.isContentEditable = true;
    const island = createElement('span', { text: 'you', parent: region });
    island.isContentEditable = false;
    withDoc(island, makeDoc({ span: [island] }));
    const strategies = (describeElement(island).locators ?? []).map((l) => l.strategy);
    assert.ok(!strategies.includes('text'), `got ${strategies}`);
  });

  it('keeps the text of an element whose contenteditable descendant is switched off', () => {
    const region = createElement('div', { text: 'fixed' });
    region.isContentEditable = false;
    assert.equal(describeElement(wrapperAround(region)).text, 'Note: hello you');
  });

  it('keeps the text of an element that takes no entry', () => {
    const el = createElement('div', { text: 'Total: 42' });
    el.isContentEditable = false;
    assert.equal(describeElement(el).text, 'Total: 42');
  });

  it('returns null for empty optional fields', () => {
    const el = createElement('div');
    const desc = describeElement(el);

    assert.equal(desc.id, null);
    assert.equal(desc.name, null);
    assert.equal(desc.role, null);
    assert.equal(desc.type, null);
  });

  it('attaches locators, with the css entry reusing the derived selector', () => {
    const el = createElement('button', { id: 'btn', text: 'Click me' });
    withDoc(el, makeDoc({ '#btn': [el], '[id="btn"]': [el], button: [el] }));
    const desc = describeElement(el);
    assert.ok(Array.isArray(desc.locators));
    const css = desc.locators.find((l) => l.strategy === 'css');
    assert.equal(css.value, desc.selector);
    assert.equal(css.match_count, 1);
  });

  it('masks password field text', () => {
    const el = createElement('input', { type: 'password', value: 'secret123' });
    const desc = describeElement(el);

    assert.equal(desc.text, null);
    assert.equal(desc.type, 'password');
  });

  it('truncates text to 100 characters', () => {
    const longText = 'A'.repeat(200);
    const el = createElement('p', { text: longText });
    const desc = describeElement(el);

    assert.equal(desc.text.length, 100);
  });

  // docent#238: a cut text is marked, with the length before the cut.
  it('marks a text cut at 100 characters, with the length it had after the trim', () => {
    const el = createElement('p', { text: `  ${'A'.repeat(150)}  ` });
    const desc = describeElement(el);

    assert.equal(desc.text, 'A'.repeat(100));
    assert.equal(desc.text_truncated, true);
    assert.equal(desc.text_original_length, 150);
  });

  it('marks no cut on a text of exactly 100 characters or less', () => {
    for (const n of [1, 99, 100]) {
      const desc = describeElement(createElement('p', { text: 'A'.repeat(n) }));
      assert.equal(desc.text.length, n);
      assert.equal('text_truncated' in desc, false, `${n} characters`);
      assert.equal('text_original_length' in desc, false, `${n} characters`);
    }
  });

  it('uses value when innerText is undefined', () => {
    const el = createElement('input', { value: 'typed text' });
    el.innerText = undefined;
    const desc = describeElement(el);

    assert.equal(desc.text, 'typed text');
  });

  it('trims whitespace from text', () => {
    const el = createElement('span', { text: '  hello world  ' });
    const desc = describeElement(el);

    assert.equal(desc.text, 'hello world');
  });

  it('captures the autocomplete attribute (sensitivity signal)', () => {
    const el = createElement('input', { type: 'text', autocomplete: 'cc-number' });
    assert.equal(describeElement(el).autocomplete, 'cc-number');
  });

  it('flags a password element as redacted', () => {
    const el = createElement('input', { type: 'password', value: 'secret' });
    assert.equal(describeElement(el).redacted, true);
  });

  it('leaves a non-password element unredacted', () => {
    const el = createElement('input', { type: 'text', value: 'hello' });
    assert.equal(describeElement(el).redacted, undefined);
  });
});

// ─── Test-hook attribute family ───────────────────────────────────────────────

describe('TEST_ID_ATTRS', () => {
  it('is the fixed, documented precedence order', () => {
    assert.deepEqual(TEST_ID_ATTRS, [
      'data-testid',
      'data-test',
      'data-test-id',
      'data-qa',
      'data-cy',
    ]);
  });
});

// ─── Scroll capture logic ─────────────────────────────────────────────────────

describe('shouldCaptureScroll', () => {
  it('captures vertical scroll > 200px', () => {
    const result = shouldCaptureScroll(0, 0, 500, 0);
    assert.equal(result.capture, true);
    assert.equal(result.deltaY, 500);
    assert.equal(result.deltaX, 0);
  });

  it('captures horizontal scroll > 200px', () => {
    const result = shouldCaptureScroll(0, 0, 0, 300);
    assert.equal(result.capture, true);
    assert.equal(result.deltaY, 0);
    assert.equal(result.deltaX, 300);
  });

  it('does NOT capture small vertical scroll (< 200px)', () => {
    const result = shouldCaptureScroll(0, 0, 100, 0);
    assert.equal(result.capture, false);
  });

  it('does NOT capture small horizontal scroll (< 200px)', () => {
    const result = shouldCaptureScroll(0, 0, 0, 150);
    assert.equal(result.capture, false);
  });

  it('does NOT capture exactly 200px (threshold is >200, not >=200)', () => {
    const result = shouldCaptureScroll(0, 0, 200, 0);
    assert.equal(result.capture, false);
  });

  it('captures 201px scroll', () => {
    const result = shouldCaptureScroll(0, 0, 201, 0);
    assert.equal(result.capture, true);
  });

  it('discards exactly SCROLL_MIN_DISTANCE_PX and captures just above it', () => {
    assert.equal(shouldCaptureScroll(0, 0, SCROLL_MIN_DISTANCE_PX, 0).capture, false);
    assert.equal(shouldCaptureScroll(0, 0, 0, SCROLL_MIN_DISTANCE_PX).capture, false);
    assert.equal(shouldCaptureScroll(0, 0, SCROLL_MIN_DISTANCE_PX + 1, 0).capture, true);
  });

  it('the content script applies the declared scroll floor and settle debounce inline', () => {
    const source = readFileSync(new URL('../../content/recorder.js', import.meta.url), 'utf8');
    const occurrences = (text) => source.split(text).length - 1;
    const floor = `if (deltaY > ${SCROLL_MIN_DISTANCE_PX} || deltaX > ${SCROLL_MIN_DISTANCE_PX}) {`;
    const settle = `}, ${SCROLL_DEBOUNCE});`;
    assert.equal(occurrences(floor), 1, `recorder.js applies the floor once as: ${floor}`);
    assert.equal(occurrences(settle), 1, `recorder.js applies the settle once as: ${settle}`);
    const input = `Date.now() - scrollInputAt <= ${SCROLL_DEBOUNCE}`;
    assert.equal(occurrences(input), 1, `recorder.js bounds the scroll input once as: ${input}`);
  });

  it('the content script declares the select synthetic-click window as the timing module does', () => {
    const source = readFileSync(new URL('../../content/recorder.js', import.meta.url), 'utf8');
    const declared = `const SELECT_SYNTHETIC_CLICK_WINDOW = ${SELECT_SYNTHETIC_CLICK_WINDOW};`;
    assert.equal(
      source.split(declared).length - 1,
      1,
      `recorder.js declares the window once as: ${declared}`,
    );
  });

  it('captures scroll up (negative delta)', () => {
    const result = shouldCaptureScroll(500, 0, 0, 0);
    assert.equal(result.capture, true);
    assert.equal(result.deltaY, -500);
  });

  it('captures scroll left (negative delta)', () => {
    const result = shouldCaptureScroll(0, 400, 0, 0);
    assert.equal(result.capture, true);
    assert.equal(result.deltaX, -400);
  });

  it('captures when both axes exceed threshold', () => {
    const result = shouldCaptureScroll(0, 0, 300, 300);
    assert.equal(result.capture, true);
    assert.equal(result.deltaY, 300);
    assert.equal(result.deltaX, 300);
  });

  it('captures when only one axis exceeds threshold', () => {
    const result = shouldCaptureScroll(0, 0, 50, 250);
    assert.equal(result.capture, true);
    assert.equal(result.deltaY, 50);
    assert.equal(result.deltaX, 250);
  });

  it('does NOT capture when both axes are below threshold', () => {
    const result = shouldCaptureScroll(0, 0, 100, 100);
    assert.equal(result.capture, false);
  });
});

// ─── Key presses (#695, #702) ────────────────────────────────────────────────

describe('takesTextByParts', () => {
  it('regression_702_is_true_for_the_date_and_time_inputs_and_for_nothing_else', () => {
    assert.deepEqual(PART_ENTRY_INPUT_TYPES, ['date', 'datetime-local', 'month', 'time', 'week']);
    for (const type of PART_ENTRY_INPUT_TYPES) {
      assert.equal(takesTextByParts({ tagName: 'INPUT', type }), true, type);
    }
    for (const type of ['text', 'number', 'password', 'range', 'checkbox']) {
      assert.equal(takesTextByParts({ tagName: 'INPUT', type }), false, type);
    }
    assert.equal(takesTextByParts({ tagName: 'TEXTAREA' }), false);
    assert.equal(takesTextByParts({ tagName: 'DIV', isContentEditable: true }), false);
    assert.equal(takesTextByParts(null), false);
  });
});

describe('mayTakeText', () => {
  it('is true for a textarea, an input that holds an entry and editable content', () => {
    assert.equal(mayTakeText({ tagName: 'TEXTAREA' }), true);
    for (const type of ['text', 'password', 'search', 'email', 'url', 'tel', 'number', 'date']) {
      assert.equal(mayTakeText({ tagName: 'INPUT', type }), true, type);
    }
    assert.equal(mayTakeText({ tagName: 'DIV', isContentEditable: true }), true);
  });

  it('is false for every input type that holds no entry', () => {
    assert.deepEqual(NON_ENTRY_INPUT_TYPES, [
      'button',
      'checkbox',
      'file',
      'image',
      'radio',
      'reset',
      'submit',
    ]);
    for (const type of NON_ENTRY_INPUT_TYPES) {
      assert.equal(mayTakeText({ tagName: 'INPUT', type }), false, type);
    }
  });

  it('is false for a control that is no text field, and for no element', () => {
    for (const tagName of ['BUTTON', 'A', 'SELECT', 'SUMMARY', 'DIV', 'BODY']) {
      assert.equal(mayTakeText({ tagName, isContentEditable: false }), false, tagName);
    }
    assert.equal(mayTakeText(null), false);
  });
});

describe('isKeysOwnText', () => {
  it('takes the tab character for the own text of Tab', () => {
    assert.equal(isKeysOwnText('Tab', 'insertText', '\t'), true);
  });

  it('takes a paragraph and a line break for the own text of Enter', () => {
    assert.equal(isKeysOwnText('Enter', 'insertParagraph', null), true);
    assert.equal(isKeysOwnText('Enter', 'insertLineBreak', null), true);
  });

  it("takes no other text for a key's own", () => {
    // An accent entered with the key is the dead key's text, not the key's.
    assert.equal(isKeysOwnText('Tab', 'insertText', '´'), false);
    assert.equal(isKeysOwnText('Enter', 'insertText', '´'), false);
    assert.equal(isKeysOwnText('Tab', 'insertParagraph', null), false);
    assert.equal(isKeysOwnText('Enter', 'insertText', '\t'), false);
    assert.equal(isKeysOwnText('Tab', 'insertCompositionText', '\t'), false);
    // A key that removes text enters none.
    assert.equal(isKeysOwnText('Backspace', 'deleteContentBackward', null), false);
    assert.equal(isKeysOwnText('Escape', 'insertText', '\t'), false);
  });
});

describe('keyPressKind', () => {
  // Regression: #702 — only a fixed set of keys was written, so a shortcut, an
  // editing key or a letter a page acts on left no record.
  // https://github.com/Arsarneq/docent/issues/702
  it('regression_702_a_key_that_enters_no_character_is_a_named_key', () => {
    for (const key of [
      'Enter',
      'Escape',
      'Tab',
      'ArrowUp',
      'Backspace',
      'Delete',
      'Home',
      'End',
      'PageUp',
      'PageDown',
      'Insert',
      'F1',
      'F12',
      'CapsLock',
      'ContextMenu',
      'Unidentified',
    ]) {
      assert.equal(keyPressKind(key, false), 'named', key);
    }
  });

  it('regression_702_a_key_whose_value_is_one_character_or_a_dead_key_is_a_character_key', () => {
    for (const key of ['a', 'A', '1', ' ', '.', 'å', '€', '😀', 'Dead']) {
      assert.equal(keyPressKind(key, false), 'character', key);
    }
  });

  it('regression_702_the_meta_key_is_a_named_key_as_the_desktop_writes_it', () => {
    // The system acts on this key by itself (it opens the Start menu), and the
    // desktop writes its press.
    assert.equal(keyPressKind('Meta', false), 'named');
  });

  it('regression_702_shift_ctrl_alt_and_altgr_alone_are_modifiers', () => {
    assert.deepEqual(MODIFIER_KEYS, ['Shift', 'Control', 'Alt', 'AltGraph']);
    for (const key of MODIFIER_KEYS) assert.equal(keyPressKind(key, false), 'modifier', key);
  });

  it('regression_702_a_key_the_input_method_takes_is_composed', () => {
    for (const key of ['Process', '']) assert.equal(keyPressKind(key, false), 'composed', key);
    // Any key pressed while a composition is open belongs to it.
    for (const key of ['a', 'Enter', 'Backspace', ' ']) {
      assert.equal(keyPressKind(key, true), 'composed', key);
    }
    // A modifier stays a modifier.
    assert.equal(keyPressKind('Shift', true), 'modifier');
  });
});

describe('isShortcut', () => {
  const held = (ctrl, alt, meta) => ({ ctrl, alt, meta, shift: false });

  it('regression_702_ctrl_or_meta_held_is_a_shortcut', () => {
    for (const altEntersCharacters of [false, true]) {
      assert.equal(isShortcut(held(true, false, false), altEntersCharacters), true);
      assert.equal(isShortcut(held(false, false, true), altEntersCharacters), true);
      assert.equal(isShortcut(held(true, true, true), altEntersCharacters), true);
      assert.equal(isShortcut(held(false, true, true), altEntersCharacters), true);
    }
  });

  it('regression_702_no_modifier_and_ctrl_with_alt_can_enter_a_character', () => {
    // Ctrl and Alt together is AltGr.
    for (const altEntersCharacters of [false, true]) {
      assert.equal(isShortcut(held(false, false, false), altEntersCharacters), false);
      assert.equal(isShortcut(held(true, true, false), altEntersCharacters), false);
    }
  });

  it('regression_702_alt_alone_is_a_shortcut_except_where_it_enters_characters', () => {
    // Alt with a character key reaches for a menu; on a Mac it is the Option
    // key, which enters characters of the layout.
    assert.equal(isShortcut(held(false, true, false), false), true);
    assert.equal(isShortcut(held(false, true, false), true), false);
  });

  // docent#825: `alt_graph` states AltGr beside the other modifiers; whether a
  // key is a shortcut is read from Ctrl, Alt and Meta as before.
  it('regression_825_altgr_held_leaves_the_shortcut_verdict_as_it_was', () => {
    const either = [false, true];
    for (const ctrl of either) {
      for (const alt of either) {
        for (const meta of either) {
          for (const altEntersCharacters of either) {
            const without = held(ctrl, alt, meta);
            for (const alt_graph of either) {
              assert.equal(
                isShortcut({ ...without, alt_graph }, altEntersCharacters),
                isShortcut(without, altEntersCharacters),
                JSON.stringify({ without, alt_graph, altEntersCharacters }),
              );
            }
          }
        }
      }
    }
    // AltGr as the browser reports it at a key press: Ctrl and Alt not held.
    for (const altEntersCharacters of either) {
      assert.equal(
        isShortcut({ ...held(false, false, false), alt_graph: true }, altEntersCharacters),
        false,
      );
    }
  });
});

describe('modifiersOf', () => {
  // docent#825: the modifiers of an action are the event's own, AltGr among
  // them as the browser reports its state.
  const event = ({ ctrl = false, shift = false, alt = false, meta = false, altGraph = false }) => {
    const asked = [];
    return {
      asked,
      ctrlKey: ctrl,
      shiftKey: shift,
      altKey: alt,
      metaKey: meta,
      getModifierState(name) {
        asked.push(name);
        return name === 'AltGraph' ? altGraph : false;
      },
    };
  };

  it('regression_825_alt_graph_is_the_browser_s_altgraph_state', () => {
    const e = event({ altGraph: true });
    assert.deepEqual(modifiersOf(e), {
      ctrl: false,
      shift: false,
      alt: false,
      meta: false,
      alt_graph: true,
    });
    assert.deepEqual(e.asked, ['AltGraph']);
    assert.equal(modifiersOf(event({})).alt_graph, false);
  });

  it('regression_825_ctrl_and_alt_are_written_as_the_event_reports_them_beside_alt_graph', () => {
    // Nothing is taken from or added to what the event reports.
    const either = [false, true];
    for (const ctrl of either) {
      for (const shift of either) {
        for (const alt of either) {
          for (const meta of either) {
            for (const altGraph of either) {
              assert.deepEqual(
                modifiersOf(event({ ctrl, shift, alt, meta, altGraph })),
                { ctrl, shift, alt, meta, alt_graph: altGraph },
                JSON.stringify({ ctrl, shift, alt, meta, altGraph }),
              );
            }
          }
        }
      }
    }
  });
});

describe('modifiersOf with AltGr held on Windows', () => {
  // docent#862: Chrome on Windows reports a Ctrl and an Alt held with AltGr
  // as the system holds them: at a key press neither, at a pointer action the
  // left Ctrl Windows holds for AltGr. The keys this document saw go down say
  // what the person holds beside it (session format, Modifiers).
  const event = ({ ctrl = false, alt = false, altGraph = true }) => ({
    ctrlKey: ctrl,
    shiftKey: false,
    altKey: alt,
    metaKey: false,
    getModifierState: (name) => name === 'AltGraph' && altGraph,
  });
  const keys = (down, letGo = false) => ({
    windows: true,
    down: new Set(down),
    leftCtrlLetGoWithinAltGr: letGo,
  });
  const written = (ctrl, alt, alt_graph) => ({
    ctrl,
    shift: false,
    alt,
    meta: false,
    alt_graph,
  });
  // As measured on the Danish layout: the key press, then the click.
  const atKey = event({});
  const atClick = event({ ctrl: true });

  it('regression_862_altgr_alone_is_alt_graph_at_a_key_and_at_a_click', () => {
    const altGr = keys(['ControlLeft', 'AltRight']);
    assert.deepEqual(modifiersOf(atKey, altGr), written(false, false, true));
    assert.deepEqual(modifiersOf(atClick, altGr), written(false, false, true));
  });

  it('regression_862_a_left_alt_held_with_altgr_is_alt', () => {
    const altAndAltGr = keys(['AltLeft', 'ControlLeft', 'AltRight']);
    assert.deepEqual(modifiersOf(atKey, altAndAltGr), written(false, true, true));
    assert.deepEqual(modifiersOf(atClick, altAndAltGr), written(false, true, true));
  });

  it('regression_862_a_right_ctrl_held_with_altgr_is_ctrl', () => {
    const ctrlAndAltGr = keys(['ControlRight', 'ControlLeft', 'AltRight']);
    assert.deepEqual(modifiersOf(atKey, ctrlAndAltGr), written(true, false, true));
    assert.deepEqual(modifiersOf(atClick, ctrlAndAltGr), written(true, false, true));
  });

  it('regression_862_a_left_ctrl_with_altgr_is_not_known_and_not_written', () => {
    // A left Ctrl held before AltGr gives the page the same key-down as the
    // one Windows sends in front of AltGr: nothing tells them apart, and
    // nothing unknown is added (ECP-12 states it as a departure).
    const either = keys(['ControlLeft', 'AltRight']);
    assert.deepEqual(modifiersOf(atClick, either), written(false, false, true));
  });

  it('regression_862_a_left_ctrl_let_go_within_altgr_leaves_the_right_alt_as_alt', () => {
    // Windows lets go of its own left Ctrl with the person's, and gives the
    // program the right Alt as an Alt, as the desktop writes it.
    const letGo = keys(['AltRight'], true);
    assert.deepEqual(modifiersOf(atKey, letGo), written(false, true, false));
    assert.deepEqual(modifiersOf(event({}), letGo), written(false, true, false));
    // A right Ctrl held with it stays Ctrl.
    assert.deepEqual(
      modifiersOf(atKey, keys(['ControlRight', 'AltRight'], true)),
      written(true, true, false),
    );
  });

  it('regression_862_without_altgr_or_off_windows_the_event_s_report_is_written', () => {
    const ctrlAndAlt = event({ ctrl: true, alt: true, altGraph: false });
    assert.deepEqual(
      modifiersOf(ctrlAndAlt, keys(['ControlLeft', 'AltLeft'])),
      written(true, true, false),
    );
    const elsewhere = { ...keys(['AltLeft', 'AltRight'], true), windows: false };
    assert.deepEqual(modifiersOf(atClick, elsewhere), written(true, false, true));
  });

  describe('leftCtrlLetGoWithinAltGr', () => {
    const key = (type, code, repeat = false) => ({ type, code, repeat });

    it('regression_862_a_left_ctrl_up_with_altgr_held_is_noted_until_the_right_alt_is_let_go', () => {
      const none = new Set();
      const held = new Set(['AltRight']);
      // Up with the right Alt seen down and not up.
      assert.equal(leftCtrlLetGoWithinAltGr(false, key('keyup', 'ControlLeft'), held), true);
      // Without it, and for a right Ctrl, nothing is noted: a right Alt this
      // document did not see go down says nothing of what Windows holds.
      assert.equal(leftCtrlLetGoWithinAltGr(false, key('keyup', 'ControlLeft'), none), false);
      assert.equal(leftCtrlLetGoWithinAltGr(false, key('keyup', 'ControlRight'), held), false);
      // Other keys and a held right Alt's repeat leave it as it was.
      assert.equal(leftCtrlLetGoWithinAltGr(true, key('keydown', 'KeyE'), held), true);
      assert.equal(leftCtrlLetGoWithinAltGr(true, key('keydown', 'AltRight', true), held), true);
      // The right Alt let go, or pressed anew, ends it.
      assert.equal(leftCtrlLetGoWithinAltGr(true, key('keyup', 'AltRight'), held), false);
      assert.equal(leftCtrlLetGoWithinAltGr(true, key('keydown', 'AltRight'), held), false);
    });
  });

  describe('altWaitingAlone', () => {
    const down = (code, key = 'Alt', held = {}) => ({
      type: 'keydown',
      code,
      key,
      repeat: false,
      ctrlKey: false,
      shiftKey: false,
      metaKey: false,
      ...held,
    });
    const up = (code) => ({ type: 'keyup', code, key: 'Alt', repeat: false });
    const none = new Set();

    it('regression_759_an_alt_pressed_with_no_other_modifier_held_waits_until_it_is_let_go', () => {
      assert.equal(altWaitingAlone(null, down('AltLeft'), none), 'AltLeft');
      assert.equal(altWaitingAlone(null, down('AltRight'), none), 'AltRight');
      // Its release ends the wait; the caller reads the wait before it.
      assert.equal(altWaitingAlone('AltLeft', up('AltLeft'), none), null);
    });

    it('an alt pressed with ctrl, shift, meta or the other alt held does not wait', () => {
      for (const held of [{ ctrlKey: true }, { shiftKey: true }, { metaKey: true }]) {
        assert.equal(altWaitingAlone(null, down('AltLeft', 'Alt', held), none), null);
      }
      assert.equal(altWaitingAlone(null, down('AltRight'), new Set(['AltLeft'])), null);
      // And it ends the wait of the Alt pressed before it.
      assert.equal(altWaitingAlone('AltLeft', down('AltRight'), new Set(['AltLeft'])), null);
    });

    it('the right alt as altgr does not wait', () => {
      assert.equal(altWaitingAlone(null, down('AltRight', 'AltGraph'), none), null);
    });

    it('any other key press ends the wait, and the repeats of the held alt do not', () => {
      assert.equal(altWaitingAlone('AltLeft', down('KeyF', 'f'), none), null);
      assert.equal(altWaitingAlone('AltLeft', down('ShiftLeft', 'Shift'), none), null);
      const repeat = { ...down('AltLeft'), repeat: true };
      assert.equal(altWaitingAlone('AltLeft', repeat, none), 'AltLeft');
      // A repeat starts no wait either: the press it repeats did not wait.
      assert.equal(altWaitingAlone(null, repeat, none), null);
    });

    it('the release of another key leaves the wait as it was', () => {
      assert.equal(altWaitingAlone('AltLeft', up('KeyA'), none), 'AltLeft');
      assert.equal(altWaitingAlone('AltLeft', up('AltRight'), none), 'AltLeft');
    });
  });
});

describe('isSensitiveElement', () => {
  const elements = [
    createElement('input', { type: 'password' }),
    createElement('input', { type: 'PASSWORD' }),
    createElement('input', { type: 'text', autocomplete: 'cc-number' }),
    createElement('input', { type: 'text', autocomplete: ' CC-CSC ' }),
    createElement('input', { type: 'text', autocomplete: 'cc-exp' }),
    createElement('input', { type: 'text', autocomplete: 'cc-exp-month' }),
    createElement('input', { type: 'text', autocomplete: 'cc-exp-year' }),
    createElement('input', { type: 'text', autocomplete: 'email' }),
    createElement('input', { type: 'text', name: 'card_number' }),
    createElement('input', { type: 'text', name: 'city' }),
    createElement('input', { type: 'text', id: 'cvv' }),
    createElement('input', { type: 'text', id: 'postcode' }),
    createElement('div', { id: 'otp' }),
    createElement('div', { id: 'footer' }),
    createElement('div', { role: 'textbox', name: 'api-key' }),
    createElement('textarea', { name: 'notes' }),
    createElement('button', { name: 'show-password' }),
    createElement('input', { type: 'text', autocomplete: 'billing cc-number' }),
    createElement('input', { type: 'text', autocomplete: 'section-a shipping CC-EXP' }),
    createElement('input', { type: 'text', autocomplete: 'new-password' }),
    createElement('input', { type: 'text', autocomplete: 'one-time-code' }),
    createElement('input', { type: 'text', autocomplete: 'billing street-address' }),
    createElement('input', { type: 'text', name: 'cardExpiry' }),
    createElement('input', { type: 'text', id: 'security-code' }),
  ];

  it('regression_702_the_recorder_and_the_worker_find_the_same_elements_sensitive', () => {
    // The worker tests the description the recorder sends; the recorder tests
    // the element, before it writes anything about a key pressed on it.
    for (const el of elements) {
      const described = describeElement(el);
      assert.equal(isSensitiveElement(el), isSensitiveField(described), JSON.stringify(described));
    }
    assert.equal(isSensitiveElement(elements[0]), true);
    assert.equal(isSensitiveElement(elements[9]), false);
    assert.equal(isSensitiveElement(elements[12]), true);
  });

  it('regression_noissue_the_recorder_reads_the_autocomplete_value_as_tokens', () => {
    for (const i of [17, 18, 19, 20, 22, 23]) {
      assert.equal(isSensitiveElement(elements[i]), true, String(i));
    }
    assert.equal(isSensitiveElement(elements[21]), false);
  });

  it('regression_702_the_recorder_holds_the_shared_rule_s_own_patterns', () => {
    assert.deepEqual([...SENSITIVE_AUTOCOMPLETE].sort(), [...SHARED_AUTOCOMPLETE].sort());
    assert.equal(String(SENSITIVE_NAME_RE), String(SHARED_NAME_RE));
  });

  it('regression_noissue_the_recorder_tells_an_expiry_as_the_shared_rule_does', () => {
    // The two copies hold one source text. The mutation run's instrumenter
    // rewrites the recorder's copy, so there the text differs by construction
    // and the behavior check below carries the comparison alone.
    if (!String(isExpiryName).includes('stryMutAct_')) {
      assert.equal(String(isExpiryName), String(sharedIsExpiryName));
      assert.equal(String(isCardNumberOrCodeName), String(sharedIsCardNumberOrCodeName));
      assert.equal(String(nameWords), String(sharedNameWords));
      assert.equal(String(isOneTimeCodeName), String(sharedIsOneTimeCodeName));
    }
    for (const text of [
      'billingExpiry',
      'exp_mmyy',
      'cardNumber',
      'cvn',
      'card_no',
      'scorecard_no',
      'card_code',
      'security_code',
      'otp_code',
      'otpcode',
      'resend_otp',
      'risk_factor_code',
      'passport_expiry_date',
      'URLField2',
    ]) {
      assert.deepEqual(nameWords(text), sharedNameWords(text), text);
      assert.deepEqual(nameWords(text, false), sharedNameWords(text, false), text);
      assert.equal(isExpiryName(text), sharedIsExpiryName(text), text);
      assert.equal(isCardNumberOrCodeName(text), sharedIsCardNumberOrCodeName(text), text);
      assert.equal(isOneTimeCodeName(text), sharedIsOneTimeCodeName(text), text);
    }
    for (const name of [
      'billingExpiry',
      'payment[exp_month]',
      'exp_mmyy',
      'years_exp',
      'cardExpand',
    ]) {
      const el = { getAttribute: (a) => (a === 'name' ? name : null) };
      assert.equal(isSensitiveElement(el), isSensitiveField({ name }), name);
    }
  });

  it('regression_noissue_the_recorder_masks_a_one_time_code_by_its_name_and_id', () => {
    for (const attr of ['name', 'id']) {
      for (const v of ['otp_code', 'verificationCode', '2FA code']) {
        const el =
          attr === 'id'
            ? { id: v, getAttribute: () => null }
            : { getAttribute: (a) => (a === 'name' ? v : null) };
        assert.equal(isSensitiveElement(el), true, `${attr}=${v}`);
      }
    }
    assert.equal(
      isSensitiveElement({ getAttribute: (a) => (a === 'name' ? 'resend_otp' : null) }),
      false,
    );
  });

  it('regression_702_no_element_is_not_sensitive', () => {
    assert.equal(isSensitiveElement(null), false);
  });
});

describe('takesNoTypedText', () => {
  const elements = [
    createElement('button'),
    createElement('a'),
    createElement('summary'),
    createElement('div'),
    createElement('select'),
    createElement('textarea'),
    createElement('input', { type: 'text' }),
    createElement('input', { type: 'password' }),
    ...NON_ENTRY_INPUT_TYPES.map((type) => createElement('input', { type })),
    ...[
      'button',
      'checkbox',
      'link',
      'menuitem',
      'menuitemcheckbox',
      'menuitemradio',
      'radio',
      'switch',
      'tab',
      'TAB',
      'option',
      'textbox',
      'listbox',
    ].map((role) => createElement('div', { role })),
  ];

  it('regression_702_the_recorder_and_the_worker_agree_on_the_controls_that_take_no_typed_text', () => {
    for (const el of elements) {
      const described = describeElement(el);
      assert.equal(
        takesNoTypedText(el),
        workerTakesNoTypedText(described),
        JSON.stringify(described),
      );
    }
    assert.equal(takesNoTypedText(elements[0]), true);
    assert.equal(takesNoTypedText(elements[3]), false);
    assert.equal(takesNoTypedText(elements[4]), false);
  });

  it('regression_702_the_recorder_and_the_worker_hold_the_same_lists', () => {
    // A tag, role or input type added to one copy only fails here.
    assert.deepEqual([...NON_ENTRY_INPUT_TYPES].sort(), [...WORKER_NON_TEXT_INPUT_TYPES].sort());
    assert.deepEqual([...NON_TEXT_TAGS].sort(), [...WORKER_NON_TEXT_TAGS].sort());
    assert.deepEqual([...NON_TEXT_ROLES].sort(), [...WORKER_NON_TEXT_ROLES].sort());
  });

  it('regression_702_the_worker_s_shortcut_test_is_the_recorder_s', () => {
    const either = [false, true];
    for (const ctrl of either) {
      for (const alt of either) {
        for (const meta of either) {
          for (const [altEntersCharacters, alt_graph] of [
            [false, false],
            [false, true],
            [true, false],
            [true, true],
          ]) {
            // docent#825: with AltGr held too.
            const modifiers = { ctrl, alt, meta, shift: false, alt_graph };
            assert.equal(
              keyEntersText({ type: 'key', key: 'a', modifiers }, altEntersCharacters),
              !isShortcut(modifiers, altEntersCharacters),
              JSON.stringify({ modifiers, altEntersCharacters }),
            );
          }
        }
      }
    }
  });

  it('regression_702_no_element_takes_typed_text_for_all_the_rule_knows', () => {
    assert.equal(takesNoTypedText(null), false);
  });
});

describe('keyActionName', () => {
  // Regression: #695 — https://github.com/Arsarneq/docent/issues/695
  it('regression_695_a_space_is_named_Space_and_every_other_key_as_the_browser_names_it', () => {
    assert.equal(keyActionName(' '), 'Space');
    for (const key of ['Enter', 'a', 'A', 'F5', 'Backspace', 'Dead']) {
      assert.equal(keyActionName(key), key);
    }
  });
});
