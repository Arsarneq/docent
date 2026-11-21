/**
 * Docent — Content Script Recorder
 *
 * Observes user interactions in the active tab and sends each captured
 * action to the service worker as an APPEND_ACTION message — the single
 * path a recorder-captured action takes into storage. The worker
 * validates the sender against its active-frame registry, re-stamps
 * context_id from the trusted sender — never from the message body
 * (extension capture-principles ECP-4) — applies the sensitive-value
 * redaction chokepoint, and appends to the pendingActions buffer in
 * chrome.storage.local through a serialized write queue. The buffer is
 * persisted rather than held in worker memory, so capture in progress
 * survives service-worker suspension. This recorder's only direct storage
 * write is the lastUserActionTimestamp correlation signal (extension
 * runtime ERT-3, the write-ownership contract).
 *
 * Every action carries a context_id so the receiving system knows which tab it
 * occurred on — stamped provisionally by this recorder, then re-stamped by the
 * worker from the trusted sender. Injected programmatically into all frames while
 * recording (by the service worker, on record-start and on each frame load) so
 * interactions inside iframes are also captured. Outside a recording nothing
 * is injected and nothing captures: recorder instances a prior recording left
 * in still-open documents are inactive — each deactivates in place through
 * its `recording` watch — until navigation replaces their documents
 * (extension capture-principles ECP-2).
 *
 * Captures:
 *   - clicks (interactive elements + fallback to any clicked element)
 *   - keyboard: every key press that is not text, on the focused element or
 *     on the body when nothing is focused (a modifier alone and a key that
 *     became a field's text excepted); the click the browser derives from one
 *     is its effect
 *   - text input (value on change)
 *   - file uploads
 *   - select changes
 *   - drag and drop (dragstart + drop)
 *   - a paste made with no paste key (the browser's own menu), as `paste`;
 *     a field that took a paste or a drop is recorded by its keys from then on
 *   - right-click / context menu
 *   - scroll (debounced, significant scrolls only)
 *
 * Cross-document navigations, tab lifecycle events (open/close/switch),
 * back/forward, and reload are captured by the service worker via
 * webNavigation and tabs APIs.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */
// Governance declared in scripts/area-map.json (see its declared-governance entry): the actions this recorder captures enter the .docent.json action stream; the per-platform schemas are authoritative for field semantics.

