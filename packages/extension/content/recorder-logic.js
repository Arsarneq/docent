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
 * Returns null when not measurable: no queryable document (legacy doubles) or
 * an invalid selector (querySelectorAll throws). A selector that matched
 * nothing is measured: `{ match_count: 0, match_index: null }`, which
 * {@link buildLocators} writes as `match_index: null` with no `match_count`
 * (the format's measured zero). Zero counts arise for shadow-tree targets,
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
  if (!list) return null;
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
      if (!idStats || idStats.match_count <= 1) break;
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
 * The roles a `role` attribute can give an element, and the roles that take
 * no name: the first token of the attribute found in either list decides.
 * The session-format document ("Role, name and label on the extension") is
 * the home of these lists, of the table below and of the naming rules.
 */
const NAMED_ROLES =
  'alert alertdialog application article banner blockquote button cell checkbox columnheader combobox complementary contentinfo definition dialog directory document feed figure form grid gridcell group heading img link list listbox listitem log main marquee math menu menubar menuitem menuitemcheckbox menuitemradio meter navigation note option progressbar radio radiogroup region row rowgroup rowheader scrollbar search searchbox separator slider spinbutton status switch tab table tablist tabpanel term textbox time timer toolbar tooltip tree treegrid treeitem'.split(
    ' ',
  );
const UNNAMED_ROLES =
  'caption code deletion emphasis generic insertion none paragraph presentation strong subscript superscript'.split(
    ' ',
  );

/** The role each tag gives by itself; `input`, `a`, `area`, `img`, `select`, `td` and `th` are decided in `roleOf`. */
const TAG_ROLES = {
  BUTTON: 'button',
  TEXTAREA: 'textbox',
  OPTION: 'option',
  OPTGROUP: 'group',
  H1: 'heading',
  H2: 'heading',
  H3: 'heading',
  H4: 'heading',
  H5: 'heading',
  H6: 'heading',
  UL: 'list',
  OL: 'list',
  MENU: 'list',
  LI: 'listitem',
  TABLE: 'table',
  TR: 'row',
  NAV: 'navigation',
  MAIN: 'main',
  ASIDE: 'complementary',
  DIALOG: 'dialog',
  ARTICLE: 'article',
  FIGURE: 'figure',
  HR: 'separator',
  FIELDSET: 'group',
  DETAILS: 'group',
  PROGRESS: 'progressbar',
  METER: 'meter',
  OUTPUT: 'status',
};

/** The role each `input` type gives; a type HTML does not define is a text field, as `password` is. */
const INPUT_ROLES = {
  button: 'button',
  submit: 'button',
  reset: 'button',
  image: 'button',
  file: 'button',
  checkbox: 'checkbox',
  radio: 'radio',
  range: 'slider',
  number: 'spinbutton',
  search: 'searchbox',
  text: 'textbox',
  email: 'textbox',
  tel: 'textbox',
  url: 'textbox',
};

/** The tags whose role `roleOf` decides from more than the tag, with the roles each can get. */
const SPLIT_TAG_ROLES = {
  A: ['link'],
  AREA: ['link'],
  INPUT: [...new Set(Object.values(INPUT_ROLES)), 'combobox'],
  SELECT: ['combobox', 'listbox'],
  IMG: ['img'],
  TD: ['cell', 'gridcell'],
  TH: ['rowheader', 'columnheader'],
};
const ROLELESS_INPUT_TYPES = [
  // none has a role of the ARIA list in the browser's accessibility tree
  'color',
  'date',
  'datetime-local',
  'hidden',
  'month',
  'time',
  'week',
];

/** The roles named from their content, and the roles of the controls a person enters something in. */
const CONTENT_NAMED_ROLES =
  'button cell checkbox columnheader gridcell heading link menuitem menuitemcheckbox menuitemradio option radio row rowheader switch tab tooltip treeitem'.split(
    ' ',
  );
const ENTRY_ROLES = ['textbox', 'searchbox', 'combobox', 'listbox', 'slider', 'spinbutton'];

/** The tags whose elements take a `label` element. */
const LABELABLE_TAGS = ['BUTTON', 'INPUT', 'METER', 'OUTPUT', 'PROGRESS', 'SELECT', 'TEXTAREA'];

/** Whether the element is an HTML element: the table and the HTML naming rules hold for those only. */
function isHtmlElement(el) {
  const ns = el.namespaceURI;
  return !ns || ns === 'http://www.w3.org/1999/xhtml';
}

/** Whether the cell is a `td` that holds anything: a `th` beside one heads its row. */
function holdsData(cell) {
  if (cell?.tagName !== 'TD') return false;
  return textOf(cell).trim() !== '' || (cell.children ?? []).length > 0;
}

/** The role the table gives an HTML element from its tag and attributes, or null. */
function implicitRole(el) {
  const has = (name) => el.getAttribute?.(name) != null;
  switch (el.tagName) {
    case 'A':
    case 'AREA':
      return has('href') ? 'link' : null;
    case 'INPUT': {
      const type = (el.getAttribute?.('type') || 'text').toLowerCase();
      if (ROLELESS_INPUT_TYPES.includes(type)) return null;
      const role = INPUT_ROLES[type] ?? 'textbox';
      if (role !== 'textbox' && role !== 'searchbox') return role;
      if (type === 'password' || !has('list')) return role;
      const root = el.getRootNode?.() ?? el.ownerDocument;
      const list = root?.getElementById?.(el.getAttribute('list'));
      return list?.tagName === 'DATALIST' ? 'combobox' : role;
    }
    case 'SELECT':
      return has('multiple') || Number(el.getAttribute?.('size')) > 1 ? 'listbox' : 'combobox';
    case 'IMG':
      return el.getAttribute?.('alt') === '' ? null : 'img';
    case 'TD': {
      let up = el.parentElement;
      while (up && up.tagName !== 'TABLE') up = up.parentElement;
      const grid = up ? roleOf(up)?.role : null;
      return grid === 'grid' || grid === 'treegrid' ? 'gridcell' : 'cell';
    }
    case 'TH': {
      const scope = (el.getAttribute?.('scope') || '').toLowerCase();
      if (scope === 'row' || scope === 'rowgroup') return 'rowheader';
      if (scope === 'col' || scope === 'colgroup') return 'columnheader';
      const row = Array.prototype.slice.call(el.parentElement?.children ?? []);
      const before = row[row.indexOf(el) - 1] ?? null;
      const after = row[row.indexOf(el) + 1] ?? null;
      if (!before && !after) {
        let table = el.parentElement;
        while (table && table.tagName !== 'TABLE') table = table.parentElement;
        const rows = table?.querySelectorAll?.('tr') ?? [];
        return table && rows.length <= 1 ? null : 'columnheader';
      }
      if (before?.tagName === 'TH' && after?.tagName === 'TH') return 'columnheader';
      return holdsData(before) || holdsData(after) ? 'rowheader' : 'columnheader';
    }
    default:
      return TAG_ROLES[el.tagName] ?? null;
  }
}

/**
 * The element's role for the `role_name` candidate: the first token of its
 * `role` attribute that is a listed role, else the table's. Null when the
 * element has no role or one that takes no name.
 *
 * @param {object} el — DOM-like element
 * @returns {{ role: string, source: 'explicit'|'implicit' } | null}
 */
export function roleOf(el) {
  const tokens = (el.getAttribute?.('role') || '').toLowerCase().split(/\s+/);
  for (const token of tokens) {
    if (UNNAMED_ROLES.includes(token)) return null;
    if (NAMED_ROLES.includes(token)) return { role: token, source: 'explicit' };
  }
  const role = isHtmlElement(el) ? implicitRole(el) : null;
  return role ? { role, source: 'implicit' } : null;
}

/** Whether the element is a control a person enters something in: it gives no text to any name or label. */
function isEntryControl(el) {
  if (el.isContentEditable === true) return true;
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)) return true;
  const role = roleOf(el);
  return !!role && ENTRY_ROLES.includes(role.role);
}

