/**
 * recorder-logic.js — Pure logic extracted from recorder.js
 *
 * Contains the selector-derivation, locator-measurement, and element-description
 * logic so it can be unit-tested without a real browser DOM.
 *
 * These functions accept a DOM-like element interface:
 * - el.id: string
 * - el.tagName: string (uppercase for HTML; case-preserved for foreign elements)
 * - el.namespaceURI: string | undefined
 * - el.type: string | null
 * - el.parentElement: element | null
 * - el.children: element[] (siblings via parentElement.children)
 * - el.getAttribute(name): string | null
 * - el.innerText: string | undefined
 * - el.value: string | undefined
 * - el.ownerDocument: { body, querySelectorAll(sel) } | undefined — the
 *   measurement root; when absent (legacy doubles), match statistics are
 *   simply not measured and selector derivation degrades to the structural path.
 *
 * The block between the BEGIN/END MIRRORED markers below is duplicated verbatim
 * (minus `export `, plus two spaces of indentation) inside the recorder.js IIFE,
 * because content scripts cannot import modules. A parity unit test asserts the
 * two copies are textually identical — edit BOTH files together, inside the
 * markers only.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 */
// Governance declared in scripts/area-map.json (see its declared-governance entry): the element descriptions and locator candidates derived here are .docent.json fields; the per-platform schemas are authoritative for field semantics.

/**
 * List of interactive element selectors used to find the best click target.
 */
export const INTERACTIVE_SELECTORS = [
  'a',
  'button',
  'label',
  'select',
  '[role="button"]',
  '[role="option"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="listitem"]',
  '[role="tab"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="treeitem"]',
  '[role="gridcell"]',
  'input[type="submit"]',
  'input[type="button"]',
  'input[type="checkbox"]',
  'input[type="radio"]',
  'input[type="reset"]',
].join(', ');

// -- BEGIN MIRRORED CAPTURE LOGIC (two-copy: recorder.js <-> recorder-logic.js; parity-tested) --

/**
 * Test-hook attributes recognised for the `test_id` locator strategy, in
 * precedence order — the first attribute present on the element wins and is
 * recorded in the entry's `attribute` field. A fixed list by design; the
 * emitted entry always says which attribute matched.
 */
export const TEST_ID_ATTRS = ['data-testid', 'data-test', 'data-test-id', 'data-qa', 'data-cy'];

/**
 * Cost cap for measuring the `text` strategy: reading `innerText` forces
 * layout per element, so when more than this many same-tag elements exist the
 * text candidate ships value-only (pair absent = not measured — the schema's
 * cheapness rule).
 */
export const TEXT_MEASURE_MAX = 100;

/**
 * Hard cap on uniqueness probes per selector derivation. Typical pages resolve
 * in 1-3 probes; past the cap, derivation jumps straight to the positional
 * fallback path.
 */
export const MAX_UNIQUENESS_PROBES = 25;

/**
 * Escape a string for use as a CSS identifier (e.g. in `#id` selectors),
 * per the CSSOM "serialize an identifier" algorithm — the same algorithm as
 * the browser's native CSS.escape(). Hand-rolled in BOTH copies so the two
 * files stay byte-identical and Node tests exercise the exact shipped code
 * (a digit-leading id like "123abc" must serialize as "\31 23abc"; the old
 * regex escape produced the invalid selector "#123abc", which throws).
 *
 * @param {string} value
 * @returns {string}
 */
export function cssEscape(value) {
  const s = String(value);
  const first = s.charCodeAt(0);
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code === 0x0000) {
      out += '�';
      continue;
    }
    if (
      (code >= 0x0001 && code <= 0x001f) ||
      code === 0x007f ||
      (i === 0 && code >= 0x0030 && code <= 0x0039) ||
      (i === 1 && code >= 0x0030 && code <= 0x0039 && first === 0x002d)
    ) {
      out += `\\${code.toString(16)} `;
      continue;
    }
    if (i === 0 && s.length === 1 && code === 0x002d) {
      out += `\\${s.charAt(i)}`;
      continue;
    }
    if (
      code >= 0x0080 ||
      code === 0x002d ||
      code === 0x005f ||
      (code >= 0x0030 && code <= 0x0039) ||
      (code >= 0x0041 && code <= 0x005a) ||
      (code >= 0x0061 && code <= 0x007a)
    ) {
      out += s.charAt(i);
      continue;
    }
    out += `\\${s.charAt(i)}`;
  }
  return out;
}