(function () {
  'use strict';

  // ─── Timing Constants ───────────────────────────────────────────────────────
  // Source of truth: lib/capture-timing.js
  // Content scripts can't use ES imports, so values are duplicated here.
  // The scroll handler below additionally duplicates SCROLL_DEBOUNCE (300) and
  // SCROLL_MIN_DISTANCE_PX (200) inline at its setTimeout/threshold sites, and
  // SCROLL_DEBOUNCE again where it tells the person's scroll input
  // (personIsScrolling).
  const SELECT_SYNTHETIC_CLICK_WINDOW = 50;

  let active = false;
  let tabId = null;
  let lastUserActionTimestamp = 0;

  // Guard against double-injection — if already loaded, skip re-initialisation
  if (window.__docentLoaded) return;
  window.__docentLoaded = true;

  // Whether this script is running inside an iframe
  const isIframe = window !== window.top;
  // Capture iframe src for context
  const frameSrc = isIframe ? location.href : null;

  // ─── Activation ─────────────────────────────────────────────────────────────

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.recording) {
      active = changes.recording.newValue === true;
      // Typing a stopped recording left unwritten is no part of the next one,
      // and neither is a key press still waiting.
      if (!active) {
        editableTypedInto = null;
        forgetPendingKeys();
        forgetScroll();
        // A mark stays: a pause and a step commit turn the recording off and
        // on again, and the field holds the pasted text through both.
      }
      // A composition open when a recording ends or begins is no part of the
      // next one, and neither is a key the input method took.
      forgetComposition();
    }
  });

  chrome.storage.local.get('recording', ({ recording }) => {
    active = recording === true;
  });

  // Content scripts can't use chrome.tabs.getCurrent() reliably —
  // ask the SW for our tab ID via a one-time message instead.
  chrome.runtime.sendMessage({ type: 'GET_TAB_ID' }, (response) => {
    tabId = response?.tabId ?? null;
  });

  // ─── User action timestamp tracking ──────────────────────────────────────────
  // Shared signal so the service worker can correlate browser events with
  // recent in-page user actions. Written to chrome.storage.local with debouncing.

  function scheduleTimestampSync() {
    // Write immediately to ensure the service worker can read the timestamp
    // before any navigation events fire.
    chrome.storage.local.set({ lastUserActionTimestamp });
  }

  function markUserAction() {
    lastUserActionTimestamp = Date.now();
    scheduleTimestampSync();
  }

  // ─── Action writer ────────────────────────────────────────────────────────────
  // Sends actions to the service worker for serialized storage writes.
  // This ensures that clearPendingActions (which also runs in the SW) is properly
  // serialized with action appends, preventing race conditions. The context_id
  // stamped here is provisional — the worker re-stamps it from the trusted
  // sender (extension capture-principles ECP-4).
  //
  // Returns a promise that settles once the worker has answered, which it does
  // after the action is stored or dropped: the end of typing the worker asks
  // for waits on it. It never rejects (the worker can be gone at a teardown).

  function appendAction(action) {
    if (pendingKeys.length > 0 && !writingPendingKeys) {
      if (keyEventInTask) {
        // The browser is still handling the waiting press, so this action is
        // an effect of it (a page that moves the focus from its key handler,
        // for example). An entry is complete before the press and goes out
        // ahead of it; anything else waits behind it.
        // (Nothing waits on a held action's answer: the entries, which the
        // end of typing waits on, go straight out.)
        if (action.type === 'type') return sendAction(action);
        heldBehindPendingKeys.push(action);
        return Promise.resolve();
      }
      // A later action: no text followed the waiting press, so it was a key
      // and is written first.
      resolvePendingKeys();
    }
    return sendAction(action);
  }

  // The answer to the action sent last. The worker stores one frame's actions
  // in the order sent, so once it has answered this one, every action this
  // document sent is stored.
  let lastSent = Promise.resolve();

  function sendAction(action) {
    const stamped = {
      ...action,
      context_id: tabId,
      capture_mode: 'dom',
      frame_src: frameSrc,
    };
    try {
      lastSent = chrome.runtime
        .sendMessage({ type: 'APPEND_ACTION', action: stamped })
        .catch(() => undefined);
    } catch {
      lastSent = Promise.resolve();
    }
    return lastSent;
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────────

  // -- BEGIN MIRRORED CAPTURE LOGIC (two-copy: recorder.js <-> recorder-logic.js; parity-tested) --

  /**
   * Test-hook attributes recognised for the `test_id` locator strategy, in
   * precedence order — the first attribute present on the element wins and is
   * recorded in the entry's `attribute` field. A fixed list by design; the
   * emitted entry always says which attribute matched.
   */
  const TEST_ID_ATTRS = ['data-testid', 'data-test', 'data-test-id', 'data-qa', 'data-cy'];

  /**
   * Cost cap for measuring the `text` strategy: reading `innerText` forces
   * layout per element, so when more than this many same-tag elements exist the
   * text candidate ships value-only (pair absent = not measured — the schema's
   * cheapness rule).
   */
  const TEXT_MEASURE_MAX = 100;

  /**
   * Hard cap on uniqueness probes per selector derivation. Typical pages resolve
   * in 1-3 probes; past the cap, derivation jumps straight to the positional
   * fallback path.
   */
  const MAX_UNIQUENESS_PROBES = 25;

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
  function cssEscape(value) {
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
  function cssString(value) {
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
  function tagSelectorFor(el) {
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
  function normalizeText(s) {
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
  function matchStats(doc, selector, el) {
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
  function segmentFor(node) {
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
  function withNthOfType(node, seg) {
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
  function selectorFor(el) {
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
  function roleOf(el) {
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
  function textOf(node, skip) {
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
  function nameOf(el, role) {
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
  function labelsOf(el) {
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
  function buildLocators(el, selector) {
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
  function declaredLanguage(el) {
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
  function describeElement(el) {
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
  const MODIFIER_KEYS = ['Shift', 'Control', 'Alt', 'AltGraph'];

  /** The `input` types that hold no entry: controls recorded by what is done to them. */
  const NON_ENTRY_INPUT_TYPES = [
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
  function mayTakeText(el) {
    if (!el) return false;
    if (el.isContentEditable === true) return true;
    if (el.tagName === 'TEXTAREA') return true;
    return el.tagName === 'INPUT' && !NON_ENTRY_INPUT_TYPES.includes(el.type);
  }

  /** The `input` types the person fills part by part: the date and time fields. */
  const PART_ENTRY_INPUT_TYPES = ['date', 'datetime-local', 'month', 'time', 'week'];

  /**
   * Whether the element takes its text part by part and holds no value until
   * the parts make one: the browser reports no text for a key typed into it
   * before that, so the keys of a whole run are known to be text only together.
   *
   * @param {object|null} el — DOM-like element
   * @returns {boolean}
   */
  function takesTextByParts(el) {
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
  function keyPressKind(key, isComposing) {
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
  function isKeysOwnText(key, inputType, data) {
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
  function isShortcut(modifiers, altEntersCharacters) {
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
  function modifiersOf(e, keys = KEYS_NOT_KNOWN) {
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
  function leftCtrlLetGoWithinAltGr(was, e, down) {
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
  function altWaitingAlone(waiting, e, down) {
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
  const SENSITIVE_AUTOCOMPLETE = [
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
  const SENSITIVE_NAME_RE =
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
  function nameWords(text, splitAcronyms = true) {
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
  function isExpiryName(text) {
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
  function isOneTimeCodeName(text) {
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
  function isCardNumberOrCodeName(text) {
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
  function isSensitiveElement(el) {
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
  const NON_TEXT_TAGS = ['A', 'BUTTON', 'SUMMARY'];
  const NON_TEXT_ROLES = [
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
  function takesNoTypedText(el) {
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
  function keyActionName(key) {
    return key === ' ' ? 'Space' : key;
  }

  // -- END MIRRORED CAPTURE LOGIC --

  /** The mask a sensitive entry is written as. */
  const SENSITIVE_MASK = '••••••••';

  // Whether Alt held alone with a character key enters a character: on a Mac
  // it is the Option key, which enters characters of the layout. Everywhere
  // else Alt with a character key reaches for a menu and enters none.
  const ALT_ENTERS_CHARACTERS = /mac/i.test(window.navigator.platform || '');
  // Whether the browser runs on Windows, which holds a left Ctrl for AltGr
  // itself (modifiersOf, #862).
  const ON_WINDOWS = /^win/i.test(window.navigator.platform || '');

  /**
   * Whether the element holds an entry a `type` records: a `textarea`, or an
   * `input` other than a button, checkbox, radio button or file chooser (those
   * are recorded by their click, key or dialog).
   *
   * @param {Element} el
   * @returns {boolean}
   */
  function takesEntry(el) {
    if (el.tagName === 'TEXTAREA') return true;
    return el.tagName === 'INPUT' && !NON_ENTRY_INPUT_TYPES.includes(el.type);
  }

  /**
   * Write the entry a field holds as a `type`, a sensitive field's masked.
   *
   * @param {Element} el
   * @param {number} [timestamp] — the time of the key press the entry was
   *   complete at, when a key press writes it
   * @param {string} [value] — the entry as it stood at that key press
   * @returns {Promise<void>} settled once the worker has answered
   */
  function writeEntry(el, timestamp = Date.now(), value = el.value) {
    const sent = appendAction({
      type: 'type',
      timestamp,
      element: describeElement(el),
      value: isSensitiveElement(el) ? SENSITIVE_MASK : value,
    });
    markUserAction();
    fieldValueAtFocus.set(el, value);
    fieldsEditedByKey.delete(el);
    entryLastWritten.set(el, value);
    entryMadeAgain.delete(el);
    // An entry as it stood at an earlier key press says nothing of what the
    // field holds now.
    if (value === el.value) valueLeftByKeyBehind.delete(el);
    // The text being composed in the field is in the entry written: the
    // composition's end enters it again only if it is composed on from here.
    if (composition?.field === el) {
      composition.written = composition.text;
      composition.composedOn = false;
      composition.undoEnd = null;
    }
    return sent;
  }

  /**
   * Write a masked `type` for a sensitive element that holds no entry of its
   * own (a widget that is no field): what a character key pressed on it is
   * recorded as.
   *
   * @param {Element} el
   * @param {number} timestamp — the time of the key press
   * @returns {Promise<void>} settled once the worker has answered
   */
  function writeMaskedEntry(el, timestamp) {
    const sent = appendAction({
      type: 'type',
      timestamp,
      element: describeElement(el),
      value: SENSITIVE_MASK,
    });
    markUserAction();
    return sent;
  }

  // The editable content being typed into: its entry is one `type`, written
  // when the typing in it ends. Null while none has been typed into since the
  // last entry was written.
  let editableTypedInto = null;
  // What the editable content typed into held at the press of a key that
  // waits behind a dead key, and whether the browser entered text in it
  // since (`{ el, value, inputSince }`), until that key's entry is written.
  // Null otherwise.
  let editableAtKeyBehind = null;
  // That text has been written. What the person enters in the element since
  // came with or after the key behind the dead key, so no press that waited
  // with that key writes it ahead of itself.
  let editableReadAtPress = false;

  /**
   * Write the text the editable content typed into holds, as its `type`. The
   * typing in it has ended: it lost the focus, a key that is written as a
   * `key` was pressed, or the pointer was pressed. A pause between two keys
   * ends nothing: how fast a person types is no part of what they typed.
   *
   * @param {number} [timestamp] — the time of the key press that ended the
   *   typing, when a key press writes the entry
   * @returns {Promise<void>} settled once the worker has answered
   */
  const editableText = (el) => el.innerText.trim();

  function writeEditableEntry(timestamp = Date.now()) {
    const el = editableTypedInto;
    if (!el) return Promise.resolve();
    // Editable content that took a paste or a drop is recorded by its keys.
    if (fieldsTakenPasteOrDrop.has(el)) {
      editableTypedInto = null;
      editableAtKeyBehind = null;
      return Promise.resolve();
    }
    const now = editableText(el);
    // The text taken at the press of a key that waited behind a dead key is
    // what that key ended. Text the element holds beyond it came with or
    // after the key, and is the element's next entry.
    // Only text the browser entered since (an `input`) is the person's: what
    // the page made of the element by itself is no entry.
    const atPress = editableAtKeyBehind?.el === el ? editableAtKeyBehind : null;
    editableAtKeyBehind = null;
    const value = atPress ? atPress.value : now;
    if (atPress) editableReadAtPress = true;
    if (!atPress?.inputSince || value === now || !active) editableTypedInto = null;
    if (!active) return Promise.resolve();
    const entry = {
      type: 'type',
      timestamp,
      element: describeElement(el),
      value,
    };
    // The text taken at the press was complete before the presses that still
    // wait, and goes out ahead of them.
    const sent = atPress ? sendAction(entry) : appendAction(entry);
    markUserAction();
    return sent;
  }

  /**
   * End the typing in this document where nothing in the document says it has
   * ended: write the editable content typed into, and the entry made with the
   * keys in the field in focus.
   *
   * @returns {Promise<void>} settled once the worker has stored what was written
   */
  function endTyping() {
    // A key press still waiting to be known as text or as a key had no text
    // follow it: it is the key it was, and is written first.
    resolvePendingKeys();
    // A scroll still settling is the person's input of the step and of the
    // recording.
    writeSettledScroll();
    writeEditableEntry();
    const field = document.activeElement;
    if (field && hasUnwrittenEntry(field)) writeEntry(field);
    return lastSent.then(() => undefined);
  }

  /**
   * Whether the field holds an entry made with the keys and not yet written.
   *
   * @param {Element} el
   * @returns {boolean}
   */
  function hasUnwrittenEntry(el) {
    return (
      takesEntry(el) &&
      !fieldsTakenPasteOrDrop.has(el) &&
      fieldsEditedByKey.has(el) &&
      (el.value !== fieldValueAtFocus.get(el) ||
        entryMadeAgain.has(el) ||
        composesUnwrittenText(el))
    );
  }

  /**
   * Whether a press on `pressed` is a press on a submit control of the form
   * `field` is in: the press whose `change` writes no `type` (docent#223).
   *
   * @param {Element} field
   * @param {Element} pressed
   * @returns {boolean}
   */
  function pressesSubmitOfItsForm(field, pressed) {
    const form = field.closest?.('form');
    if (!form || !form.contains(pressed)) return false;
    return !!pressed.closest?.('button[type="submit"], input[type="submit"]');
  }

  /**
   * Write the entry the typing made so far, ahead of the pointer press that
   * ends it, wherever the press is: the editable content typed into, and the
   * field in focus. A press that takes the focus from the field sends its
   * `change` next, which finds the entry written; a press that leaves the
   * focus where it is (in the field itself, or on an element that keeps the
   * focus from moving) sends none, and the entry stands ahead of the click
   * all the same. The press on a submit control of the field's own form is
   * left to the `change` rule that writes nothing for it.
   *
   * @param {Element} pressed — the element the pointer went down on
   */
  function writeEntryEndedByPointer(pressed) {
    const field = document.activeElement;
    if (field && field !== pressed && pressesSubmitOfItsForm(field, pressed)) {
      writeEditableEntry();
      return;
    }
    endTyping();
  }

  /** The keys that change a field's text without entering a character. */
  const EDITING_KEYS = ['Backspace', 'Delete', 'Insert', 'Clear', 'Cut', 'Paste', 'Undo', 'Redo'];

  // ─── Key presses waiting to be known as text or as a key (#702) ───────────────
  //
  // A character key pressed in a field that takes text, with no shortcut
  // modifier held, is text only if it is entered, and that is known after the
  // keydown. Until then the press waits here, in the order pressed. A shortcut
  // and every other key are written at once.
  //
  //   Made text (dropped; the field's `type` records it) by:
  //     - `input` with inputType `insertText`, anywhere in the document (a
  //       page can move the focus from its key handler, so the text can land
  //       in another field);
  //     - for a run in a date or time field, any `input` on that field;
  //     - the field holding other text when the press is resolved than it
  //       held at the press (a page that cancels the key and enters the
  //       character itself).
  //   Made the `key` it was (written with the time of the press) by whichever
  //   of these comes first:
  //     - the timer task after the press's `keypress` (the browser enters a
  //       key's text while it handles that event), for the presses that
  //       waited at that `keypress`;
  //     - the key's release, or the release of any key;
  //     - the next key press;
  //     - a pointer action, or any other action written in a later task;
  //     - the window losing the focus, or the page being left.
  //   A stop and a step commit write them first, as the keys they were (the
  //   end of typing the worker asks for); forgotten, unwritten, when capture
  //   goes off by another route with them still waiting.
  //
  // Two kinds of press wait for more than themselves. A date or time field
  // has a value, and sends `input`, only once its parts make one: the
  // character keys typed into one wait together as a run (`byParts`). A dead
  // key enters nothing until the next key is pressed in its field (`dead`).
  // With a character key it is text or a key together with that press. A key
  // of another kind waits behind it (`behindDead`) while the browser handles
  // that key: both are keys, in the order pressed, whether or not the
  // browser enters the bare accent or the key's own text then, which is what
  // the two keys made it do and no text the person typed (#774,
  // `enteredByKeysThatWait`). In a sensitive element the dead key stays the
  // element's masked entry where the accent is entered. The field holding
  // other text does not make such a dead key text: the key behind it can
  // change the field by itself. The timer and a release leave a run and a
  // dead key with nothing behind it waiting, and a press that does not
  // belong with them ends the wait.
  let pendingKeys = [];
  // The actions the browser caused while it handled a waiting press, other
  // than entries: written behind the press once it is known what it was.
  let heldBehindPendingKeys = [];
  // Set while waiting presses are being written, so that what they write goes
  // straight out.
  let writingPendingKeys = false;

  /**
   * The text an element that takes text holds: a field's value, or the text
   * of editable content. Null for any other element.
   *
   * @param {Element|null} el
   * @returns {string|null}
   */
  function textHeld(el) {
    if (!el) return null;
    if (takesEntry(el)) return el.value;
    return el.isContentEditable === true ? el.textContent : null;
  }

  /**
   * A waiting press turned out to be text of its field with no `input` saying
   * so: what the field holds is an entry the person made.
   *
   * @param {Element} field
   */
  function noteTextEntered(field) {
    if (takesEntry(field)) {
      fieldsEditedByKey.add(field);
      noteEntryMadeAgain(field);
      return;
    }
    // Editable content inside a shadow root is not taken for a host, as at
    // its `input` (which reaches this document as the shadow host's).
    if (field.getRootNode?.() !== document) return;
    const host = editingHost(field);
    if (editableTypedInto !== host) writeEditableEntry();
    editableTypedInto = host;
  }

  /**
   * Write a key press: the entry its field held at the press first (#703),
   * then the `key`. A character key pressed on a sensitive element, other
   * than a shortcut, is never a `key`, which would name the character: the
   * element's masked `type` is written in its place (the service worker
   * stores a run of them once).
   */
  function writeKeyPress(press) {
    const { el, entry } = press;
    const time = press.action.timestamp;
    let entryWritten = false;
    if (entry && entryLastWritten.get(el) !== entry.value) {
      writeEntry(el, time, entry.value);
      entryWritten = true;
    }
    if (press.secret) {
      const sensitive = press.secret;
      if (!takesEntry(sensitive)) writeMaskedEntry(sensitive, time);
      else if (!(entryWritten && el === sensitive)) writeEntry(sensitive, time);
      return;
    }
    // The key ends the typing in editable content too: its entry stands ahead
    // of the key.
    if (!editableReadAtPress) writeEditableEntry(time);
    sendAction(press.action);
    markUserAction();
    // What the field holds after a key that can change it is an entry the
    // person made.
    if (press.edits && takesEntry(el)) fieldsEditedByKey.add(el);
    // The key is down by a written keydown from here on, and named as held.
    // The Meta key is never named: it is a modifier while it is held, which
    // `modifiers` states. (A character key pressed on a sensitive element is
    // never written as a `key`, so it does not get here.)
    const named = press.downByThis && press.key !== 'Meta';
    if (named && keysDown.get(press.code) === null) {
      keysDown.set(press.code, press.key);
      // A key the browser names no `code` for cannot be told from another
      // such key, nor matched to its release: it is named in this document only.
      if (press.code) reportHeldKey('down', press.code, press.key, downUnderMeta.has(press.code));
    }
  }

  /** Send what waited behind the presses, once none is waiting. */
  function releaseHeldBehindPendingKeys() {
    if (pendingKeys.length > 0 || heldBehindPendingKeys.length === 0) return;
    const held = heldBehindPendingKeys;
    heldBehindPendingKeys = [];
    for (const action of held) sendAction(action);
  }

  /**
   * The waiting presses have had their chance to be entered by the browser.
   * Each is the key it was, unless its field holds other text than at the
   * press: then the page entered it, and it is text. `keep` names the presses
   * that go on waiting.
   */
  function resolvePendingKeys(keep = () => false) {
    if (pendingKeys.length === 0) return;
    const pending = pendingKeys;
    pendingKeys = pending.filter(keep);
    const resolved = pending.filter((press) => !pendingKeys.includes(press));
    writingPendingKeys = true;
    try {
      for (const [at, press] of resolved.entries()) {
        // A dead key with a key behind it is a key whatever its field holds
        // by now: the key behind it can change the field by itself, and the
        // accent the browser enters with it is the two keys' effect. So is a
        // dead key at which the browser entered the accent of a dead key
        // before it that was written as a `key` (`enteredByKeysThatWait`).
        const keyBehind =
          press.dead &&
          (press.keyBehindDeadKey || resolved.slice(at + 1).some((later) => later.behindDead));
        const fieldChanged =
          press.textAtPress !== null && textHeld(press.field) !== press.textAtPress;
        if (fieldChanged && !keyBehind) {
          noteTextEntered(press.field);
        } else {
          // Only behind a key that is no character key can the accent of a
          // dead key written as a `key` still wait in the browser; the accent
          // of a dead key at which the browser entered text waits no more.
          if (press.keyBehindDeadKey) deadKeyWrittenIn = null;
          else if (keyBehind) deadKeyWrittenIn = press.field;
          writeKeyPress(press);
        }
      }
    } finally {
      writingPendingKeys = false;
    }
    if (pendingKeys.length === 0) {
      editableAtKeyBehind = null;
      editableReadAtPress = false;
    }
    releaseHeldBehindPendingKeys();
  }

  /**
   * A press in a run waits for the rest of the run, and a dead key for the
   * character key after it.
   */
  const waitsForMore = (press, at, all) =>
    press.byParts ||
    (press.dead && !press.keyBehindDeadKey && all.slice(at).every((later) => later.dead));

  /** The browser entered text: the waiting presses it stands for were text. */
  function pendingKeysBecameText(e) {
    const typed = e.inputType === 'insertText';
    // A dead key's character can come as a composition's text.
    const composed = e.inputType === 'insertCompositionText';
    if (pendingKeys.length === 0) return;
    const target = e.composedPath?.()[0] ?? e.target;
    const waiting = pendingKeys.length;
    const keyBehind = pendingKeys.some((press) => press.behindDead);
    pendingKeys = pendingKeys.filter((press) => {
      if (press.byParts) return press.field !== target && press.el !== e.target;
      // The key behind a dead key is no text: the text is the dead key's.
      if (press.behindDead) return true;
      // With a key behind it, a dead key is text only in a sensitive element
      // (anywhere else the text never reaches here, `enteredByKeysThatWait`),
      // and there only where the typed text lands in its own field: that
      // key's own character can land in the field the focus moved to (#769).
      if (press.dead && keyBehind) return !(typed && press.field === target);
      return press.dead ? !typed && !composed : !typed;
    });
    // The text can land in another field than the one the key was pressed in
    // (the page moved the focus): what that field holds is an entry the
    // person made.
    // Text still being composed (a dead key's accent shown) may yet be given
    // up, and is not taken for entered here.
    if (pendingKeys.length < waiting && takesEntry(e.target)) {
      fieldsEditedByKey.add(e.target);
      if (typed) noteEntryMadeAgain(e.target);
    }
    // A key that waited behind a dead key waits for nothing more once the
    // dead key is known to be text.
    if (pendingKeys.length > 0 && pendingKeys.every((press) => press.behindDead)) {
      resolvePendingKeys();
    }
    releaseHeldBehindPendingKeys();
  }

  // What a field held once the browser had entered a waiting key's own text
  // in it: no entry of the person's while the field still holds that, until
  // text is entered in the field again, an entry of it is written, or it
  // takes the focus anew.
  const valueLeftByKeyBehind = new WeakMap();

  // The field or editable content in which a dead key was last written as a
  // `key`, while no character key has been pressed and no text typed since:
  // its accent may still wait, and the browser can enter it at the next dead
  // key pressed there (#773). Null otherwise.
  let deadKeyWrittenIn = null;
  // The key pressed behind a dead key that waited (`{ code, key }`), until
  // it is released or another key is pressed: the browser can enter the
  // accent and the key's own text in separate tasks, the later one after the
  // presses were written. Null otherwise.
  let keyBehindDeadKeyDown = null;
  // A key that enters text by itself (Tab, Enter), written as a `key` with
  // no dead key waiting (`{ code, key, secret }`), until it is released or
  // another key is pressed: the text the browser enters for it is its effect
  // (#1116). Null otherwise.
  let keyWithOwnTextDown = null;

  /**
   * Whether the text the browser entered is what the keys that wait made it
   * enter, and no text the person typed. Two cases, outside a sensitive
   * element:
   *   - a key waits behind a dead key, and the text is that key's own
   *     (`isKeysOwnText`) or typed text (the dead key's bare accent, #774);
   *   - a dead key waits alone, pressed where a dead key before it was
   *     written as a `key` with no character key since, and the text is typed
   *     text in that place (both accents, #773): that dead key is a `key` too.
   * In a field, what it holds from here on is what its entry is compared
   * with, as at taking the focus.
   *
   * @param {InputEvent} e
   * @returns {boolean}
   */
  function enteredByKeysThatWait(e) {
    const typed = e.inputType === 'insertText';
    const target = e.composedPath?.()[0] ?? e.target;
    const alone = pendingKeys.length === 1 ? pendingKeys[0] : null;
    // On a sensitive element nothing here applies, whether it was one at the
    // press or is one by now (ECP-9 states what is recorded there).
    const open =
      !pendingKeys.some((press) => press.secret || isSensitiveElement(press.field)) &&
      !keyBehindDeadKeyDown?.secret &&
      ![target, e.target].some(isSensitiveElement);
    const behind =
      keyBehindDeadKeyDown !== null &&
      (typed || isKeysOwnText(keyBehindDeadKeyDown.key, e.inputType, e.data));
    // A key that enters text by itself, in the field it was pressed in and
    // with nothing selected there: what it replaced would be lost (#1116).
    const own =
      keyWithOwnTextDown !== null &&
      !keyWithOwnTextDown.secret &&
      !keyWithOwnTextDown.replaces &&
      keyWithOwnTextDown.taker !== null &&
      [target, e.target].some((el) => textTaker(el) === keyWithOwnTextDown.taker) &&
      isKeysOwnText(keyWithOwnTextDown.key, e.inputType, e.data);
    const again =
      typed &&
      alone !== null &&
      alone.dead &&
      alone.field === deadKeyWrittenIn &&
      (alone.field === target || alone.el === e.target);
    const entered = open && (behind || again || own);
    if (entered && again) alone.keyBehindDeadKey = true;
    if (entered && takesEntry(e.target)) {
      fieldValueAtFocus.set(e.target, e.target.value);
      valueLeftByKeyBehind.set(e.target, e.target.value);
    }
    return entered;
  }

  /** Capture went off: nothing that waited is written. */
  function forgetPendingKeys() {
    pendingKeys = [];
    deadKeyWrittenIn = null;
    keyBehindDeadKeyDown = null;
    keyWithOwnTextDown = null;
    heldBehindPendingKeys = [];
    editableAtKeyBehind = null;
    editableReadAtPress = false;
  }

  // ─── Click capture ────────────────────────────────────────────────────────────
  // Tries to find a known interactive ancestor first. Falls back to the
  // clicked element itself so custom components and web components are captured.

  const INTERACTIVE = [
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

  // The keydown, keypress or keyup of a key press that is written, or waits to
  // be, is being dispatched. The browser derives a key's click while it
  // handles one of them (#695), and a page's own handlers run then; the flag
  // stays up until the next timer task.
  let keyEventInTask = false;
  // The physical keys whose latest keydown is written or waits to be, by `code`.
  const pressedKeysDown = new Set();
  // The physical keys that are down, by `code`, in the order they went down:
  // each with the name its `key` action carries when the keydown it is down by
  // was written, and null when that keydown was not (text typed into a field).
  // The keydown a key is down by is its
  // press, or the first of its repeats this document saw when it did not see
  // the press; later repeats change nothing.
  const keysDown = new Map();
  // Whether a left Ctrl went up within the AltGr still held: Windows then
  // gives programs the right Alt as an Alt (leftCtrlLetGoWithinAltGr, #862).
  let leftCtrlLetGo = false;
  // The Alt that waits to be known as pressed alone (altWaitingAlone, #759):
  // its `code`, and the press as it is written if the Alt is let go while it
  // still waits. Null while none waits.
  let altAlone = null;
  /** What this document knows of the keys held, for `modifiersOf` (#862). */
  const keysKnown = () => ({
    windows: ON_WINDOWS,
    down: keysDown,
    leftCtrlLetGoWithinAltGr: leftCtrlLetGo,
  });
  // The physical keys that went down while the Meta key was held, by `code`.
  const downUnderMeta = new Set();
  // A pointer press in this document is being handled: the focus the window
  // takes in that time is the press's own. Dropped by the next timer task.
  let pressInTask = false;
  // The keys this document did not see go down and whose first repeat here
  // was not written as a `key`, by `code`: another document of the tab can
  // have named them, so their release is the worker's to hear of.
  const repeatedFromElsewhere = new Set();
  // This recorder's reports of held keys are numbered, so the worker can
  // tell that it has the latest one (lib/held-keys-relay.js). The name is
  // new with each document.
  const heldReports = { recorder: `${Date.now()}-${Math.random()}`, seq: 0 };
  /**
   * Tell the worker what the tab's other documents cannot see of the keys
   * held here: a key named as held, a key's release, the release of the Meta
   * key, the focus a press gave this window, its blur, and a drag (`clear`).
   * The worker names a key held in one document of a tab in `held_keys` of an
   * action in another (#779), and only while its release is sure to be
   * reported (lib/held-keys-relay.js). A key typed as text in this document
   * is never named, so nothing of it is reported: neither its press nor its
   * release. Of a key this document did not see go down, the `code` is
   * reported at its release, whatever it was pressed as elsewhere: another
   * document can have named it.
   *
   * @param {'down'|'up'|'metaup'|'focus'|'blur'|'clear'} event
   * @param {string} [code]
   * @param {string} [key]
   * @param {boolean} [underMeta] — the key went down while the Meta key was held
   */
  function reportHeldKey(event, code, key, underMeta) {
    if (!active) return;
    try {
      heldReports.seq += 1;
      chrome.runtime
        .sendMessage({
          type: 'HELD_KEY',
          event,
          code,
          key,
          underMeta,
          recorder: heldReports.recorder,
          seq: heldReports.seq,
        })
        .catch(() => undefined);
    } catch {
      // Worker unavailable (a teardown): nothing to tell.
    }
  }
  /**
   * The names of the keys that are down by a written keydown, other than the
   * key `code` itself: what an action's `held_keys` states (#706).
   */
  const heldKeys = (code) =>
    [...keysDown].filter(([held, name]) => held !== code && name !== null).map(([, name]) => name);
  // The value each text field held when it took focus, or after the entry
  // last written for it: what a `change` is measured against, so a captured
  // key can tell an entry not yet written from one that is.
  const fieldValueAtFocus = new WeakMap();
  // The fields a key has been pressed in since their entry was last written or
  // committed: only those hold an entry the person made, as against a value the
  // page set (core CP-6).
  const fieldsEditedByKey = new WeakSet();
  // The entry last written for each field, so the same entry is not written twice.
  const entryLastWritten = new WeakMap();
  // Fields in which text was entered since their entry was last written or
  // they took the focus: what such a field holds is a new entry also where it
  // equals the one written or the value at focus (the same text typed over
  // itself, a value undone or removed and typed again).
  const entryMadeAgain = new WeakSet();

  // Fields whose value the browser changed (typing, an autofill) since they
  // took the focus or it committed them: what it commits next, at a change.
  const fieldsChangedByInput = new WeakSet();

  // ─── A field that took a paste or a drop (#998) ──────────────────────────────
  //
  // The text a paste or a drop enters is its effect, not the person's action
  // (core CP-21), and a field's `type` holds its whole value. So a field or
  // editable content a paste key is pressed in, or the browser reports a paste
  // or a drop on, is marked for as long as the page stays open, whatever it
  // holds later, wherever the focus goes and whether or not the recording is
  // on: it gets no `type`, and each key typed in it is its `key` (a sensitive
  // field's character keys its masked `type`). What it held before is written
  // ahead of the mark. A paste key is the paste's record; a paste with no
  // paste key down (the browser's own menu) is the `paste` action.
  const fieldsTakenPasteOrDrop = new WeakSet();
  // The paste keys that are down, by `code`: a paste while one is down is its.
  const pasteKeysDown = new Set();

  /**
   * Whether a key press pastes: Ctrl+V or Cmd+V (with Shift too), Shift+Insert,
   * the Paste key.
   *
   * @param {KeyboardEvent} e
   * @returns {boolean}
   */
  function isPasteKey(e) {
    if (e.key === 'Paste') return true;
    if (e.key === 'Insert') return e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey;
    const v = e.key === 'v' || e.key === 'V' || e.code === 'KeyV';
    return v && (e.ctrlKey || e.metaKey) && !e.altKey;
  }

  /**
   * The field or editable content a paste or a drop enters text in, or null
   * where it lands on no such element. A document listener sees the host of a
   * shadow tree as the target; where the focus is in that tree, the field is
   * the element the focus rests on (a closed root included), the one its keys
   * are judged on.
   *
   * @param {Event} e
   * @returns {Element|null}
   */
  function fieldTakingText(e) {
    const target = e.composedPath?.()[0] ?? e.target;
    const focused = focusPath();
    return textTaker(focused.includes(target) ? focused.at(-1) : target);
  }

  /** The field or editable content `el` enters text in, or null. */
  function textTaker(el) {
    const host = el?.isContentEditable === true ? editingHost(el) : el;
    return mayTakeText(host) ? host : null;
  }

  /**
   * Whether nothing is selected in `el`, where it takes text: a text a key
   * enters there inserts it and replaces nothing. A field whose selection
   * cannot be read counts as one with text selected.
   *
   * @param {Element|null} el
   * @returns {boolean}
   */
  function selectionCollapsedIn(el) {
    const taker = textTaker(el);
    if (!taker) return false;
    if (taker.isContentEditable) {
      const root = taker.getRootNode();
      const selection = root.getSelection?.() ?? document.getSelection();
      return selection?.isCollapsed ?? false;
    }
    const start = taker.selectionStart;
    return typeof start === 'number' && start === taker.selectionEnd;
  }

  /** Mark `field` as having taken a paste or a drop; nothing is written. */
  function markTakenPasteOrDrop(field) {
    if (field) fieldsTakenPasteOrDrop.add(field);
  }

  /** The editable content an element sits in, as its `input` names it. */
  const editingHost = (el) => el.closest?.('[contenteditable=""], [contenteditable="true"]') ?? el;

  /**
   * Whether the field holds an entry that is written ahead of a paste's or a
   * drop's mark: one the person made, typed or filled in, that no `type`
   * holds yet (the typing, or a value the browser changed with no key, an
   * autofill, which its commit would write).
   *
   * @param {Element} el
   * @returns {boolean}
   */
  function holdsEntryAheadOfMark(el) {
    if (!takesEntry(el) || fieldsTakenPasteOrDrop.has(el)) return false;
    if (entryLastWritten.get(el) === el.value) return false;
    return (
      hasUnwrittenEntry(el) ||
      (fieldsChangedByInput.has(el) && el.value !== fieldValueAtFocus.get(el))
    );
  }

  /**
   * A paste or a drop is about to mark `field`: the typing it ends and an entry
   * the field holds that is not yet written go out first, holding what was
   * there before the paste or the drop.
   *
   * @param {Element|null} field
   */
  function writeEntryAheadOfMark(field) {
    resolvePendingKeys();
    writeEditableEntry();
    if (field && holdsEntryAheadOfMark(field)) writeEntry(field);
  }

  /** Text was entered in `field`: what it holds is a new entry. */
  function noteEntryMadeAgain(field) {
    entryMadeAgain.add(field);
    entryLastWritten.delete(field);
  }

  // ─── Text composed by an input method (#744) ─────────────────────────────────
  //
  // One composition that ends with text is one act of entering text: what its
  // field holds afterwards is a new entry, as after the same text typed with
  // plain keys. A composition given up enters nothing. The keys pressed inside
  // a composition are no `key` actions (`keyPressKind`).
  //
  //   Open: from the browser's `compositionstart` on a field, or from the first
  //     composing `input` (`insertCompositionText`) where no start was seen (a
  //     recording that began inside the composition), to the `compositionend`
  //     that follows.
  //   While it is open, the text it shows is typing not yet ended: a pointer
  //     press, a step commit or a stop writes the field's entry with it, as
  //     with typed text, also where the field then holds what it held at focus.
  //   At its end the composition entered text when the text it showed last is
  //     not empty, unless an entry written while it was open held that text
  //     already and nothing was composed since. Text composed on after such a
  //     write and taken back to the text written is entered again, as plain
  //     typing writes `a`, then `ab`, then `a`.
  //   Over with no end: when the browser changes the field's text by other
  //     means than composing (the composing text removed with an editing
  //     key). Nothing was entered by it.
  //   Forgotten: when a recording ends or begins.
  //
  // The browser does not mark every composition end it sends itself as
  // trusted, so the mark cannot be asked for, and a page can send the event
  // while the person composes. The start tells the two apart: the browser's is
  // trusted, and with no start since an end, more composing text or a key
  // pressed inside the composition says the end was not the browser's. That end is then taken back,
  // and the composition goes on as if it had not come.
  //
  // The composition last opened: its field, the text it showed last, the
  // composing text an entry written during it held (undefined when none was
  // written), whether another text was composed after that write, whether an
  // end has come for it, and how to take that end back.
  let composition = null;
  // The field a key the input method took was pressed in, until the next key
  // press: text the browser inserts there in that time is the key's, also
  // with no composition around it.
  let fieldOfTakenKey = null;

  /** The browser opened a composition in a field. */
  function openComposition(field) {
    if (!takesEntry(field)) return;
    composition = {
      field,
      text: '',
      written: undefined,
      composedOn: false,
      ended: false,
      endedByEvent: false,
      undoEnd: null,
    };
  }

  /**
   * The composition in `field` goes on although a `compositionend` came for
   * it, with no start since: the end was not the browser's and is taken back.
   */
  function takeBackEnd(field) {
    if (composition?.field !== field || !composition.endedByEvent) return;
    composition.ended = false;
    composition.endedByEvent = false;
    composition.undoEnd?.();
    composition.undoEnd = null;
  }

  /** Text was composed in a field: note it for the composition's end. */
  function noteComposingText(e) {
    const field = e.target;
    if (!takesEntry(field)) return;
    if (composition?.field !== field) openComposition(field);
    takeBackEnd(field);
    // Composing text after a composition left with no end, and no start
    // since, is the composition going on too.
    composition.ended = false;
    composition.text = e.data ?? '';
    if (composition.written !== undefined && composition.text !== composition.written) {
      composition.composedOn = true;
    }
    fieldsEditedByKey.add(field);
  }

  /**
   * Whether the field shows composing text that no entry written holds yet:
   * typing not yet ended, as text typed with plain keys is.
   *
   * @param {Element} el
   * @returns {boolean}
   */
  function composesUnwrittenText(el) {
    return (
      composition?.field === el &&
      !composition.ended &&
      composition.text !== '' &&
      (composition.written === undefined || composition.composedOn)
    );
  }

  /**
   * The browser changed the field's text by other means than composing: the
   * composition is over. The browser sends no end where the composing text is
   * removed with an editing key (a dead key's accent shown, then Backspace).
   * Nothing was entered by it; what the field holds is judged as after any
   * other key.
   */
  function closeCompositionLeft(field) {
    if (composition?.field !== field || composition.ended) return;
    composition.ended = true;
  }

  /** The open composition ended: its text, if it entered any, is a new entry. */
  function endComposition(field) {
    const ended = composition;
    if (ended?.field !== field || ended.ended) return;
    ended.ended = true;
    ended.endedByEvent = true;
    if (ended.text === '') return;
    if (ended.written !== undefined && !ended.composedOn) return;
    const wasMadeAgain = entryMadeAgain.has(field);
    const hadWritten = entryLastWritten.has(field);
    const lastWritten = entryLastWritten.get(field);
    ended.undoEnd = () => {
      if (!wasMadeAgain) entryMadeAgain.delete(field);
      if (hadWritten) entryLastWritten.set(field, lastWritten);
    };
    fieldsEditedByKey.add(field);
    noteEntryMadeAgain(field);
  }

  /** Nothing of a composition or of a key the input method took is kept. */
  function forgetComposition() {
    composition = null;
    fieldOfTakenKey = null;
  }

  /**
   * The browser inserted text in a field with no waiting press to stand for
   * it: text a key the input method took entered with no composition, or text
   * pasted. What the field holds is a new entry. Text a page inserts between
   * a key the input method took and the next key press cannot be told from
   * that key's own and is taken for it.
   */
  function noteTextInserted(e) {
    const field = e.target;
    if (!takesEntry(field)) return;
    const byTakenKey = e.inputType === 'insertText' && fieldOfTakenKey === field;
    if (!byTakenKey && e.inputType !== 'insertFromPaste') return;
    fieldsEditedByKey.add(field);
    noteEntryMadeAgain(field);
  }

  let lastSelectTimestamp = 0;
  let lastFileInputClickEl = null;
  let lastFileInputClickTime = 0;
  let lastMousedownTime = 0;
  let lastMousedownEl = null;
  // The control a label click's activation is about to click (#670).
  let labelForwardedTo = null;

  // Track mousedown for blur-caused change suppression.
  // When clicking a different element, the sequence is:
  // mousedown → blur → change → focus → mouseup → click
  // We need to know about the mousedown BEFORE the change fires.
  document.addEventListener(
    'mousedown',
    (e) => {
      if (!e.isTrusted) return;
      // An Alt held at a pointer press is a modifier (#759).
      altAlone = null;
      notePressForScroll(e);
      if (!active) return;
      // A scroll still settling was made before this press of the left, the
      // middle or the right button (the buttons the desktop records too).
      if (e.button <= 2) writeSettledScroll();
      lastMousedownTime = Date.now();
      lastMousedownEl = e.target;
      pressInTask = true;
      setTimeout(() => {
        pressInTask = false;
      }, 0);
      writeEntryEndedByPointer(e.target);
      // The press ends the typing in the tab's other documents too, which see
      // nothing of it: the worker tells them, and stores what this document
      // writes next (the click of this press) behind what they write.
      // (Sent as its own literal send, as every capture-path message is: the
      // message table in the runtime doc is checked against these sites.)
      try {
        chrome.runtime.sendMessage({ type: 'POINTER_PRESSED' }).catch(() => undefined);
      } catch {
        // Worker unavailable (a teardown): nothing to tell.
      }
      // A right-click is the press of the right button, as on the desktop
      // (#715): the browser's menu request comes at the press or at the
      // release as the system has it, and a page can keep it from arriving.
      if (e.button === 2) writeRightClick(e);
    },
    { capture: true, passive: true },
  );

  /**
   * Write a `right_click` with the position, the modifiers and the held keys
   * of the event: the press of the right button, or a menu request that no
   * such press came before. A press picked on the body or the document
   * element is not written.
   *
   * @param {MouseEvent} e
   */
  function writeRightClick(e) {
    const el = e.target.closest(INTERACTIVE) ?? e.target;
    if (el === document.body || el === document.documentElement) return;
    writeSettledScroll();
    resolvePendingKeys();
    appendAction({
      type: 'right_click',
      timestamp: Date.now(),
      x: e.clientX,
      y: e.clientY,
      modifiers: modifiersOf(e, keysKnown()),
      held_keys: heldKeys(),
      element: describeElement(el),
    });
    markUserAction();
  }

  /**
   * Remember a trusted click on a file input: the `file_upload` its dialog
   * leads to is written only when the input saw one.
   *
   * @param {Element} el — the clicked element
   */
  function noteFileInputClick(el) {
    if (el.tagName === 'INPUT' && el.type === 'file') {
      lastFileInputClickEl = el;
      lastFileInputClickTime = Date.now();
    }
  }

  document.addEventListener(
    'click',
    (e) => {
      // A click the page was sent with no press before it (a page that keeps
      // its pointer press from becoming a mouse press) is a pointer press too.
      if (e.isTrusted) altAlone = null;
      if (!active) return;
      if (!e.isTrusted) return;
      // A click with no pointer, sent while the browser handles a written key
      // (Enter or Space on a button, an arrow key in a radio group, Enter's
      // implicit submission), is that key's effect: the key is the record
      // (#695). It still opens a file input's dialog, and it is the moment the
      // activation happens, which a Space press reaches only at its release.
      if (e.pointerType === '' && keyEventInTask) {
        noteFileInputClick(e.target);
        markUserAction();
        return;
      }
      // The click a native select sends when its list closes from the keyboard
      // carries no pointer: the keys pressed inside the open list do not reach
      // the page, so the closing is not a click anyone made (#704).
      if (e.pointerType === '' && e.detail === 0 && e.target.tagName === 'SELECT') {
        markUserAction();
        return;
      }
      // Suppress synthetic clicks from native select confirmation (Enter/click on option)
      if (
        e.detail === 0 &&
        lastSelectTimestamp > 0 &&
        Date.now() - lastSelectTimestamp < SELECT_SYNTHETIC_CLICK_WINDOW
      )
        return;
      const el = e.target.closest(INTERACTIVE) ?? e.target;
      if (el === document.body || el === document.documentElement) return;
      // A scroll still settling was made before this click, also where the
      // page kept its press from reaching the document.
      writeSettledScroll();
      // The file input the click opens is the one it landed on, whatever
      // control holds it; a label's click reaches its input as the click the
      // label sends on.
      const path = e.composedPath();
      noteFileInputClick(path[0]);
      // A label's activation sends a second click on to its control before the
      // next task: the person made one click, recorded as the first (#670). The
      // composed path finds a label in an open shadow root and one holding an
      // interactive child; a closed shadow root hides its label (ECP-12).
      if (labelForwardedTo !== null && path[0] === labelForwardedTo) {
        labelForwardedTo = null;
        return;
      }
      const label = path.find((n) => n.tagName === 'LABEL');
      if (label?.control && !path.includes(label.control)) {
        const control = label.control;
        labelForwardedTo = control;
        setTimeout(() => {
          if (labelForwardedTo === control) labelForwardedTo = null;
        }, 0);
      }
      // A key press still waiting was no text: it is written, and named as
      // held, ahead of this action.
      resolvePendingKeys();
      appendAction({
        type: 'click',
        timestamp: Date.now(),
        x: e.clientX,
        y: e.clientY,
        modifiers: modifiersOf(e, keysKnown()),
        held_keys: heldKeys(),
        element: describeElement(el),
      });
      markUserAction();
    },
    { capture: true, passive: true },
  );

  // ─── Context menu request ─────────────────────────────────────────────────────

  document.addEventListener(
    'contextmenu',
    (e) => {
      if (e.isTrusted) altAlone = null;
      if (!active) return;
      if (!e.isTrusted) return;
      // A menu asked for with a key (the Menu key, Shift+F10) is that key's
      // effect, sent while the browser handles the key: the key is the record.
      if (e.button !== 2 && keyEventInTask) {
        markUserAction();
        return;
      }
      // A request that carries the right button follows a press of that
      // button, which is the record, wherever and whenever it was made:
      // another button pressed in between, or a release over another
      // document, changes nothing about that. A request that carries no
      // right button (a long press on a touch screen) has no press, and is
      // written here.
      if (e.button === 2) return;
      writeRightClick(e);
    },
    { capture: true, passive: true },
  );

  // ─── Keyboard capture ─────────────────────────────────────────────────────────
  // Writes every key press that is not text as a `key`, on the focused element
  // or on the body when nothing is focused: named keys (Enter, Backspace, F2),
  // shortcuts, and character keys that entered no text. Shift, Ctrl and AltGr
  // pressed alone, and keys the input method takes, are no press to write; an
  // Alt pressed alone is written when it is let go (`altAlone`). Each press is written with the browser's own repeat flag, so a held
  // key's generated presses are told from the physical one.

  /**
   * The elements the focus passes through, outermost first: the document's
   * active element (the host of a shadow tree that holds the focus), then the
   * active element of each shadow root on the way to the element the focus
   * rests on, which is the last. A closed root is read through the
   * extension's own accessor, so a Space typed into a field inside one is
   * still seen as typed text.
   *
   * @returns {Element[]}
   */
  function focusPath() {
    const path = [];
    let el = document.activeElement;
    while (el) {
      path.push(el);
      let root = el.shadowRoot;
      if (!root) {
        try {
          root = chrome.dom?.openOrClosedShadowRoot(el) ?? null;
        } catch {
          root = null; // not an element that can host a shadow tree
        }
      }
      el = root?.activeElement ?? null;
    }
    return path;
  }

  /**
   * Mark that a written key's event is being dispatched. The browser sends a
   * derived click from inside that dispatch, as the event's default action, so
   * the mark must outlive this listener and is dropped by the next timer task.
   * A microtask would drop it too early: it runs as the listener returns,
   * ahead of the default action.
   */
  function markKeyEvent() {
    keyEventInTask = true;
    setTimeout(() => {
      keyEventInTask = false;
    }, 0);
  }

  document.addEventListener(
    'keydown',
    (e) => {
      if (!e.isTrusted) return;
      leftCtrlLetGo = leftCtrlLetGoWithinAltGr(leftCtrlLetGo, e, keysDown);
      // Read before this press is among the keys down: the other Alt held.
      const altWaits = altWaitingAlone(altAlone?.code ?? null, e, keysDown);
      if (altWaits === null || !active) altAlone = null;
      noteScrollInput(e);
      // A paste key marks its field also while the recording is off (ECP-15).
      if (!active) {
        if (isPasteKey(e)) markTakenPasteOrDrop(textTaker(focusPath().at(-1)));
        return;
      }
      // A scroll still settling was made before this press. (A repeat is no
      // new press: the scroll a held key makes is one gesture.)
      if (!e.repeat) writeSettledScroll();
      // Every keydown restates whether this physical key's press is a written one.
      pressedKeysDown.delete(e.code);
      // This keydown is the one the key is down by when it is the press, or the
      // first keydown of the key this document sees.
      const downByThis = !e.repeat || !keysDown.has(e.code);
      // A repeat of a key this document did not see go down: where another
      // document named it, it stays named, and its release is reported
      // whatever this keydown is written as.
      if (e.repeat && !keysDown.has(e.code)) repeatedFromElsewhere.add(e.code);
      if (downByThis) {
        keysDown.delete(e.code);
        keysDown.set(e.code, null);
      }
      // A field focused before the recording began has no value noted yet: the
      // one it holds now is what the first keystroke is about to change.
      const fieldInFocus = document.activeElement;
      if (fieldInFocus && takesEntry(fieldInFocus) && !fieldValueAtFocus.has(fieldInFocus)) {
        fieldValueAtFocus.set(fieldInFocus, fieldInFocus.value);
      }
      // What the event reports decides what the press is; what is written is
      // what the person held (#862).
      const reported = modifiersOf(e);
      const modifiers = modifiersOf(e, keysKnown());
      // A key the input method takes is reported with key code 229, also where
      // the browser names it as the key it would be without the input method.
      const kind = keyPressKind(e.key, e.isComposing || e.keyCode === 229);
      // A key the input method took counts for its field until the next press.
      fieldOfTakenKey =
        kind === 'composed' && fieldInFocus && takesEntry(fieldInFocus) ? fieldInFocus : null;
      const shortcut = isShortcut(reported, ALT_ENTERS_CHARACTERS);
      const focused = focusPath();
      const field = focused.at(-1) ?? null;
      const byParts = takesTextByParts(field);
      // A field that took a paste or a drop is recorded by its keys.
      const marked = focused.some((el) => fieldsTakenPasteOrDrop.has(el));
      // A press that enters a character where anything takes it.
      const character = kind === 'character' && !shortcut;
      // Whether the press can turn out to be text of the field, which is known
      // only after it. A space in a date or time field opens its picker and is
      // no text of the field.
      const mayBeText = character && !marked && mayTakeText(field) && !(byParts && e.key === ' ');
      // The character keys typed into a date or time field wait together.
      const inRun = mayBeText && byParts;
      // A dead key waits for the character key after it.
      const dead = mayBeText && !byParts && e.key === 'Dead';
      // A character pressed on a sensitive element is never written under its
      // own name, whether or not the element takes text.
      // The sensitive element can be the one in focus or a shadow host it
      // sits in (a widget named as a one-time code, its cells unnamed). A
      // key is written on the outermost element, so under a sensitive host
      // every character key is the host's masked entry; the element in
      // focus is exempt as a control that takes no typed text only where no
      // host above it is sensitive. A key of the numeric keypad pressed
      // with Alt alone counts as a character key here: a run of them enters
      // the character with that code, with Num Lock on or off.
      const altCode = reported.alt && !reported.ctrl && !reported.meta && /^Numpad\d$/.test(e.code);
      const sensitiveHost = focused.slice(0, -1).findLast(isSensitiveElement) ?? null;
      const sensitiveField = isSensitiveElement(field) && !takesNoTypedText(field) ? field : null;
      const secret = character || altCode ? (sensitiveField ?? sensitiveHost) : null;
      // The keys held at a masked character are not written on the scroll it
      // causes either.
      if (secret) scrollInputModifiers = null;
      // A press before this one that still waits has had its chance: the
      // browser enters a key's text before the next key. A run goes on with
      // a press that belongs to it. A dead key waits for the next key press
      // in its field, through the modifiers and the input method's keys
      // pressed on the way: its accent goes into the character a character
      // key enters, and the browser can enter the bare accent with a key of
      // another kind, while it handles that key (#769). Once such a key
      // waits behind it, the press after that ends the wait of both.
      const keyBehindWaits = pendingKeys.some((press) => press.behindDead);
      const goesOn = inRun
        ? (press) => press.byParts && press.field === field
        : keyBehindWaits
          ? undefined
          : (press) => press.dead && !press.keyBehindDeadKey && press.field === field;
      resolvePendingKeys(goesOn);
      // A character key that is no dead key: no accent of a dead key written
      // as a `key` waits past it.
      if (mayBeText && !dead) deadKeyWrittenIn = null;
      keyBehindDeadKeyDown = null;
      keyWithOwnTextDown = null;
      // The entry the person made in the field is complete before this press,
      // and the browser's `change` for it comes only while it handles the
      // press (Enter's submission, the blur Tab causes), or later. Noted here
      // as it stands, it is written ahead of the key (#703).
      // A key pressed inside a composition says it is still open.
      if (e.isComposing && fieldInFocus) takeBackEnd(fieldInFocus);
      // A paste key also has an entry filled in with no key written ahead of
      // it: the paste is about to mark the field (#998).
      const pasteKey = isPasteKey(e);
      if (pasteKey) pasteKeysDown.add(e.code);
      const unwritten =
        fieldInFocus &&
        (pasteKey
          ? holdsEntryAheadOfMark(fieldInFocus)
          : hasUnwrittenEntry(fieldInFocus) &&
            entryLastWritten.get(fieldInFocus) !== fieldInFocus.value);
      const entry = unwritten ? { value: fieldInFocus.value } : null;
      // A key that can become the field's text (a character key that is no
      // shortcut, or a key the input method takes) is a key pressed in the
      // field. Whether it makes what the field holds a new entry is known
      // when its text arrives (`noteEntryMadeAgain`): a key the page cancels
      // enters nothing, and the entry written before it is not written again.
      // For a key the input method takes it is known at the end of the
      // composition (`endComposition`) or when its text is inserted with none
      // (`noteTextInserted`).
      const entersText = mayBeText || kind === 'composed';
      if (entersText && fieldInFocus && takesEntry(fieldInFocus)) {
        fieldsEditedByKey.add(fieldInFocus);
      }
      // An Alt pressed with no other modifier held is written when it is let
      // go with no key, pointer press or wheel turn in between, as the press
      // it was here: its time, its element, and no modifier, the Alt being
      // the key (#759).
      const altEl = document.activeElement;
      if (altWaits !== null && !e.repeat && !e.isComposing && altEl) {
        altAlone = {
          code: altWaits,
          press: {
            el: altEl,
            field,
            entry,
            code: e.code,
            key: 'Alt',
            // Let go by the time it is written: never named as held.
            downByThis: false,
            secret: null,
            edits: false,
            action: {
              type: 'key',
              timestamp: Date.now(),
              key: 'Alt',
              modifiers: { ...modifiers, alt: false },
              repeat: false,
              code: e.code,
              held_keys: heldKeys(e.code),
              element: describeElement(altEl),
            },
          },
        };
      }
      // No press to write here: a modifier, and a key the input method takes.
      if (kind === 'modifier' || kind === 'composed') return;
      // A key the input method does not take: no composition is open any
      // more, also where the browser sent no end for it (a page that took
      // the composing text out). What it showed is in `entry` above.
      if (fieldInFocus) closeCompositionLeft(fieldInFocus);
      // A key pressed while the Meta key is held may never be seen released.
      if (e.metaKey && e.key !== 'Meta') downUnderMeta.add(e.code);
      const key = keyActionName(e.key);
      // With nothing focused the body is the active element, and the key is
      // written on it. A document with no body has no element to write it on.
      const el = document.activeElement;
      if (!el) return;
      const press = {
        el,
        field,
        entry,
        code: e.code,
        key,
        downByThis,
        byParts: inRun,
        dead,
        // A key that is no character key, pressed behind a dead key that
        // still waits: it is written behind the dead key, once it is known
        // what that was.
        behindDead: !mayBeText && pendingKeys.length > 0,
        secret,
        // What the field held at the press, for a press that waits.
        textAtPress: mayBeText ? textHeld(field) : null,
        // A key other than a plain character can change the field it is
        // pressed in (an editing key, a shortcut that pastes or cuts).
        edits: EDITING_KEYS.includes(key) || shortcut || reported.alt,
        action: {
          type: 'key',
          timestamp: Date.now(),
          key,
          modifiers,
          repeat: e.repeat,
          // The physical key, where the browser names one.
          ...(e.code ? { code: e.code } : {}),
          held_keys: heldKeys(e.code),
          element: describeElement(el),
        },
      };
      // The browser derives a click from a key press while it handles one of
      // the press's events; a press that waits is marked like one written.
      pressedKeysDown.add(e.code);
      markKeyEvent();
      if (mayBeText || press.behindDead) pendingKeys.push(press);
      else writeKeyPress(press);
      if (!mayBeText && !press.behindDead && (key === 'Tab' || key === 'Enter')) {
        keyWithOwnTextDown = {
          code: e.code,
          key,
          secret: Boolean(secret),
          taker: textTaker(field),
          replaces: !selectionCollapsedIn(field),
        };
      }
      if (press.behindDead) {
        // In a sensitive element nothing changes: the dead key there is the
        // element's masked entry.
        const dead = pendingKeys.find((waiting) => waiting.dead);
        keyBehindDeadKeyDown = {
          code: e.code,
          key,
          secret: Boolean(press.secret || dead?.secret || (dead && isSensitiveElement(dead.field))),
        };
      }
      // The paste key marks the field at the key, behind what it wrote ahead
      // of itself: a page that stops the paste leaves the field marked too.
      if (pasteKey) markTakenPasteOrDrop(textTaker(field));
      // A key behind a dead key is written once the browser and the page
      // have handled it: the editable content's text is taken here, before
      // they act, for the entry that key ends.
      if (press.behindDead && editableTypedInto && !editableAtKeyBehind) {
        editableAtKeyBehind = {
          el: editableTypedInto,
          value: editableText(editableTypedInto),
          inputSince: false,
        };
      }
    },
    { capture: true, passive: true },
  );

  // The later events of a press. Each marks its task, because the browser
  // derives a key's click from whichever of the three it acts on: an arrow
  // key's and a link's Enter from keydown, a button's Enter from keypress, a
  // Space press from keyup. Each also settles presses that wait (see the map
  // at `pendingKeys`).
  document.addEventListener(
    'keypress',
    (e) => {
      if (!active) return;
      if (!e.isTrusted) return;
      if (pressedKeysDown.has(e.code)) markKeyEvent();
      // The browser enters a key's text while it handles this event. A press
      // still waiting once that is over entered none: the next timer task
      // comes after it, whether or not the key is released. The browser can
      // hand over the next key presses ahead of that task, so it settles the
      // presses that wait now and leaves a later one waiting (#789).
      if (pendingKeys.some((press) => !press.byParts)) {
        const waitingNow = new Set(pendingKeys);
        setTimeout(() => {
          if (!active) return;
          resolvePendingKeys((press, at, all) => {
            if (!waitingNow.has(press)) return true;
            const waitedThen = all.filter((other) => waitingNow.has(other));
            return waitsForMore(press, waitedThen.indexOf(press), waitedThen);
          });
        }, 0);
      }
    },
    { capture: true, passive: true },
  );

  document.addEventListener(
    'keyup',
    (e) => {
      if (!e.isTrusted) return;
      // A press released with no text entered was a key.
      if (active) resolvePendingKeys(waitsForMore);
      if (keyBehindDeadKeyDown?.code === e.code) keyBehindDeadKeyDown = null;
      if (keyWithOwnTextDown?.code === e.code) keyWithOwnTextDown = null;
      // An Alt let go while it still waits was pressed alone: it is a key.
      // A dead key that waits is left waiting, as at any press of a modifier.
      const aloneAlt = altAlone?.code === e.code ? altAlone.press : null;
      if (aloneAlt) altAlone = null;
      if (active && aloneAlt) writeKeyPress(aloneAlt);
      // A release ends the key's time among the held keys whether or not the
      // recording is on: a key released while it is off is not down after it.
      // The worker is told of the release of a key named as held, and of one
      // this document did not see go down: another document of the tab can
      // have named it. The release of a key typed as text here is not told.
      pasteKeysDown.delete(e.code);
      leftCtrlLetGo = leftCtrlLetGoWithinAltGr(leftCtrlLetGo, e, keysDown);
      const fromElsewhere = repeatedFromElsewhere.delete(e.code);
      if (keysDown.get(e.code) !== null || fromElsewhere) reportHeldKey('up', e.code);
      keysDown.delete(e.code);
      downUnderMeta.delete(e.code);
      // Some systems send the page no release for a key let go while the Meta
      // key is held: once the Meta key is released, no key pressed under it
      // is known to be down. One still held is down again by its next repeat.
      if (e.key === 'Meta') {
        // The keys that went down under it in the tab's other documents are
        // the worker's to forget.
        reportHeldKey('metaup');
        for (const code of downUnderMeta) {
          keysDown.delete(code);
          pressedKeysDown.delete(code);
          pasteKeysDown.delete(code);
        }
        downUnderMeta.clear();
      }
      const pressed = pressedKeysDown.delete(e.code);
      if (active && pressed) markKeyEvent();
    },
    { capture: true, passive: true },
  );

  // A key released while the window does not have the focus sends its keyup
  // elsewhere, so nothing is known to be down once the window loses it. A key
  // still held when the focus returns is down again by its next repeat.
  window.addEventListener(
    'blur',
    (e) => {
      if (!e.isTrusted || e.target !== window) return;
      // No text comes for a press still waiting once the window is left.
      if (active) resolvePendingKeys();
      pressedKeysDown.clear();
      pasteKeysDown.clear();
      keysDown.clear();
      leftCtrlLetGo = false;
      // An Alt still held as the window is left was pressed with whatever
      // took the window away (Alt+Tab), which this document is not told.
      altAlone = null;
      downUnderMeta.clear();
      repeatedFromElsewhere.clear();
      // A press held for a scroll is released elsewhere.
      scrollPressHeld = false;
      reportHeldKey('blur');
    },
    { capture: true, passive: true },
  );

  // The focus a pointer press gives this window: the keys held in the
  // document that had it are released here from now on, which the worker is
  // told (#779). A focus that comes any other way says nothing of the keys.
  window.addEventListener(
    'focus',
    (e) => {
      if (!e.isTrusted || e.target !== window) return;
      if (pressInTask) reportHeldKey('focus');
    },
    { capture: true, passive: true },
  );

  // A page that is left takes its waiting presses with it: no text comes for
  // them, so they are written as the keys they were while the page still can.
  window.addEventListener(
    'pagehide',
    (e) => {
      if (!e.isTrusted) return;
      if (active) resolvePendingKeys();
    },
    { capture: true, passive: true },
  );

  // ─── Text input & file upload capture ────────────────────────────────────────

  document.addEventListener(
    'change',
    (e) => {
      if (!active) return;
      if (document.visibilityState === 'hidden') return;
      const el = e.target;

      // File inputs: allow if preceded by a click on the same file input (user selected via dialog).
      // Playwright's fileChooser.setFiles() produces untrusted change events, but the preceding
      // click on the file input is trusted and already recorded, as the click or as
      // the key that opened the dialog.
      if (el.tagName === 'INPUT' && el.type === 'file') {
        if (el === lastFileInputClickEl && Date.now() - lastFileInputClickTime < 10000) {
          const files = Array.from(el.files ?? []).map((f) => ({
            name: f.name,
            size: f.size,
            mime: f.type,
          }));
          if (files.length > 0) {
            appendAction({
              type: 'file_upload',
              timestamp: Date.now(),
              element: describeElement(el),
              files,
            });
          }
        }
        return;
      }

      if (!e.isTrusted) return;

      if (el.tagName === 'SELECT') {
        lastSelectTimestamp = Date.now();
        appendAction({
          type: 'select',
          timestamp: Date.now(),
          element: describeElement(el),
          value: el.options[el.selectedIndex]?.text ?? el.value,
        });
        return;
      }

      // A checkbox or radio toggle is recorded by what the person did: the
      // click, on the control or on its label, or the key that toggled it
      // (#695); its change carries no entered value (#654).
      if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) return;

      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        fieldValueAtFocus.set(el, el.value);
        fieldsEditedByKey.delete(el);
        fieldsChangedByInput.delete(el);
        // A field that took a paste or a drop gets no `type` (#998).
        if (fieldsTakenPasteOrDrop.has(el)) return;
        // An entry already written, ahead of the key that followed it,
        // is not written again.
        if (entryLastWritten.get(el) === el.value) return;
        // What a key behind a dead key left in the field is that key's
        // effect, and no entry.
        if (valueLeftByKeyBehind.get(el) === el.value) return;
        // Suppress change events caused by blur from clicking a submit button within the same form.
        // When the user clicks submit, the input blurs and fires change. But the user's
        // intent is captured by the click — the type was already captured earlier (or will
        // be captured when the user explicitly tabs/clicks away without submitting).
        // Event order: mousedown(submit) → blur(input) → change(input) → click(submit)
        if (blurFollowsPressOnSubmitOf(el)) return;
        writeEntry(el);
      }
    },
    { capture: true, passive: true },
  );

  /** Whether `el` loses the focus to a press on a submit control of its own form. */
  function blurFollowsPressOnSubmitOf(el) {
    return (
      !!lastMousedownEl &&
      lastMousedownEl !== el &&
      Date.now() - lastMousedownTime < 100 &&
      pressesSubmitOfItsForm(el, lastMousedownEl)
    );
  }

  /**
   * A field loses the focus holding an entry not yet written: it is written
   * here. The browser's `change` cannot be waited for: it sends none where the
   * field holds what it held before the first edit since it took the focus,
   * which an entry made again does. Where it sends one, it comes first and
   * leaves no entry unwritten.
   */
  function writeEntryAtBlur(e) {
    if (!active || !e.isTrusted) return;
    const el = e.target;
    if (!hasUnwrittenEntry(el) || entryLastWritten.get(el) === el.value) return;
    if (blurFollowsPressOnSubmitOf(el)) return;
    writeEntry(el);
  }

  // ─── A field taking the focus ─────────────────────────────────────────────────
  // Writes nothing: where the focus goes is the effect of the input that moved
  // it. What the field holds as it takes the focus is what its entry is
  // compared with.

  document.addEventListener(
    'focusin',
    (e) => {
      if (!active) return;
      if (!takesEntry(e.target)) return;
      fieldValueAtFocus.set(e.target, e.target.value);
      fieldsEditedByKey.delete(e.target);
      fieldsChangedByInput.delete(e.target);
      entryLastWritten.delete(e.target);
      entryMadeAgain.delete(e.target);
      valueLeftByKeyBehind.delete(e.target);
    },
    { capture: true, passive: true },
  );

  // ─── Drag and drop capture ────────────────────────────────────────────────────

  // The node the drag started from, which its end reaches even where the page
  // removed it (inside an open shadow root too), and the element a document
  // listener saw start it, which the actions describe.
  let dragSource = null;
  let dragSourceElement = null;

  /** The drag in flight has ended. */
  function endDrag() {
    dragSource = null;
    dragSourceElement = null;
  }

  /**
   * The end of a drag, heard on its source: it releases the source.
   *
   * @param {DragEvent} e
   */
  function onDragSourceEnd(e) {
    if (!e.isTrusted) return;
    e.currentTarget.removeEventListener('dragend', onDragSourceEnd, { capture: true });
    if (dragSource === e.currentTarget) endDrag();
  }

  document.addEventListener(
    'dragstart',
    (e) => {
      if (!e.isTrusted) return;
      if (active) resolvePendingKeys();
      const held = heldKeys();
      const modifiers = modifiersOf(e, keysKnown());
      // The browser sends the page no key events during a drag, so a key
      // released in that time is never seen to go up: from the start of the
      // drag nothing is known to be down.
      keysDown.clear();
      leftCtrlLetGo = false;
      repeatedFromElsewhere.clear();
      if (!active) return;
      dragSource = e.composedPath()[0];
      // A drag of selected text starts on its text node: the source is the
      // element that holds the text.
      dragSourceElement = e.target.nodeType === 3 ? e.target.parentElement : e.target;
      // The drag's end reaches its source even where the page removed the
      // source during the drag, and the document then hears nothing of it.
      dragSource.addEventListener('dragend', onDragSourceEnd, {
        capture: true,
        passive: true,
      });
      appendAction({
        type: 'drag_start',
        timestamp: Date.now(),
        modifiers,
        held_keys: held,
        element: describeElement(dragSourceElement),
      });
      // Told behind the `drag_start`, which still names the keys held in the
      // tab's other documents as it names this document's.
      reportHeldKey('clear');
      markUserAction();
    },
    { capture: true, passive: true },
  );

  document.addEventListener(
    'drop',
    (e) => {
      // A drop marks its field also while the recording is off (ECP-15).
      if (!active) {
        if (e.isTrusted) markTakenPasteOrDrop(fieldTakingText(e));
        return;
      }
      // Allow drop if we have an active drag source from a trusted dragstart,
      // even if the drop event itself is untrusted (Playwright simulation).
      if (!e.isTrusted && !dragSourceElement) return;
      // No key is known to be down at the end of a drag, wherever it started:
      // the page was sent no key events while it lasted.
      keysDown.clear();
      leftCtrlLetGo = false;
      repeatedFromElsewhere.clear();
      reportHeldKey('clear');
      // The browser enters the dropped text after this event: what the field
      // holds now is what it held before the drop (#998).
      const field = fieldTakingText(e);
      writeEntryAheadOfMark(field);
      appendAction({
        type: 'drop',
        timestamp: Date.now(),
        modifiers: modifiersOf(e, keysKnown()),
        held_keys: heldKeys(),
        element: describeElement(e.target),
        source_element: dragSourceElement ? describeElement(dragSourceElement) : null,
        x: e.clientX,
        y: e.clientY,
      });
      markTakenPasteOrDrop(field);
      endDrag();
    },
    { capture: true, passive: true },
  );

  document.addEventListener(
    'dragend',
    () => {
      endDrag();
    },
    { capture: true, passive: true },
  );

  // ─── Paste capture (#998) ─────────────────────────────────────────────────────
  // The browser's paste command comes before the pasted text enters the field.
  // A paste key down at it is its record; a paste with none (the browser's own
  // menu) is written as the `paste` action, standing in for the click on Paste
  // the browser does not deliver. Either way the field is marked, also while
  // the recording is off. What the event carries is never read.

  document.addEventListener(
    'paste',
    (e) => {
      if (!e.isTrusted) return;
      const field = fieldTakingText(e);
      // A paste while the recording is off marks its field and writes nothing.
      if (active && pasteKeysDown.size === 0) {
        writeEntryAheadOfMark(field);
        // The element is the field or the editable content pasted into; in a
        // shadow tree, the host the document sees, as for a key.
        const inDocument = field?.getRootNode?.() === document;
        appendAction({
          type: 'paste',
          timestamp: Date.now(),
          element: describeElement(inDocument ? field : e.target),
        });
        markUserAction();
      }
      markTakenPasteOrDrop(field);
    },
    { capture: true, passive: true },
  );

  // ─── Scroll capture ───────────────────────────────────────────────────────────
  // A scroll gesture is one action, written once it settles (core CP-16): no
  // scroll event for SCROLL_DEBOUNCE (300 ms), a press of a key or of the pointer,
  // a scroll input with other modifier keys held (#1096), or the end of typing
  // the worker asks for at a stop and a step commit. A
  // press ends it ahead of its own action, so the scroll stands where the
  // person made it, ahead of what they did next. It is written only where the
  // distance is past the floor (>200px), to leave out minor adjustments.
  //
  // A scroll is the person's only where it begins while their own scroll input
  // is in progress (core CP-6, extension ECP-12): a scrollbar or a middle button
  // held down, a touch held, or a wheel turn, a key press or a lifted touch no
  // longer ago than SCROLL_DEBOUNCE. A scroll that begins with none of them is
  // the page's own and is not followed.

  let scrollPressHeld = false;
  let scrollInputAt = -Infinity;
  // The modifier keys held at the person's last scroll input (#1096); null
  // where they are not stated: a character key masked as a sensitive entry's.
  let scrollInputModifiers = null;

  let scrollTimer = null;
  let scrollTarget = null;
  let scrollStartY = null;
  let scrollStartX = null;
  // The modifier keys held at the last scroll input the scroll moved on: taken
  // at each of its scroll events, so a key that ends the scroll leaves them.
  let scrollModifiers = null;

  /** Write the scroll still settling, if any, and end it. */
  function writeSettledScroll() {
    if (scrollTarget === null) return;
    const el = scrollTarget;
    const startY = scrollStartY;
    const startX = scrollStartX;
    const modifiers = scrollModifiers;
    forgetScroll();
    if (!active) return;
    const deltaY = Math.abs(el.scrollTop - startY);
    const deltaX = Math.abs(el.scrollLeft - startX);
    if (deltaY > 200 || deltaX > 200) {
      appendAction({
        type: 'scroll',
        timestamp: Date.now(),
        element: el === document.documentElement ? null : describeElement(el),
        scroll_top: el.scrollTop,
        scroll_left: el.scrollLeft,
        delta_y: el.scrollTop - startY,
        delta_x: el.scrollLeft - startX,
        ...(modifiers && { modifiers }),
      });
      markUserAction();
    }
  }

  /** End the scroll still settling, if any, without writing it. */
  function forgetScroll() {
    clearTimeout(scrollTimer);
    scrollTimer = null;
    scrollTarget = null;
    scrollStartY = null;
    scrollStartX = null;
    scrollModifiers = null;
  }

  /** Whether the person's own scroll input is in progress. */
  function personIsScrolling() {
    return scrollPressHeld || Date.now() - scrollInputAt <= 300;
  }

  /** Whether a pointer press lands on a scrollbar of the element it hits. */
  function pressIsOnScrollbar(e) {
    const el = e.target;
    if (!el || el.nodeType !== 1) return false;
    if (el === document.documentElement) {
      return e.clientX >= el.clientWidth || e.clientY >= el.clientHeight;
    }
    if (el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth) return false;
    const box = el.getBoundingClientRect();
    const left = box.left + el.clientLeft;
    const top = box.top + el.clientTop;
    return (
      e.clientX < left ||
      e.clientX >= left + el.clientWidth ||
      e.clientY < top ||
      e.clientY >= top + el.clientHeight
    );
  }

  /** The person's wheel turn, key press or lifted touch is scroll input. */
  function noteScrollInput(e) {
    if (!e.isTrusted) return;
    scrollInputAt = Date.now();
    noteScrollInputModifiers(e);
    // An Alt held at a wheel turn is a modifier (#759).
    if (e.type === 'wheel') altAlone = null;
  }

  /** A lifted touch ends the touch held; its scroll may still run on. */
  function noteTouchLifted(e) {
    if (!e.isTrusted) return;
    scrollPressHeld = false;
    scrollInputAt = Date.now();
    noteScrollInputModifiers(e);
  }

  /**
   * Keep the modifier keys held at scroll input `e`. A touch event reports
   * no AltGr (it has no `getModifierState`), so at a touch they are not stated.
   */
  function noteScrollInputModifiers(e) {
    const modifiers = typeof e.getModifierState === 'function' ? modifiersOf(e, keysKnown()) : null;
    // A change in the keys held ends the scroll: each scroll states the keys
    // held at all of its input. A key press ends it on its own, and its
    // repeat is no new press.
    if (e.type !== 'keydown' && scrollTarget !== null && !sameKeys(scrollModifiers, modifiers)) {
      writeSettledScroll();
    }
    scrollInputModifiers = modifiers;
  }

  /** Whether two sets of modifier keys, either null where not stated, are the same. */
  function sameKeys(a, b) {
    if (a === null || b === null) return a === b;
    return Object.keys(a).every((key) => a[key] === b[key]);
  }

  /** A press of the middle button, or on a scrollbar, holds scroll input. */
  function notePressForScroll(e) {
    scrollPressHeld = e.button === 1 || (e.button === 0 && pressIsOnScrollbar(e));
    if (scrollPressHeld) noteScrollInputModifiers(e);
  }

  document.addEventListener('wheel', noteScrollInput, { capture: true, passive: true });

  document.addEventListener(
    'touchstart',
    (e) => {
      if (!e.isTrusted) return;
      scrollPressHeld = true;
      noteScrollInputModifiers(e);
      altAlone = null;
    },
    { capture: true, passive: true },
  );

  // A pointer press ends the wait of an Alt held at it, also where the page
  // keeps it from becoming the mouse press the listeners above are sent (#759).
  document.addEventListener(
    'pointerdown',
    (e) => {
      if (e.isTrusted) altAlone = null;
    },
    { capture: true, passive: true },
  );

  document.addEventListener('touchend', noteTouchLifted, { capture: true, passive: true });

  document.addEventListener('touchcancel', noteTouchLifted, { capture: true, passive: true });

  document.addEventListener(
    'mouseup',
    (e) => {
      if (e.isTrusted) scrollPressHeld = false;
    },
    { capture: true, passive: true },
  );

  document.addEventListener(
    'scroll',
    (e) => {
      if (!active) {
        // A scroll made while the recording is off is no part of it.
        forgetScroll();
        return;
      }
      // A scroll that begins with no input of the person's is the page's own.
      if (scrollTarget === null && !personIsScrolling()) return;
      const el = e.target === document ? document.documentElement : e.target;

      if (scrollStartY === null) {
        scrollStartY = el.scrollTop;
        scrollStartX = el.scrollLeft;
      }
      scrollTarget = el;
      scrollModifiers = scrollInputModifiers;

      clearTimeout(scrollTimer);
      scrollTimer = setTimeout(() => {
        writeSettledScroll();
      }, 300);
    },
    { capture: true, passive: true },
  );

  // ─── Contenteditable capture ──────────────────────────────────────────────────
  // Typing in editable content is noted at its `input` and written as one
  // `type` when the typing ends (`writeEditableEntry`): here when the element
  // loses the focus, which it also does when the window does.

  document.addEventListener(
    'input',
    (e) => {
      if (!active) return;
      if (!e.isTrusted) return;
      // What the keys that wait made the browser enter is their effect: no
      // typing in the field or the editable content it lands in.
      if (enteredByKeysThatWait(e)) return;
      valueLeftByKeyBehind.delete(e.target);
      if (e.inputType === 'insertText') deadKeyWrittenIn = null;
      pendingKeysBecameText(e);
      if (takesEntry(e.target)) fieldsChangedByInput.add(e.target);
      if (e.inputType === 'insertCompositionText') {
        noteComposingText(e);
      } else {
        closeCompositionLeft(e.target);
        noteTextInserted(e);
      }
      if (document.visibilityState === 'hidden') return;
      const el = e.target;
      if (
        el.getAttribute('contenteditable') !== 'true' &&
        el.getAttribute('contenteditable') !== ''
      )
        return;
      if (fieldsTakenPasteOrDrop.has(el)) return;
      // Typing in another element ends the typing in the one before it.
      if (editableTypedInto !== el) writeEditableEntry();
      editableTypedInto = el;
      if (editableAtKeyBehind?.el === el) editableAtKeyBehind.inputSince = true;
    },
    { capture: true, passive: true },
  );

  document.addEventListener(
    'blur',
    (e) => {
      if (e.target === editableTypedInto) writeEditableEntry();
      writeEntryAtBlur(e);
    },
    { capture: true, passive: true },
  );

  // The start and the end of a composition (see the map at `composition`).
  // Neither writes anything: the entry is written where plain typing's is.
  document.addEventListener(
    'compositionstart',
    (e) => {
      if (!active) return;
      if (!e.isTrusted) return;
      openComposition(e.target);
    },
    { capture: true, passive: true },
  );

  document.addEventListener(
    'compositionend',
    (e) => {
      if (!active) return;
      endComposition(e.target);
    },
    { capture: true, passive: true },
  );

  // ─── The end of typing the worker asks for ───────────────────────────────────
  // Two ends of typing are not this document's to see: a step commit or a stop
  // (the entry belongs to that step and that recording, whether or not the
  // focus left the page first), and a pointer press in another frame of the
  // tab. The worker asks, and is answered once what was written is stored, so
  // a commit that waited on the answer holds the entry.

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id) return false;
    // Either answer names the last report of held keys this recorder sent:
    // the worker waits for it before it names a key held here to an action
    // of another frame.
    if (message?.type === 'HELD_KEY_REPORTS') {
      sendResponse({ ok: true, heldReports: { ...heldReports } });
      return false;
    }
    if (message?.type !== 'END_TYPING') return false;
    // The worker ends the typing at a pointer press in another frame of the
    // tab, where an Alt held is a modifier, and at a step commit, which a
    // press in the panel makes.
    altAlone = null;
    if (!active) {
      sendResponse({ ok: true, heldReports: { ...heldReports } });
      return false;
    }
    endTyping().then(() => sendResponse({ ok: true, heldReports: { ...heldReports } }));
    return true;
  });

  // Readiness signal — reported only AFTER every listener above is attached, so a
  // reader knows the frame is actually ready to capture (unlike __docentLoaded,
  // set at the top of this IIFE before any listener exists, which would
  // under-report). The recorder runs in the content-script ISOLATED world, so a
  // window.* flag here is invisible to the page's main world; readiness is instead
  // reported to the service worker via FRAME_READY. That message also confirms —
  // more strongly than mere frame existence — that this frame's recorder is live,
  // so the SW trusts its APPEND_ACTIONs. The timestamp is stamped here, before the
  // message hop, on the same wall clock the SW uses, so the inject→ready window can
  // be measured without cross-process skew.
  try {
    chrome.runtime.sendMessage({ type: 'FRAME_READY', readyAt: Date.now(), url: location.href });
  } catch {
    // SW unavailable (e.g. during teardown) — readiness reporting is best-effort.
  }
})();