/** The element's computed style where its document gives one, else null. */
function styleOf(el) {
  try {
    return el.ownerDocument?.defaultView?.getComputedStyle?.(el) ?? null;
  } catch {
    return null;
  }
}

/**
 * The text of an element, by the rule the session-format document states:
 * its text nodes in document order, less what hidden descendants, scripts,
 * styles and entry controls hold, an `img` by its `alt`, a descendant with
 * an `aria-label` by that. Not normalized.
 *
 * @param {object} node — DOM-like element
 * @param {object} [skip] — an element inside `node` whose text is left out
 * @returns {string}
 */
export function textOf(node, skip) {
  let out = '';
  for (const child of node.childNodes ?? []) {
    if (child === skip) continue;
    if (child.nodeType === 3) {
      out += child.data ?? '';
      continue;
    }
    if (child.nodeType !== 1) continue;
    if (child.tagName === 'BR') {
      out += ' ';
      continue;
    }
    if (['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT'].includes(child.tagName)) continue;
    if (child.getAttribute?.('aria-hidden') === 'true') continue;
    if (child.getAttribute?.('hidden') != null) continue;
    const style = styleOf(child);
    const display = style?.display || 'inline';
    if (display === 'none') continue;
    if (['hidden', 'collapse'].includes(style?.visibility)) continue;
    if (isEntryControl(child)) continue;
    const label = child.getAttribute?.('aria-label');
    const own =
      label && label.trim()
        ? label
        : child.tagName === 'IMG'
          ? (child.getAttribute?.('alt') ?? '')
          : textOf(child, skip);
    out +=
      display.startsWith('inline') && child.tagName !== 'IMG' && !(label && label.trim())
        ? own
        : ` ${own} `;
  }
  return out;
}