/**
 * Escape a string for use inside a double-quoted CSS attribute value,
 * e.g. `[data-testid="…"]`.
 *
 * @param {string} value
 * @returns {string}
 */
export function cssString(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\a ');
}

/**
 * The CSS type selector for an element: lower-cased for HTML-namespace
 * elements, case-preserved for foreign (e.g. SVG) elements — CSS matches
 * foreign type selectors case-sensitively, so `clipPath` must stay `clipPath`.
 *
 * @param {object} el — DOM-like element
 * @returns {string}
 */
export function tagSelectorFor(el) {
  const ns = el.namespaceURI;
  return ns && ns !== 'http://www.w3.org/1999/xhtml' ? el.tagName : el.tagName.toLowerCase();
}

/**
 * Docent's stated text-normalization predicate: leading/trailing whitespace
 * removed, internal whitespace runs collapsed to single spaces.
 *
 * @param {string} s
 * @returns {string}
 */
export function normalizeText(s) {
  return String(s).trim().replace(/\s+/g, ' ');
}

/**
 * THE single measurement path for locator match statistics and selector
 * uniqueness probes: evaluate `selector` against the element's document root
 * (standard non-piercing matching, document order) and report how many
 * elements matched and where the acted-on element sits among them.
 *
 * Returns null when not measurable: no queryable document (legacy doubles),
 * an invalid selector (querySelectorAll throws), or a zero-count result —
 * the schema's minimum for match_count is 1, and an absent pair means
 * "not measured, never a guess". Zero counts arise for shadow-tree targets,
 * which document-rooted non-piercing matching cannot see.
 *
 * @param {object|null} doc — the element's ownerDocument (or a test double)
 * @param {string} selector
 * @param {object} el — the acted-on element
 * @returns {{ match_count: number, match_index: number|null } | null}
 */
export function matchStats(doc, selector, el) {
  if (!doc || typeof doc.querySelectorAll !== 'function') return null;
  let list;
  try {
    list = doc.querySelectorAll(selector);
  } catch {
    return null;
  }
  if (!list || list.length === 0) return null;
  const i = Array.prototype.indexOf.call(list, el);
  return { match_count: list.length, match_index: i === -1 ? null : i };
}

/**
 * The per-level selector segment, most-semantic first: `#id`, else
 * `tag[test-attr="value"]` for the first present test-hook attribute,
 * else the plain type selector.
 *
 * @param {object} node — DOM-like element
 * @returns {string}
 */
export function segmentFor(node) {
  if (node.id) return `#${cssEscape(node.id)}`;
  const tag = tagSelectorFor(node);
  for (const attr of TEST_ID_ATTRS) {
    const v = node.getAttribute?.(attr);
    if (v) return `${tag}[${attr}="${cssString(v)}"]`;
  }
  return tag;
}

/**
 * Append `:nth-of-type(n)` to a segment when the node has same-tag siblings
 * (position is meaningful only then). Id segments never take a position —
 * an id is already the strongest anchor a level can have.
 *
 * @param {object} node — DOM-like element
 * @param {string} seg — the segment from segmentFor(node)
 * @returns {string}
 */
export function withNthOfType(node, seg) {
  if (seg.startsWith('#')) return seg;
  const siblings = Array.from(node.parentElement?.children ?? []).filter(
    (c) => c.tagName === node.tagName,
  );
  return siblings.length > 1 ? `${seg}:nth-of-type(${siblings.indexOf(node) + 1})` : seg;
}

