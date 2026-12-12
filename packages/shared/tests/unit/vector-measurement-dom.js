/**
 * vector-measurement-dom.js — a small tree of DOM-like nodes, test-only. It
 * holds only what the recorder's role, name and label rules read: child
 * nodes, attributes, `labels` and `control`, an id lookup, computed `display`
 * and `visibility`, and `querySelectorAll` for comma lists of `*`, `tag`,
 * `[attr]`, `[attr="value"]` and `tag[attr="value"]`.
 *
 * Two users: the unit tests of those rules build pages with `h` and `page`,
 * and the snapshot measurement (vector-measurement.js) rebuilds a committed
 * snapshot with `h` and `documentOf`, so that the `role_name` and `label`
 * queries run over it by the rules themselves.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 */

const LABELABLE = ['BUTTON', 'INPUT', 'METER', 'OUTPUT', 'PROGRESS', 'SELECT', 'TEXTAREA'];

function walk(node, out = []) {
  for (const child of node.childNodes) {
    if (child.nodeType !== 1) continue;
    out.push(child);
    walk(child, out);
  }
  return out;
}

function matchesOne(el, part) {
  const m = /^(\*|[A-Za-z][\w-]*)?(?:\[([\w-]+)(?:="([^"]*)")?\])?$/.exec(part.trim());
  if (!m || (!m[1] && !m[2])) throw new Error(`mini-dom: selector not supported: ${part}`);
  const [, tag, attr, value] = m;
  if (tag && tag !== '*' && el.tagName.toLowerCase() !== tag.toLowerCase()) return false;
  if (!attr) return true;
  const held = el.getAttribute(attr);
  return held != null && (value === undefined || held === value);
}

function query(root, selector) {
  const parts = selector.split(',');
  return walk(root).filter((el) => parts.some((part) => matchesOne(el, part)));
}

/** A text node. */
export function text(data) {
  return { nodeType: 3, data };
}

/**
 * An element. `attrs` are its attributes; the keys `$display`, `$visibility`
 * and `$ns` set its computed style and its namespace instead, and `$raw`
 * keeps the tag's letter case as given (a snapshot holds the DOM's own).
 */
export function h(tag, attrs = {}, ...kids) {
  const bag = {};
  const style = { display: 'inline', visibility: 'visible' };
  let ns;
  let raw = false;
  for (const [key, value] of Object.entries(attrs)) {
    if (key === '$display') style.display = value;
    else if (key === '$visibility') style.visibility = value;
    else if (key === '$ns') ns = value;
    else if (key === '$raw') raw = value;
    else bag[key] = String(value);
  }
  const el = {
    nodeType: 1,
    tagName: ns || raw ? tag : tag.toUpperCase(),
    namespaceURI: ns,
    childNodes: [],
    parentElement: null,
    ownerDocument: null,
    style,
    get id() {
      return bag.id ?? '';
    },
    get type() {
      return bag.type ?? null;
    },
    get children() {
      return el.childNodes.filter((n) => n.nodeType === 1);
    },
    get isContentEditable() {
      const own = bag.contenteditable;
      if (own != null) return own !== 'false';
      return el.parentElement ? el.parentElement.isContentEditable : false;
    },
    get innerText() {
      return el.childNodes.map((n) => (n.nodeType === 3 ? n.data : n.innerText)).join('');
    },
    get labels() {
      if (!LABELABLE.includes(el.tagName) || !el.ownerDocument) return [];
      return query(el.ownerDocument, 'label').filter((label) => label.control === el);
    },
    get control() {
      if (el.tagName !== 'LABEL') return undefined;
      const target = bag.for;
      if (target != null) {
        const hit = el.ownerDocument?.getElementById(target) ?? null;
        return hit && LABELABLE.includes(hit.tagName) ? hit : null;
      }
      return walk(el).find((n) => LABELABLE.includes(n.tagName)) ?? null;
    },
    getAttribute(name) {
      return bag[name] ?? null;
    },
    getRootNode() {
      return el.ownerDocument;
    },
    querySelectorAll(selector) {
      return query(el, selector);
    },
  };
  for (const kid of kids.flat()) {
    const node = typeof kid === 'string' ? text(kid) : kid;
    el.childNodes.push(node);
    if (node.nodeType === 1) node.parentElement = el;
  }
  return el;
}

/** A document around `root`; every element under it gets it as `ownerDocument`. */
export function documentOf(root) {
  const doc = {
    body: root.tagName === 'BODY' ? root : (walk(root).find((el) => el.tagName === 'BODY') ?? null),
    childNodes: [root],
    defaultView: { getComputedStyle: (el) => el.style },
    querySelectorAll(selector) {
      return query(doc, selector);
    },
    getElementById(id) {
      return walk(doc).find((el) => el.id === id) ?? null;
    },
  };
  root.ownerDocument = doc;
  for (const el of walk(root)) el.ownerDocument = doc;
  return doc;
}

/** A document holding `kids` in its body. */
export function page(...kids) {
  return documentOf(h('body', {}, ...kids));
}