/** Whether `node` is `el` or lies inside it. */
function within(node, el) {
  for (let up = node; up; up = up.parentElement) if (up === el) return true;
  return false;
}

/**
 * The text an element gives as a label of `el` (an element an
 * `aria-labelledby` names, or a `label` element), normalized: nothing for an
 * entry control, for an element that sits in or holds an editable region,
 * and for `el` itself or an element inside it. An element that holds `el`
 * gives its text less `el`: the element's own text reaches no label.
 */
function labelText(node, el) {
  if (within(node, el) || isEntryControl(node) || holdsEnteredText(node)) return '';
  const label = node.getAttribute?.('aria-label');
  if (label && label.trim()) return normalizeText(label);
  if (node.tagName === 'IMG') return normalizeText(node.getAttribute?.('alt') ?? '');
  return normalizeText(textOf(node, el));
}

/** The elements the element's `aria-labelledby` names within its own tree, in the attribute's order. */
function labelledBy(el) {
  const ids = (el.getAttribute?.('aria-labelledby') || '').split(/\s+/).filter(Boolean);
  if (ids.length === 0) return [];
  const root = el.getRootNode?.() ?? el.ownerDocument;
  if (!root || typeof root.getElementById !== 'function') return [];
  return ids.map((id) => root.getElementById(id)).filter(Boolean);
}

/** The `label` elements of an element that takes one, in the page's order. */
function labelElements(el) {
  return LABELABLE_TAGS.includes(el.tagName) && isHtmlElement(el)
    ? Array.prototype.slice.call(el.labels ?? [])
    : [];
}

/** The texts the nodes give as labels of `el`, joined by a space. */
function labelsText(nodes, el) {
  return nodes.map((node) => labelText(node, el)).join(' ');
}

/** The first child element of the tag, or null. */
function childOf(el, tag) {
  return Array.prototype.find.call(el.children ?? [], (child) => child.tagName === tag) ?? null;
}

/**
 * The element's name for the `role_name` candidate and the rule that gave
 * it: the first of the session-format document's naming rules that gives a
 * text. No rule reads what a control holds.
 *
 * @param {object} el — DOM-like element
 * @param {string} role — the element's role (`roleOf`)
 * @returns {{ name: string, from: string } | null}
 */