/**
 * Build a CSS selector for an element — uniqueness-aware (docent#172).
 *
 * Tier 1: walk up from the element toward document.body, one level at a time,
 * building a path of semantic segments (id / test-attribute / tag) and probing
 * for uniqueness after each level — stop deepening the moment the path
 * uniquely selects the element. A level with a UNIQUE id pins its subtree
 * (ancestors above it can never shrink the match set), so the walk stops
 * there; a duplicated id is walked past.
 * Tier 2: only if no semantic path was unique, refine ambiguous levels with
 * `:nth-of-type`, deepest first, probing after each — position is strictly
 * the last resort.
 * Tier 3: nothing unique (or no queryable document): the fully positional
 * path — still a faithful observation of where the element sat.
 *
 * Uniqueness means `match_count === 1 && match_index === 0`: the `list[0] ===
 * el` half is load-bearing — it makes it impossible to return a "unique"
 * selector that actually selects a DIFFERENT element (e.g. for shadow-tree
 * targets, which document-scoped matching cannot see).
 *
 * The walk is bounded by document.body; the element being body itself yields
 * the fixed name `'body'`, never an empty string.
 *
 * @param {object} el — DOM-like element
 * @returns {string} CSS selector
 */
export function selectorFor(el) {
  const doc = el.ownerDocument ?? null;
  const body = doc ? (doc.body ?? null) : null;
  if (body && el === body) return 'body';

  const isOnly = (sel) => {
    const s = matchStats(doc, sel, el);
    return !!s && s.match_count === 1 && s.match_index === 0;
  };

  const semantic = [];
  const positional = [];
  let node = el;
  let probes = 0;

  while (node && node !== body) {
    const seg = segmentFor(node);
    semantic.unshift(seg);
    positional.unshift(withNthOfType(node, seg));
    if (probes++ < MAX_UNIQUENESS_PROBES && isOnly(semantic.join(' > '))) {
      return semantic.join(' > ');
    }
    if (node.id) {
      const idStats = matchStats(doc, `#${cssEscape(node.id)}`, node);
      if (!idStats || idStats.match_count === 1) break;
    }
    node = node.parentElement;
  }

  const mixed = semantic.slice();
  for (let i = mixed.length - 1; i >= 0; i--) {
    if (positional[i] === semantic[i]) continue;
    mixed[i] = positional[i];
    if (probes++ < MAX_UNIQUENESS_PROBES && isOnly(mixed.join(' > '))) {
      return mixed.join(' > ');
    }
  }

  return positional.join(' > ');
}

/**
 * Whether an element's shown text holds what a person entered: a textarea, an
 * editable region, an element holding an editable region, whose innerText
 * the browser builds from that region's text, or a part switched off inside
 * an editable region, which sits among what the person entered. An input's
 * entry is never in innerText.
 */
function holdsEnteredText(el) {
  if (el.tagName === 'TEXTAREA' || el.isContentEditable === true) return true;
  for (let up = el.parentElement; up; up = up.parentElement) {
    if (up.isContentEditable === true) return true;
  }
  const regions = el.querySelectorAll?.('[contenteditable]') ?? [];
  return Array.prototype.some.call(regions, (region) => region.isContentEditable === true);
}

/**
 * Build the element's locator candidates (docent#132): observed facts about
 * how the element could be addressed, each with the measured
 * match_count/match_index pair where cheap to measure (absent = not
 * measured). Entries follow the schema's declaration order; empty-valued
 * candidates are omitted.
 *
 * The `text` value is the element's rendered text only (never a form
 * control's value — not rendered text, so typed secrets cannot enter
 * locators), emitted only when non-empty and at most 100 chars normalized;
 * its statistics count same-tag elements with equal normalized text,
 * reusing the tag_name query's NodeList (zero extra queries).
 *
 * @param {object} el — DOM-like element
 * @param {string} selector — the derived CSS selector (measured as the css entry)
 * @returns {object[]} locator entries (possibly empty)
 */
export function buildLocators(el, selector) {
  const doc = el.ownerDocument ?? null;
  const locators = [];
  const add = (entry, stats) => {
    if (stats) {
      entry.match_count = stats.match_count;
      entry.match_index = stats.match_index;
    }
    locators.push(entry);
  };

  if (el.id) {
    // Attribute-equality selector, NOT getElementById: duplicate ids are
    // illegal-but-common and the whole point is counting them.
    add({ strategy: 'id', value: el.id }, matchStats(doc, `[id="${cssString(el.id)}"]`, el));
  }

  for (const attr of TEST_ID_ATTRS) {
    const v = el.getAttribute?.(attr);
    if (v) {
      add(
        { strategy: 'test_id', attribute: attr, value: v },
        matchStats(doc, `[${attr}="${cssString(v)}"]`, el),
      );
      break;
    }
  }

  const nameVal = el.getAttribute?.('name');
  if (nameVal) {
    add(
      { strategy: 'name', value: nameVal },
      matchStats(doc, `[name="${cssString(nameVal)}"]`, el),
    );
  }

  const tagSel = tagSelectorFor(el);
  let tagList = null;
  if (doc && typeof doc.querySelectorAll === 'function') {
    try {
      tagList = doc.querySelectorAll(tagSel);
    } catch {
      tagList = null;
    }
  }
  {
    let stats = null;
    if (tagList && tagList.length > 0) {
      const i = Array.prototype.indexOf.call(tagList, el);
      stats = { match_count: tagList.length, match_index: i === -1 ? null : i };
    }
    add({ strategy: 'tag_name', value: tagSel }, stats);
  }

  // A textarea's or an editable region's text is what a person entered there,
  // and an element holding an editable region shows that text in its own.
  const rawText = holdsEnteredText(el) ? null : el.innerText;
  if (rawText != null) {
    const textVal = normalizeText(rawText);
    if (textVal && textVal.length <= 100) {
      let stats = null;
      if (tagList && tagList.length > 0 && tagList.length <= TEXT_MEASURE_MAX) {
        const matches = [];
        for (let i = 0; i < tagList.length; i++) {
          if (normalizeText(tagList[i].innerText ?? '') === textVal) matches.push(tagList[i]);
        }
        if (matches.length > 0) {
          const idx = matches.indexOf(el);
          stats = { match_count: matches.length, match_index: idx === -1 ? null : idx };
        }
      }
      add({ strategy: 'text', value: textVal }, stats);
    }
  }

  for (const [strategy, attr] of [
    ['placeholder', 'placeholder'],
    ['title', 'title'],
    ['alt_text', 'alt'],
  ]) {
    const v = el.getAttribute?.(attr);
    if (v) add({ strategy, value: v }, matchStats(doc, `[${attr}="${cssString(v)}"]`, el));
  }

  if (selector) add({ strategy: 'css', value: selector }, matchStats(doc, selector, el));

  return locators;
}

/**
 * The language the application declares for an element (session-format's
 * `language` row states the rule): the `lang` attribute of the nearest element
 * at or above `el` that carries one, as written, the empty value included. A
 * shadow tree's top takes its host's declaration, as HTML resolves a node's
 * language; the walk ends at the top of the element's own document.
 *
 * @param {object} el — DOM-like element
 * @returns {string|null} the attribute's value, or null when none declares one
 */
export function declaredLanguage(el) {
  let node = el;
  while (node) {
    const lang = node.getAttribute?.('lang');
    if (lang != null) return lang;
    node = node.parentElement ?? node.parentNode?.host ?? null;
  }
  return null;
}

/**
 * Describe a DOM element for capture output, including its locator
 * candidates. The selector is derived once and reused as the css entry.
 *
 * @param {object} el — DOM-like element
 * @returns {object} element description
 */
export function describeElement(el) {
  const isPassword = el.type === 'password';
  const selector = selectorFor(el);
  const locators = buildLocators(el, selector);
  return {
    tag: el.tagName,
    id: el.id || null,
    name: el.getAttribute?.('name') || null,
    role: el.getAttribute?.('role') || null,
    type: el.getAttribute?.('type') || null,
    // Captured so the service worker can flag sensitive payment fields via the
    // shared field-sensitivity util, on the description it stores.
    autocomplete: el.getAttribute?.('autocomplete') || null,
    language: declaredLanguage(el),
    // Never the text a person entered: an input's shows none, and a textarea's,
    // an editable region's or an element's holding one is left out.
    text:
      isPassword || holdsEnteredText(el)
        ? null
        : (el.innerText ?? el.value ?? '').trim().slice(0, 100) || null,
    selector,
    // Password value is masked at the type site; mark the element redacted.
    ...(isPassword && { redacted: true }),
    ...(locators.length > 0 && { locators }),
  };
}