export function nameOf(el, role) {
  const attr = (name) => normalizeText(el.getAttribute?.(name) ?? '');
  const html = isHtmlElement(el);
  const input = el.tagName === 'INPUT';
  const type = input ? (el.getAttribute?.('type') || 'text').toLowerCase() : null;
  const altTag = ['IMG', 'AREA'].includes(el.tagName) || type === 'image';
  const rules = [
    ['aria-labelledby', () => normalizeText(labelsText(labelledBy(el), el))],
    ['aria-label', () => attr('aria-label')],
    ['label', () => normalizeText(labelsText(labelElements(el), el))],
    ['value', () => (['button', 'submit', 'reset'].includes(type) ? attr('value') : '')],
    ['alt', () => (html && altTag ? attr('alt') : '')],
    ...[
      ['legend', 'FIELDSET', 'LEGEND'],
      ['caption', 'TABLE', 'CAPTION'],
    ].map(([from, tag, childTag]) => [
      from,
      () => {
        const child = html && el.tagName === tag ? childOf(el, childTag) : null;
        return child ? normalizeText(textOf(child)) : '';
      },
    ]),
    [
      'svg-title',
      () => {
        const child =
          el.namespaceURI === 'http://www.w3.org/2000/svg' ? childOf(el, 'title') : null;
        return child ? normalizeText(textOf(child)) : '';
      },
    ],
    [
      'content',
      () =>
        CONTENT_NAMED_ROLES.includes(role) && !holdsEnteredText(el)
          ? normalizeText(textOf(el))
          : '',
    ],
    ['title', () => attr('title')],
    [
      'placeholder',
      () => (html && (type !== null || el.tagName === 'TEXTAREA') ? attr('placeholder') : ''),
    ],
  ];
  for (const [from, read] of rules) {
    const name = read();
    if (name) return { name, from };
  }
  return null;
}

/**
 * The element's labels for the `label` candidates: one per distinct text and
 * mechanism, `for` then `wrapped` then `aria-labelledby`, a text that is
 * empty or over 100 characters left out.
 *
 * @param {object} el — DOM-like element
 * @returns {{ mechanism: string, value: string }[]}
 */
export function labelsOf(el) {
  const found = [];
  const add = (mechanism, node) => {
    const value = labelText(node, el);
    if (!value || value.length > 100) return;
    if (found.some((entry) => entry.mechanism === mechanism && entry.value === value)) return;
    found.push({ mechanism, value });
  };
  const labels = labelElements(el);
  const mechanismOf = (label) => (label.getAttribute?.('for') != null ? 'for' : 'wrapped');
  for (const mechanism of ['for', 'wrapped']) {
    for (const label of labels) if (mechanismOf(label) === mechanism) add(mechanism, label);
  }
  for (const node of labelledBy(el)) add('aria-labelledby', node);
  return found;
}

/** Where `el` stands among `matches`, as a measured pair; no matches is the measured zero. */
function pairOf(matches, el) {
  const i = matches.indexOf(el);
  return { match_count: matches.length, match_index: i === -1 ? null : i };
}

/** `selector`'s matches in the document as an array, or null where it cannot be asked. */
function queryAll(doc, selector) {
  if (!doc || typeof doc.querySelectorAll !== 'function') return null;
  try {
    return Array.prototype.slice.call(doc.querySelectorAll(selector));
  } catch {
    return null;
  }
}

/**
 * The pair of a `role_name` candidate: the document's elements of the role
 * whose name is equal, in document order. Null (not measured) past
 * `TEXT_MEASURE_MAX` elements of the role.
 */
function roleNameStats(doc, el, role, name) {
  const tags = Object.keys(TAG_ROLES).filter((tag) => TAG_ROLES[tag] === role);
  const split = Object.keys(SPLIT_TAG_ROLES).filter((tag) => SPLIT_TAG_ROLES[tag].includes(role));
  const all = queryAll(doc, ['[role]', ...split, ...tags].join(',').toLowerCase());
  if (!all) return null;
  const same = all.filter((node) => roleOf(node)?.role === role);
  if (same.length > TEXT_MEASURE_MAX) return null;
  return pairOf(
    same.filter((node) => nameOf(node, role)?.name === name),
    el,
  );
}

/**
 * The pair of a `label` candidate: the document's elements that have a label
 * of the mechanism with the text, in document order. Null (not measured)
 * past `TEXT_MEASURE_MAX` labels, or elements carrying `aria-labelledby`.
 */