/**
 * The modifier keys that do nothing pressed alone. One pressed alone is no key
 * press to write: an action states the modifiers held at it. The Meta key is
 * not among them: the system acts on its press by itself, so it is written.
 */
export const MODIFIER_KEYS = ['Shift', 'Control', 'Alt', 'AltGraph'];

/** The `input` types that hold no entry: controls recorded by what is done to them. */
export const NON_ENTRY_INPUT_TYPES = [
  // each recorded by its click, its key or its dialog
  'button',
  'checkbox',
  'file',
  'image',
  'radio',
  'reset',
  'submit',
];

/**
 * Whether typing can become the element's text: a `textarea`, an `input` that
 * holds an entry, or editable content. Only there can a typing key turn out
 * to be text, which the field's `type` records.
 *
 * @param {object|null} el — DOM-like element
 * @returns {boolean}
 */
export function mayTakeText(el) {
  if (!el) return false;
  if (el.isContentEditable === true) return true;
  if (el.tagName === 'TEXTAREA') return true;
  return el.tagName === 'INPUT' && !NON_ENTRY_INPUT_TYPES.includes(el.type);
}

/** The `input` types the person fills part by part: the date and time fields. */
export const PART_ENTRY_INPUT_TYPES = ['date', 'datetime-local', 'month', 'time', 'week'];

/**
 * Whether the element takes its text part by part and holds no value until
 * the parts make one: the browser reports no text for a key typed into it
 * before that, so the keys of a whole run are known to be text only together.
 *
 * @param {object|null} el — DOM-like element
 * @returns {boolean}
 */
export function takesTextByParts(el) {
  return !!el && el.tagName === 'INPUT' && PART_ENTRY_INPUT_TYPES.includes(el.type);
}

/**
 * What a key press is, by its key value (#702):
 *
 *   - `modifier`: Shift, Ctrl, Alt or AltGr. Pressed alone it is no press to
 *     write: an action states the modifiers held at it;
 *   - `composed`: a key the input method takes (`Process`, an empty key
 *     value, or any key pressed while a composition is open), whose text
 *     arrives as the composition;
 *   - `character`: a key whose value is one character, or a dead key. It is
 *     text where a field takes it, which is known only after the press (the
 *     recorder's waiting presses), and a `key` everywhere else;
 *   - `named`: every other key (Enter, Backspace, F2, Meta).
 *
 * @param {string} key — the event's key value
 * @param {boolean} isComposing — whether a composition is open at the press,
 *   or the input method took the key (the browser reports key code 229)
 * @returns {'modifier'|'composed'|'character'|'named'}
 */
export function keyPressKind(key, isComposing) {
  if (MODIFIER_KEYS.includes(key)) return 'modifier';
  if (isComposing || key === '' || key === 'Process') return 'composed';
  return key === 'Dead' || [...key].length === 1 ? 'character' : 'named';
}

/**
 * Whether the modifiers held make a character key a shortcut that enters no
 * character: Meta, Ctrl without Alt, or Alt without Ctrl. Ctrl and Alt
 * together is AltGr, which enters characters of the layout. Alt alone reaches
 * for a menu, except on a Mac, where it is the Option key and enters
 * characters: `altEntersCharacters` says which.
 *
 * @param {{ctrl: boolean, alt: boolean, meta: boolean}} modifiers
 * @param {boolean} altEntersCharacters — whether Alt alone enters characters
 * @returns {boolean}
 */
export function isShortcut(modifiers, altEntersCharacters) {
  if (modifiers.meta) return true;
  if (modifiers.ctrl) return !modifiers.alt;
  return modifiers.alt && !altEntersCharacters;
}

/**
 * The modifiers held at a trusted key, mouse or drag event (#239), each as the
 * event reports it; `alt_graph` is the browser's AltGraph state (#825).
 * Whether a key is a shortcut is read from Ctrl, Alt and Meta alone
 * (`isShortcut`).
 *
 * @param {{ctrlKey: boolean, shiftKey: boolean, altKey: boolean, metaKey: boolean,
 *   getModifierState(key: string): boolean}} e — the event
 * @returns {{ctrl: boolean, shift: boolean, alt: boolean, meta: boolean, alt_graph: boolean}}
 */