function labelStats(doc, el, mechanism, value) {
  if (mechanism === 'aria-labelledby') {
    const carriers = queryAll(doc, '[aria-labelledby]');
    if (!carriers || carriers.length > TEXT_MEASURE_MAX) return null;
    return pairOf(
      carriers.filter((node) => labelledBy(node).some((ref) => labelText(ref, node) === value)),
      el,
    );
  }
  const labels = queryAll(doc, 'label');
  if (!labels || labels.length > TEXT_MEASURE_MAX) return null;
  const controls = [];
  for (const label of labels) {
    const control = label.control;
    const own = label.getAttribute?.('for') != null ? 'for' : 'wrapped';
    if (!control || own !== mechanism || labelText(label, control) !== value) continue;
    if (!controls.includes(control)) controls.push(control);
  }
  if (controls.length < 2) return pairOf(controls, el);
  const ordered = queryAll(doc, LABELABLE_TAGS.join(',').toLowerCase()) ?? [];
  return pairOf(
    ordered.filter((node) => controls.includes(node)),
    el,
  );
}

/**
 * Build the element's locator candidates (docent#132): observed facts about
 * how the element could be addressed, each with the measured
 * match_count/match_index pair where cheap to measure (absent = not
 * measured; a candidate that matched nothing is match_index null with no
 * match_count). Entries follow the schema's declaration order; empty-valued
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
    if (stats && stats.match_count === 0) {
      entry.match_index = null;
    } else if (stats) {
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
    if (tagList) {
      const i = Array.prototype.indexOf.call(tagList, el);
      stats = { match_count: tagList.length, match_index: i === -1 ? null : i };
    }
    add({ strategy: 'tag_name', value: tagSel }, stats);
  }

  const role = roleOf(el);
  const named = role ? nameOf(el, role.role) : null;
  if (named && named.name.length <= 100) {
    add(
      {
        strategy: 'role_name',
        role: role.role,
        role_source: role.source,
        name: named.name,
        name_from: named.from,
      },
      roleNameStats(doc, el, role.role, named.name),
    );
  }

  for (const { mechanism, value } of labelsOf(el)) {
    add({ strategy: 'label', mechanism, value }, labelStats(doc, el, mechanism, value));
  }

  // A textarea's or an editable region's text is what a person entered there,
  // and an element holding an editable region shows that text in its own.
  const rawText = holdsEnteredText(el) ? null : el.innerText;
  if (rawText != null) {
    const textVal = normalizeText(rawText);
    if (textVal && textVal.length <= 100) {
      let stats = null;
      if (tagList && tagList.length <= TEXT_MEASURE_MAX) {
        const matches = [];
        for (let i = 0; i < tagList.length; i++) {
          if (normalizeText(tagList[i].innerText ?? '') === textVal) matches.push(tagList[i]);
        }
        const idx = matches.indexOf(el);
        stats = { match_count: matches.length, match_index: idx === -1 ? null : idx };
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
  // Never the text a person entered: an input's shows none, and a textarea's,
  // an editable region's or an element's holding one is left out.
  const observedText =
    isPassword || holdsEnteredText(el) ? null : (el.innerText ?? el.value ?? '').trim();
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
    text: observedText ? observedText.slice(0, 100) : null,
    selector,
    // Password value is masked at the type site; mark the element redacted.
    ...(isPassword && { redacted: true }),
    // The text was cut: say so, with the length it had after the trim (docent#238).
    ...(observedText &&
      observedText.length > 100 && {
        text_truncated: true,
        text_original_length: observedText.length,
      }),
    ...(locators.length > 0 && { locators }),
  };
}

/**
 * The modifier keys. One pressed alone is no key press to write, but an Alt
 * (altWaitingAlone): an action states the modifiers held at it. The Meta key is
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
 *     write, but an Alt (altWaitingAlone): an action states the modifiers
 *     held at it;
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
 * Whether text the browser entered is what a key that is no character key
 * enters by itself: Tab its tab character, Enter a paragraph or a line
 * break. With a dead key waiting the browser enters it where it otherwise
 * would not (in the field Tab moved the focus to; behind an Enter the page
 * cancelled). It is the key's effect, and no text the person typed.
 *
 * @param {string} key — the key's name, as its `key` action carries it
 * @param {string} inputType — the `input` event's type
 * @param {string|null} data — the `input` event's data
 * @returns {boolean}
 */
export function isKeysOwnText(key, inputType, data) {
  if (key === 'Tab') return inputType === 'insertText' && data === '\t';
  if (key === 'Enter') return inputType === 'insertParagraph' || inputType === 'insertLineBreak';
  return false;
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
 * Nothing known of the keys held beyond what an event reports: the browser's
 * report is written as it is.
 */
const KEYS_NOT_KNOWN = { windows: false, down: new Set(), leftCtrlLetGoWithinAltGr: false };

/**
 * The modifiers held at a trusted key, mouse or drag event (#239), each as the
 * event reports it; `alt_graph` is the browser's AltGraph state (#825). Save
 * on Windows with AltGr held (#862): Windows holds a left Ctrl for AltGr
 * itself, and the browser reports a Ctrl and an Alt held with it as the
 * system holds them (at a key press neither, at a pointer action that left
 * Ctrl). There a right Ctrl and a left Alt are written held where this
 * document saw them go down (`keys.down`, by `code`), and a left Ctrl is not:
 * the person's and Windows' own give the page the same key-down. Once a left
 * Ctrl went up within AltGr, Windows gives programs the right Alt as an Alt,
 * and so it is written. Whether a key is a shortcut is read from what the
 * event reports (`isShortcut`).
 *
 * @param {{ctrlKey: boolean, shiftKey: boolean, altKey: boolean, metaKey: boolean,
 *   getModifierState(key: string): boolean}} e — the event
 * @param {{windows: boolean, down: {has(code: string): boolean},
 *   leftCtrlLetGoWithinAltGr: boolean}} [keys] — what this document knows of
 *   the keys held: whether it runs on Windows, the keys it saw go down and not
 *   up, and `leftCtrlLetGoWithinAltGr`
 * @returns {{ctrl: boolean, shift: boolean, alt: boolean, meta: boolean, alt_graph: boolean}}
 */
export function modifiersOf(e, keys = KEYS_NOT_KNOWN) {
  const reported = {
    ctrl: e.ctrlKey,
    shift: e.shiftKey,
    alt: e.altKey,
    meta: e.metaKey,
    alt_graph: e.getModifierState('AltGraph'),
  };
  if (!keys.windows || !reported.alt_graph) return reported;
  const asAlt = keys.leftCtrlLetGoWithinAltGr;
  return {
    ...reported,
    ctrl: keys.down.has('ControlRight'),
    alt: asAlt || keys.down.has('AltLeft'),
    alt_graph: !asAlt,
  };
}

/**
 * Whether a left Ctrl went up within AltGr, after key event `e`, where `was`
 * is the answer before it and `down` the keys this document saw go down, by
 * `code`. A left Ctrl's key-up with the right Alt seen down notes it; the
 * right Alt let go or pressed anew ends it (#862).
 *
 * @param {boolean} was
 * @param {{type: string, code: string, repeat: boolean}} e — a keydown or keyup
 * @param {{has(code: string): boolean}} down
 * @returns {boolean}
 */
export function leftCtrlLetGoWithinAltGr(was, e, down) {
  if (e.code === 'AltRight' && (e.type === 'keyup' || !e.repeat)) return false;
  if (e.type === 'keyup' && e.code === 'ControlLeft') {
    return was || down.has('AltRight');
  }
  return was;
}

/**
 * The Alt that waits to be known as pressed alone, by its `code`, after key
 * event `e`, where `waiting` is the answer before it and `down` the keys this
 * document saw go down. An Alt pressed with no Ctrl, Shift, Meta or other Alt
 * held waits; its repeats leave it waiting; any other key press ends the wait,
 * and so does its own release, before which the caller reads the wait: an Alt
 * let go while it still waits was pressed alone (#759). A pointer press and a
 * wheel turn end the wait too, which is the caller's to note. The right Alt
 * the browser names `AltGraph` is no Alt here.
 *
 * @param {string|null} waiting
 * @param {{type: string, code: string, key: string, repeat: boolean, ctrlKey?: boolean, shiftKey?: boolean, metaKey?: boolean}} e — a keydown or keyup
 * @param {{has(code: string): boolean}} down
 * @returns {string|null}
 */
export function altWaitingAlone(waiting, e, down) {
  if (e.type === 'keyup') return e.code === waiting ? null : waiting;
  if (e.repeat && e.code === waiting) return waiting;
  if (e.key !== 'Alt' || e.repeat) return null;
  const otherAlt = e.code === 'AltLeft' ? 'AltRight' : 'AltLeft';
  return e.ctrlKey || e.shiftKey || e.metaKey || down.has(otherAlt) ? null : e.code;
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
  // a password (also one shown as text) and a one-time code
  'current-password',
  'new-password',
  'one-time-code',
];
export const SENSITIVE_NAME_RE =
  /card.?number|cardnum|ccnum|(?:^|[^a-z])cc[-_ ]num(?:ber)?(?![a-z])|credit.?card|cvv|cvc|csc|ssn|social.?security|routing|iban|sort.?code|account.?number|api.?key|secret|passw|pwd|\botp\b|tax.?id/i;

/**
 * The words of a name, id or shown label: split at every character that is
 * not a letter or a digit, at each camelCase hump (`ccExpYY` is `cc exp yy`)
 * and after a run of capitals or digits that a capitalised word follows
 * (`2FACode` is `2fa code`, `OTPCode` is `otp code`), lowercased, each with
 * the digits it ends in left off (`exp_month1` is `exp month`). With
 * `splitAcronyms` false a run of capitals stays joined to the word after
 * it (`CCexp` is `ccexp`, `OTPcode` is `otpcode`); each rule reads a name
 * both ways and holds where either reading holds.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function nameWords(text, splitAcronyms = true) {
  const humps = splitAcronyms
    ? text.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([A-Z0-9]+)([A-Z][a-z])/g, '$1 $2')
    : text.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  return humps
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map((word) => word.replace(/\d+$/, ''))
    .filter(Boolean);
}

/**
 * Whether a name, id or shown label names a card's expiry, read by its
 * words ({@link nameWords}). An expiry word (`exp`, `expiry`, `expiration`,
 * `expire`, `expires`) may be joined to a payment word before it (`ccexp`,
 * `cardexpiry`) and to a date part after it (`expdate`). It names a card's
 * expiry when a payment word (`cc`, `card`, `billing`, `payment`) is joined
 * to it or is the word right before it (`shipping_cc_exp_month`), or when it
 * is the first word and a date part (`date`, `month`, `year`, `mm`, `yy`,
 * `yyyy`, `mmyy`, `yymm`, `yr`, `mo`, `dt`) is joined to it or comes right
 * after it (`exp_month`, `Expiration date`), or when `expiry` or
 * `expiration` is the whole name. Any other word before it says the expiry
 * is of something else (`passport_expiry_date`, `billing_cycle_expiry`), and
 * `exp` alone is not one.
 *
 * @param {unknown} text
 * @returns {boolean}
 */
export function isExpiryName(text) {
  if (typeof text !== 'string') return false;
  return [true, false].some((split) => {
    const words = nameWords(text, split);
    const payment = /^(?:cc|card|billing|payment)$/;
    const datePart = /^(?:date|month|year|mm|yy|yyyy|mmyy|yymm|yr|mo|dt)$/;
    return words.some((word, i) => {
      const m =
        /^(cc|card|billing|payment)?(exp|expiry|expiration|expire|expires)(date|month|year|mm|yy|yyyy|mmyy|yymm|yr|mo|dt)?$/.exec(
          word,
        );
      if (!m) return false;
      if (m[1] || (i > 0 && payment.test(words[i - 1]))) return true;
      if (i > 0) return false;
      if (m[3] || (words.length > 1 && datePart.test(words[1]))) return true;
      return words.length === 1 && (m[2] === 'expiry' || m[2] === 'expiration');
    });
  });
}

/**
 * Whether a name, id or shown label names a one-time code, read by its words
 * ({@link nameWords}, both ways; a joined `otpcode` or `onetime` taken apart
 * first). The code is `otp`, `totp`, `hotp` or `passcode`; `verification`,
 * `sms`, `mfa`, `2fa` or `authenticator` with `code` or `token` after it;
 * `two` or `multi` with `factor`, an optional `auth` or `authentication`, and
 * then `code` or `token`; or `one` with `time` and then `code`, `password`,
 * `pin` or `passcode`. The words around it judge it both ways: before it no
 * word may name an action on the code or a setting of it (`resend_otp`,
 * `enable_totp`, `Didn't get a verification code?`), while its channel, its
 * length or the field's owner may stand there (`email_verification_code`,
 * `Enter the 6-digit verification code`, `user[otp_attempt]`); after it only
 * what names its part or its control (`otp_token`, `otp_digit_1`,
 * `OtpTextBox`). So a code of something else (`promo_code`, `Time code`,
 * `risk_factor_code`), a setting (`mfa_enabled`) and a button that verifies
 * one (`Verify code`) are not one.
 *
 * @param {unknown} text
 * @returns {boolean}
 */
export function isOneTimeCodeName(text) {
  if (typeof text !== 'string') return false;
  const actions = [
    'send',
    'resend',
    'sent',
    'enable',
    'enabled',
    'disable',
    'disabled',
    'require',
    'required',
    'use',
    'get',
    'request',
    'generate',
    'didn',
    'verify',
    'reset',
    'new',
  ];
  const after = [
    'code',
    'token',
    'input',
    'field',
    'value',
    'box',
    'text',
    'textbox',
    'edit',
    'line',
    'digit',
    'digits',
    'attempt',
    'entry',
    'verification',
  ];
  const codeOrToken = (w) => w === 'code' || w === 'token';
  return [true, false].some((split) => {
    const words = nameWords(text, split).flatMap((word) => {
      if (word === 'onetime') return ['one', 'time'];
      const joined = /^(otp|totp|hotp|onetime|verification|sms|mfa|2fa)(code|token)$/.exec(word);
      if (!joined) return [word];
      return joined[1] === 'onetime' ? ['one', 'time', joined[2]] : [joined[1], joined[2]];
    });
    const spanAt = (i) => {
      const [w, n1, n2, n3] = [words[i], words[i + 1], words[i + 2], words[i + 3]];
      if (['otp', 'totp', 'hotp', 'passcode'].includes(w)) return 1;
      if (['verification', 'sms', 'mfa', '2fa', 'authenticator'].includes(w) && codeOrToken(n1))
        return 2;
      if ((w === 'two' || w === 'multi') && n1 === 'factor') {
        if (codeOrToken(n2)) return 3;
        if ((n2 === 'auth' || n2 === 'authentication') && codeOrToken(n3)) return 4;
      }
      if (w === 'one' && n1 === 'time' && ['code', 'password', 'pin', 'passcode'].includes(n2))
        return 3;
      return 0;
    };
    return words.some((_, i) => {
      const span = spanAt(i);
      if (!span) return false;
      return (
        !words.slice(0, i).some((w) => actions.includes(w)) &&
        words.slice(i + span).every((w) => after.includes(w))
      );
    });
  });
}

/**
 * Whether a name, id or shown label names a card's number or its security
 * code, read by its words ({@link nameWords}): `card` or `cc` with `no` right
 * after it (`cardNo`, `cc_no`, `Card no.`), `card` with `code` right after it
 * (`cardCode`), `security` with `code` as the last word (`Security code`,
 * `card_security_code`), or `cvn`. A word that only ends in one of them
 * (`scorecard_no`) or a code of something else (`security_code_review`) is
 * not one.
 *
 * @param {unknown} text
 * @returns {boolean}
 */
export function isCardNumberOrCodeName(text) {
  if (typeof text !== 'string') return false;
  return [true, false].some((split) => {
    const words = nameWords(text, split);
    return words.some((word, i) => {
      const next = words[i + 1];
      if (['cvn', 'cardno', 'ccno', 'cardcode'].includes(word)) return true;
      if ((word === 'card' || word === 'cc') && next === 'no') return true;
      if (word === 'card' && next === 'code') return true;
      if (word === 'securitycode' && i === words.length - 1) return true;
      return word === 'security' && next === 'code' && i + 2 === words.length;
    });
  });
}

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
  // The value is a list of tokens (a section, an address kind, the field's own).
  const tokens = attribute('autocomplete').toLowerCase().split(/\s+/);
  if (tokens.some((token) => SENSITIVE_AUTOCOMPLETE.includes(token))) return true;
  const name = attribute('name');
  const id = el.id || '';
  return (
    SENSITIVE_NAME_RE.test(name) ||
    SENSITIVE_NAME_RE.test(id) ||
    isExpiryName(name) ||
    isExpiryName(id) ||
    isCardNumberOrCodeName(name) ||
    isCardNumberOrCodeName(id) ||
    isOneTimeCodeName(name) ||
    isOneTimeCodeName(id)
  );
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