export function modifiersOf(e) {
  return {
    ctrl: e.ctrlKey,
    shift: e.shiftKey,
    alt: e.altKey,
    meta: e.metaKey,
    alt_graph: e.getModifierState('AltGraph'),
  };
}

/**
 * The `autocomplete` tokens and the name pattern of a sensitive element: a
 * copy of the shared rule's (`shared/lib/field-sensitivity.js`), which a
 * content script cannot import. A test holds the two equal.
 */
export const SENSITIVE_AUTOCOMPLETE = [
  // the payment fields
  'cc-number',
  'cc-csc',
  'cc-exp',
  'cc-exp-month',
  'cc-exp-year',
];
export const SENSITIVE_NAME_RE =
  /card.?number|cardnum|ccnum|credit.?card|cvv|cvc|csc|ssn|social.?security|routing|iban|sort.?code|account.?number|api.?key|secret|passw|pwd|\botp\b|tax.?id/i;

/**
 * Whether what is typed on the element is sensitive, by the shared rule the
 * service worker applies to the element's description. The recorder applies
 * it to the element itself, before it writes a key press: a character key
 * pressed on such an element is never written under its own name, as a `key`
 * or among the keys held at a later action.
 *
 * @param {object|null} el — DOM-like element
 * @returns {boolean}
 */
export function isSensitiveElement(el) {
  if (!el) return false;
  const attribute = (name) => el.getAttribute?.(name) || '';
  if (el.type === 'password' || attribute('type').toLowerCase() === 'password') return true;
  const autocomplete = attribute('autocomplete').trim().toLowerCase();
  if (SENSITIVE_AUTOCOMPLETE.includes(autocomplete)) return true;
  return SENSITIVE_NAME_RE.test(attribute('name')) || SENSITIVE_NAME_RE.test(el.id || '');
}

/** The tags and roles of the controls a key presses or toggles, whatever they are named. */
export const NON_TEXT_TAGS = ['A', 'BUTTON', 'SUMMARY'];
export const NON_TEXT_ROLES = [
  'button',
  'checkbox',
  'link',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'radio',
  'switch',
  'tab',
];

/**
 * Whether a key pressed on the element presses or toggles it and enters no
 * text: the rule the service worker applies to the element's description
 * (`lib/redaction-logic.js`). A test holds the two equal.
 *
 * @param {object|null} el — DOM-like element
 * @returns {boolean}
 */
export function takesNoTypedText(el) {
  if (!el) return false;
  const tag = String(el.tagName || '').toUpperCase();
  if (NON_TEXT_TAGS.includes(tag)) return true;
  const type = String(el.getAttribute?.('type') || '').toLowerCase();
  if (tag === 'INPUT' && NON_ENTRY_INPUT_TYPES.includes(type)) return true;
  return NON_TEXT_ROLES.includes(String(el.getAttribute?.('role') || '').toLowerCase());
}

/**
 * The name a key press is written under: the browser's key value, a space as
 * `Space`, as the schema names it (#695).
 *
 * @param {string} key — the event's key value
 * @returns {string}
 */
export function keyActionName(key) {
  return key === ' ' ? 'Space' : key;
}

// -- END MIRRORED CAPTURE LOGIC --

/**
 * Determine whether a scroll event should be captured.
 * Only significant scrolls (>200px in either axis) are recorded.
 *
 * @param {number} startY — scrollTop at scroll start
 * @param {number} startX — scrollLeft at scroll start
 * @param {number} endY — scrollTop at scroll end
 * @param {number} endX — scrollLeft at scroll end
 * @returns {{ capture: boolean, deltaY: number, deltaX: number }}
 */
export function shouldCaptureScroll(startY, startX, endY, endX) {
  const deltaY = Math.abs(endY - startY);
  const deltaX = Math.abs(endX - startX);
  return {
    capture: deltaY > 200 || deltaX > 200,
    deltaY: endY - startY,
    deltaX: endX - startX,
  };
}
