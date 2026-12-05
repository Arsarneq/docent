/**
 * conformance-vectors.test.js — hygiene locks over the committed conformance
 * vectors (corpus/sessions/<id>/vectors/*.vector.json), mirroring
 * corpus-compare.test.js.
 *
 * A vector is inert data under docs/technical/locator-resolution.md (Conformance and
 * Vector Scope): a recorded element's locator candidates + its non-locator
 * facts, a serialized snapshot of the bound scope, the ground-truth node, and
 * the node_ids each candidate's stated query selects over that snapshot. The
 * locks are structural: each is a per-candidate match COUNT (measured over the
 * committed snapshot by the platform's measurement evaluator) or a
 * committed-field EQUALITY. There is no function that turns a vector into an
 * outcome; the expected_outcome "resolved" guarantee EMERGES from the counts
 * and equalities the locks check — it is never computed here.
 *
 * The locks are platform-dispatched. Extension vectors are session-sourced
 * (from manifest corpus sessions) and use the DOM snapshot walker + extension
 * strategy evaluator. Desktop vectors may be session-sourced OR fixture-sourced
 * (from a dedicated vector-only fixture window listed in vector-fixtures.json —
 * no truth.docent.json, no baseline key); they use the desktop UIA snapshot +
 * desktop strategy evaluator.
 *
 * Every committed vector is validated against the meta-schema and, beside it,
 * the element check — its element_facts + locators against the platform
 * schema's element definition plus the locator pair rule — through
 * corpus/lib/vector-meta-schema.js, the module the extension corpus run and the
 * desktop assembler also validate through. Neither is a numbered lock: a schema
 * validation plus a predicate is neither a count nor a committed-field
 * equality.
 *
 * Locks:
 *  (1) the vector names an active manifest session of its platform, OR an
 *      enumerated dedicated vector fixture of its platform;
 *  (2) session-sourced: element_facts + locators equal a captured element of
 *      that session; fixture-sourced: no session element exists to equal, and
 *      the vector's platform is desktop-windows (its shape is the element
 *      check's);
 *  (3) an eligible candidate is measured-unique (match_count 1, match_index 0);
 *  (4) ground_truth.node_id exists in tree_snapshot;
 *  (5) over the snapshot, every eligible candidate selects exactly the ground
 *      truth or is non-selecting (0 or >1), no eligible candidate selects a
 *      single other node, the measured-unique candidate selects exactly the
 *      ground truth, the recorded matched_node_ids re-derive, and every
 *      eligible candidate's recorded match_count and match_index, each where
 *      present, equal the measured list's length and the ground truth's
 *      position in it;
 *  (6) the ground-truth node's committed tag/text fields equal element_facts.
 *
 * Plus: the walker reproduces the committed snapshot, and the measurement is
 * faithful to the spec's strategy tables (extension + desktop).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { existsSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverSessions } from '../../../../scripts/corpus-compare.js';
import { serializeSnapshot } from '../../../../corpus/lib/snapshot-walker.js';
import {
  metaSchemaErrors,
  elementCheckErrors,
  formatMetaSchemaErrors,
  committedVectorFiles,
} from '../../../../corpus/lib/vector-meta-schema.js';
import { measureStrategyMatches } from './vector-measurement.js';
import { measureDesktopStrategyMatches } from './vector-measurement-desktop.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const CORPUS_DIR = resolve(__dirname, '../../../../corpus');
const MANIFEST_PATH = join(CORPUS_DIR, 'manifest.json');

const fixtures = JSON.parse(
  readFileSync(join(CORPUS_DIR, 'vector-fixtures.json'), 'utf8'),
).fixtures;

/** Dispatch the per-candidate measurement to the platform's evaluator. */
function measureFor(platform, snapshot, locator) {
  return platform === 'desktop-windows'
    ? measureDesktopStrategyMatches(snapshot, locator)
    : measureStrategyMatches(snapshot, locator);
}

/** The node's own control-type field, by platform (extension tag / desktop control_type). */
function nodeTagOf(platform, node) {
  return platform === 'desktop-windows' ? node.control_type : node.tag;
}

/** Pre-order list of every node in a snapshot subtree (both platforms). */
function flattenNodes(root) {
  const acc = [];
  const visit = (n) => {
    acc.push(n);
    for (const c of n.children ?? []) visit(c);
  };
  visit(root);
  return acc;
}

/** An element object with its nested locators removed. */
function factsOf(el) {
  const { locators: _locators, ...rest } = el;
  return rest;
}

/** Every captured element (and drag source) across a truth file's active steps. */
function collectElements(truth) {
  const els = [];
  for (const rec of truth.recordings ?? []) {
    for (const step of rec.steps ?? []) {
      if (step.deleted) continue;
      for (const a of step.actions ?? []) {
        if (a.element) els.push(a.element);
        if (a.source_element) els.push(a.source_element);
      }
    }
  }
  return els;
}

/** Every `.vector.json` committed under corpus/sessions/<id>/vectors/, parsed. */
const vectors = committedVectorFiles();

describe('conformance vectors: committed tree', () => {
  it('at least one vector is committed', () => {
    assert.ok(vectors.length >= 1, 'no committed vectors found');
  });

  for (const { session, vector } of vectors) {
    const platform = vector.platform;
    describe(`${session} / ${vector.vector_id}`, () => {
      it('validates against the vector meta-schema', () => {
        const errors = metaSchemaErrors(vector);
        assert.ok(errors.length === 0, formatMetaSchemaErrors(errors));
      });

      it('element_facts + locators pass the element check', () => {
        // The element check runs only on a meta-schema-valid vector; when the
        // meta-schema fails, the meta-schema case beside this one carries the
        // failure and this case has nothing to check.
        if (metaSchemaErrors(vector).length > 0) return;
        const errors = elementCheckErrors(vector);
        assert.ok(errors.length === 0, formatMetaSchemaErrors(errors));
      });

      it('lock (1): names an active manifest session OR an enumerated fixture of its platform', () => {
        const manifestSession = discoverSessions(MANIFEST_PATH, platform).find((x) => x.id === session); // prettier-ignore
        if (manifestSession) {
          assert.equal(manifestSession.status, 'active', `${session} is not active`);
          return;
        }
        const fixture = fixtures.find((f) => f.id === session && f.platform === platform);
        assert.ok(
          fixture,
          `${session} is neither a manifest ${platform} session nor an enumerated ${platform} fixture`,
        );
      });

      it('lock (2): element_facts + locators are consistent with the captured element', () => {
        const manifestSession = discoverSessions(MANIFEST_PATH, platform).find((x) => x.id === session); // prettier-ignore
        if (manifestSession) {
          // Session-sourced: match a real captured element of the session truth.
          const truth = JSON.parse(readFileSync(manifestSession.truthPath, 'utf8'));
          const match = collectElements(truth).find(
            (el) =>
              el.locators &&
              isDeepStrictEqual(factsOf(el), vector.element_facts) &&
              isDeepStrictEqual(el.locators, vector.locators),
          );
          assert.ok(match, 'no captured element matches element_facts + locators exactly');
          return;
        }
        // Fixture-sourced (desktop): no session element exists to equal; the
        // element's shape is the element check's, beside the meta-schema case.
        assert.equal(platform, 'desktop-windows', 'only desktop has fixture-sourced vectors');
      });

      it('lock (3): carries an eligible measured-unique candidate', () => {
        const measuredUnique = vector.locators.filter(
          (l) => l.masked !== true && l.match_index === 0 && l.match_count === 1,
        );
        assert.ok(measuredUnique.length >= 1, 'no measured-unique eligible candidate');
      });

      it('lock (4): ground_truth.node_id exists in tree_snapshot', () => {
        const ids = new Set(flattenNodes(vector.tree_snapshot).map((n) => n.node_id));
        assert.ok(
          ids.has(vector.ground_truth.node_id),
          'ground truth node_id absent from snapshot',
        );
      });

      it('lock (5): eligible candidates select exactly the ground truth or nothing; recorded matches and match statistics re-derive', () => {
        const gt = vector.ground_truth.node_id;
        assert.equal(
          vector.matched_node_ids.length,
          vector.locators.length,
          'matched_node_ids parallels locators',
        );
        let coveredProven = false;
        vector.locators.forEach((l, i) => {
          const eligible = l.masked !== true && l.match_index !== null;
          if (!eligible) {
            assert.equal(
              vector.matched_node_ids[i],
              null,
              `ineligible candidate ${i} records null`,
            );
            return;
          }
          const measured = measureFor(platform, vector.tree_snapshot, l);
          assert.ok(
            isDeepStrictEqual(measured, vector.matched_node_ids[i]),
            `recorded matches for candidate ${i} re-derive from the snapshot`,
          );
          if ('match_count' in l) {
            assert.equal(
              measured.length,
              l.match_count,
              `recorded match_count of candidate ${i} re-derives`,
            );
          }
          if (typeof l.match_index === 'number') {
            assert.equal(
              measured.indexOf(gt),
              l.match_index,
              `recorded match_index of candidate ${i} is the ground truth's position`,
            );
          }
          if (measured.length === 1) {
            assert.equal(measured[0], gt, `a single-match candidate names the ground truth (${i})`);
          }
          if (l.match_count === 1 && l.match_index === 0) {
            coveredProven = true;
          }
        });
        assert.ok(coveredProven, 'no measured-unique candidate selects exactly the ground truth');
      });

      it('lock (6): the ground-truth node committed tag/text equal element_facts', () => {
        const gtNode = flattenNodes(vector.tree_snapshot).find(
          (n) => n.node_id === vector.ground_truth.node_id,
        );
        assert.equal(nodeTagOf(platform, gtNode), vector.element_facts.tag, 'tag exact-equality');
        const factText = vector.element_facts.text;
        if (factText != null) {
          const nodeText = (gtNode.text ?? '').trim();
          assert.ok(
            nodeText.includes(factText.trim()),
            'element_facts.text is contained in node text',
          );
        }
      });
    });
  }
});

describe('snapshot walker: canonical serialization', () => {
  // DOM-like doubles exercise the walker's transformation logic deterministically
  // in Node. Fidelity to a live browser DOM (exact innerText) is proven by the
  // producer re-emitting the committed snapshot in the extension corpus run.
  const el = (tag, { attrs = {}, text, type, children = [] } = {}) => ({
    tagName: tag,
    innerText: text,
    type,
    getAttribute: (k) => (k in attrs ? attrs[k] : null),
    children,
  });

  it('assigns pre-order ids, marks the ground truth by identity, sorts and filters attrs', () => {
    const target = el('BUTTON', {
      attrs: { id: 'b', 'data-testid': 'x', title: 'T', onclick: 'noop' },
      text: 'Hi',
    });
    const img = el('IMG', { attrs: { id: 'i', alt: 'A', width: '48', src: 'data:x' } });
    const body = el('BODY', { children: [target, img] });
    const html = el('HTML', { attrs: { lang: 'en' }, children: [body] });

    const { snapshot, groundTruthNodeId } = serializeSnapshot(html, (e) => e === target);

    assert.equal(snapshot.node_id, 'n0'); // HTML
    assert.equal(snapshot.children[0].node_id, 'n1'); // BODY
    const [btn, image] = snapshot.children[0].children;
    assert.equal(btn.node_id, 'n2');
    assert.equal(image.node_id, 'n3');
    assert.equal(groundTruthNodeId, 'n2', 'ground truth marked by element identity');
    // Only whitelist attrs, keys sorted; onclick/width/src/lang dropped.
    assert.deepEqual(Object.keys(btn.attrs), ['data-testid', 'id', 'title']);
    assert.deepEqual(Object.keys(image.attrs), ['alt', 'id']);
    assert.deepEqual(snapshot.attrs, {}, 'lang is outside the whitelist');
    assert.equal(btn.tag, 'BUTTON');
  });

  it('records text trim-only (internal whitespace preserved), 100-capped, password nulled', () => {
    const spaced = el('P', { text: '  a   b  ' });
    const long = el('P', { text: 'x'.repeat(150) });
    const pass = el('INPUT', { type: 'password', text: 'secret' });
    const root = el('DIV', { children: [spaced, long, pass] });
    const { snapshot } = serializeSnapshot(root);
    const [s, l, p] = snapshot.children;
    assert.equal(s.text, 'a   b', 'trim-only keeps internal runs');
    assert.equal(l.text.length, 100, '100-capped');
    assert.equal(p.text, null, 'password text nulled');
  });

  // The walker's text follows the element.text form: never text a person
  // entered, so a textarea, an editable region, an element holding one and a
  // part switched off inside one all give none.
  it('gives no text for a textarea, an editable region, its holder or a part inside it', () => {
    const area = el('TEXTAREA', { text: 'typed' });
    const region = el('DIV', { text: 'typed' });
    region.isContentEditable = true;
    const island = el('SPAN', { text: 'typed' });
    island.isContentEditable = false;
    island.parentElement = region;
    region.children = [island];
    const holder = el('DIV', { text: 'Note: typed', children: [region] });
    holder.querySelectorAll = (sel) => (sel === '[contenteditable]' ? [region] : []);
    const off = el('DIV', { text: 'fixed' });
    off.isContentEditable = false;
    const kept = el('DIV', { text: 'Note: fixed', children: [off] });
    kept.querySelectorAll = (sel) => (sel === '[contenteditable]' ? [off] : []);
    const { snapshot } = serializeSnapshot(el('DIV', { children: [area, holder, kept] }));
    const [a, h, k] = snapshot.children;
    assert.equal(a.text, null, 'textarea');
    assert.equal(h.text, null, 'holder of an editable region');
    assert.equal(h.children[0].text, null, 'editable region');
    assert.equal(h.children[0].children[0].text, null, 'part switched off inside the region');
    assert.equal(k.text, 'Note: fixed', 'a switched-off region is no editable region');
  });

  // What the role, name and label rules read beyond the attributes: the text
  // nodes around each child, in order, and the computed display and visibility.
  it('records the text nodes around the children and the computed display and visibility', () => {
    const t = (data) => ({ nodeType: 3, data });
    const b = el('B', { text: 'all' });
    b.nodeType = 1;
    b.childNodes = [t('all')];
    const i = el('I', {});
    i.nodeType = 1;
    i.childNodes = [];
    const button = el('BUTTON', { children: [b, i] });
    button.childNodes = [t('Save '), b, { nodeType: 8, data: 'comment' }, t(' now'), t('!'), i];
    button.ownerDocument = {
      defaultView: {
        getComputedStyle: (e) =>
          e === b
            ? { display: 'none', visibility: 'hidden' }
            : { display: 'inline-block', visibility: 'visible' },
      },
    };
    b.ownerDocument = i.ownerDocument = button.ownerDocument;
    const { snapshot } = serializeSnapshot(button);
    assert.deepEqual(snapshot.texts, ['Save ', ' now!', '']);
    assert.equal(snapshot.display, 'inline-block');
    assert.equal(snapshot.visibility, 'visible');
    assert.deepEqual(snapshot.children[0].texts, ['all']);
    assert.equal(snapshot.children[0].display, 'none');
    assert.equal(snapshot.children[0].visibility, 'hidden');
    assert.deepEqual(snapshot.children[1].texts, ['']);
  });

  it('gives one empty text and the default style where the node holds neither', () => {
    const { snapshot } = serializeSnapshot(el('DIV', {}));
    assert.deepEqual(snapshot.texts, ['']);
    assert.equal(snapshot.display, 'inline');
    assert.equal(snapshot.visibility, 'visible');
  });

  it('keeps the attributes the role, name and label rules read', () => {
    const attrs = {
      'aria-hidden': 'true',
      'aria-label': 'L',
      contenteditable: 'true',
      hidden: '',
      href: '/x',
      list: 'dl',
      multiple: '',
      role: 'button',
      scope: 'row',
      size: '4',
      value: 'Go',
    };
    const { snapshot } = serializeSnapshot(el('DIV', { attrs }));
    assert.deepEqual(snapshot.attrs, attrs);
  });

  it('reads value when innerText is absent (form controls)', () => {
    const input = el('INPUT', { children: [] });
    input.value = 'typed';
    const { snapshot } = serializeSnapshot(el('DIV', { children: [input] }));
    assert.equal(snapshot.children[0].text, 'typed');
  });
});

describe('snapshot measurement: faithful per-strategy queries (extension)', () => {
  const committed = JSON.parse(
    readFileSync(join(CORPUS_DIR, 'sessions/ext-click-basic/vectors/save.vector.json'), 'utf8'),
  );
  const snap = committed.tree_snapshot;
  const m = (loc) => measureStrategyMatches(snap, loc);

  it('id / test_id / title / css select the button uniquely', () => {
    assert.deepEqual(m({ strategy: 'id', value: 'save' }), ['n5']);
    assert.deepEqual(m({ strategy: 'test_id', attribute: 'data-testid', value: 'save' }), ['n5']);
    assert.deepEqual(m({ strategy: 'title', value: 'Save the form' }), ['n5']);
    assert.deepEqual(m({ strategy: 'css', value: '#save' }), ['n5']);
  });

  it('tag_name selects every same-tag element (all-tag, per the spec table)', () => {
    assert.deepEqual(m({ strategy: 'tag_name', value: 'button' }), ['n5', 'n7']);
  });

  it('text uses the all-tag normalized-equality predicate', () => {
    assert.deepEqual(m({ strategy: 'text', value: 'Save' }), ['n5']);
    assert.deepEqual(m({ strategy: 'text', value: 'Plain' }), ['n7']);
  });

  it('alt_text selects the image', () => {
    assert.deepEqual(m({ strategy: 'alt_text', value: 'Docent logo' }), ['n6']);
  });

  it('css :nth-of-type resolves positional structure', () => {
    assert.deepEqual(m({ strategy: 'css', value: 'button:nth-of-type(1)' }), ['n5']);
    assert.deepEqual(m({ strategy: 'css', value: 'button:nth-of-type(2)' }), ['n7']);
  });

  it('an unmatched value selects nothing', () => {
    assert.deepEqual(m({ strategy: 'id', value: 'nope' }), []);
    assert.deepEqual(m({ strategy: 'text', value: 'Save the form' }), []);
  });
});

// docent#211: the `role_name` and `label` queries run over a snapshot by the
// recorder's own rules, the snapshot rebuilt as a tree those rules can read.
describe('snapshot measurement: role_name and label (extension)', () => {
  let n = 0;
  const node = (tag, attrs = {}, kids = [], extra = {}) => {
    const children = kids.filter((k) => typeof k !== 'string');
    const texts = [''];
    for (const kid of kids) {
      if (typeof kid === 'string') texts[texts.length - 1] += kid;
      else texts.push('');
    }
    return {
      node_id: '',
      tag,
      attrs,
      text: null,
      texts,
      display: 'block',
      visibility: 'visible',
      children,
      ...extra,
    };
  };
  const number = (root) => {
    root.node_id = `n${n++}`;
    root.children.forEach(number);
    return root;
  };
  const snap = number(
    node('HTML', {}, [
      node('BODY', {}, [
        node('LABEL', { for: 'email' }, ['Email']), // n2
        node('INPUT', { id: 'email', type: 'email' }), // n3
        node('LABEL', {}, ['City ', node('INPUT', { value: 'Aarhus' })]), // n4, n5
        node('BUTTON', {}, ['Save ', node('SPAN', {}, ['draft'], { display: 'inline' })]), // n6, n7
        node('BUTTON', {}, ['Save', node('SPAN', {}, [' hidden'], { display: 'none' })]), // n8, n9
        node('DIV', { role: 'button', 'aria-labelledby': 't' }, ['x']), // n10
        node('SPAN', { id: 't' }, ['Save draft'], { display: 'inline' }), // n11
        node('DIV', { role: 'button', contenteditable: 'true' }, ['typed']), // n12
      ]),
    ]),
  );
  const m = (loc) => measureStrategyMatches(snap, loc);

  it('role_name selects by role and name, in document order', () => {
    assert.deepEqual(m({ strategy: 'role_name', role: 'button', name: 'Save draft' }), [
      'n6',
      'n10',
    ]);
    assert.deepEqual(m({ strategy: 'role_name', role: 'button', name: 'Save' }), ['n8']);
    assert.deepEqual(m({ strategy: 'role_name', role: 'textbox', name: 'Email' }), ['n3']);
    assert.deepEqual(m({ strategy: 'role_name', role: 'textbox', name: 'City' }), ['n5']);
    assert.deepEqual(m({ strategy: 'role_name', role: 'link', name: 'Save' }), []);
    assert.deepEqual(m({ strategy: 'role_name', role: 'button', name: 'typed' }), []);
  });

  it('role_source and name_from take no part in the query', () => {
    assert.deepEqual(
      m({
        strategy: 'role_name',
        role: 'button',
        role_source: 'explicit',
        name: 'Save',
        name_from: 'title',
      }),
      ['n8'],
    );
  });

  it('label selects by mechanism and text', () => {
    assert.deepEqual(m({ strategy: 'label', mechanism: 'for', value: 'Email' }), ['n3']);
    assert.deepEqual(m({ strategy: 'label', mechanism: 'wrapped', value: 'City' }), ['n5']);
    assert.deepEqual(m({ strategy: 'label', mechanism: 'wrapped', value: 'Email' }), []);
    assert.deepEqual(m({ strategy: 'label', mechanism: 'aria-labelledby', value: 'Save draft' }), [
      'n10',
    ]);
  });
});

describe('snapshot measurement: faithful per-strategy queries (desktop)', () => {
  // A small hand-built desktop snapshot exercising each desktop strategy's
  // query over the desktop_node shape. (The committed live vector is proven by
  // its own locks above; this pins the evaluator against the spec table.)
  const snap = {
    node_id: 'w0',
    control_type: 'Window',
    name: 'Fixture',
    automation_id: null,
    class_name: 'Static',
    text: null,
    labeled_by: null,
    children: [
      {
        node_id: 'w1',
        control_type: 'Text',
        name: 'Amount',
        automation_id: '1001',
        class_name: 'Static',
        text: 'Amount',
        labeled_by: null,
        children: [],
      },
      {
        node_id: 'w2',
        control_type: 'Edit',
        name: 'Amount',
        automation_id: '1002',
        class_name: 'Edit',
        text: 'x',
        labeled_by: { target_node_id: 'w1', target_name: 'Amount' },
        children: [],
      },
    ],
  };
  const m = (loc) => measureDesktopStrategyMatches(snap, loc);

  it('automation_id / class_name field-walks select uniquely', () => {
    assert.deepEqual(m({ strategy: 'automation_id', value: '1002' }), ['w2']);
    assert.deepEqual(m({ strategy: 'class_name', value: 'Edit' }), ['w2']);
    assert.deepEqual(m({ strategy: 'class_name', value: 'Static' }), ['w0', 'w1']);
  });

  it('role_name binds the non-localized control type + name', () => {
    assert.deepEqual(m({ strategy: 'role_name', role: 'Edit', name: 'Amount' }), ['w2']);
    // same name, different control type — not selected
    assert.deepEqual(m({ strategy: 'role_name', role: 'Text', name: 'Amount' }), ['w1']);
  });

  it('labeled_by resolves the label relation edge', () => {
    assert.deepEqual(m({ strategy: 'labeled_by', value: 'Amount' }), ['w2']);
    assert.deepEqual(m({ strategy: 'labeled_by', value: 'Nope' }), []);
  });

  it('tree_path walks segments from the window root', () => {
    assert.deepEqual(m({ strategy: 'tree_path', value: 'Window:Fixture > Edit:Amount' }), ['w2']);
    assert.deepEqual(m({ strategy: 'tree_path', value: 'Window:Fixture > Text:Amount' }), ['w1']);
    assert.deepEqual(m({ strategy: 'tree_path', value: 'Window:Wrong > Edit:Amount' }), []);
  });

  it('a bare Type segment matches a node of that type whatever its name (edit-1002)', () => {
    // The name is withheld from the path, not empty in the tree: w2 is named.
    assert.deepEqual(m({ strategy: 'tree_path', value: 'Window:Fixture > Edit' }), ['w2']);
    assert.deepEqual(m({ strategy: 'tree_path', value: 'Window > Edit' }), ['w2']);
    const vec = JSON.parse(
      readFileSync(
        join(CORPUS_DIR, 'sessions/desktop-fixture/vectors/edit-1002.vector.json'),
        'utf8',
      ),
    );
    assert.deepEqual(
      measureDesktopStrategyMatches(vec.tree_snapshot, {
        strategy: 'tree_path',
        value: 'Window:Docent Vector Fixture > Edit',
      }),
      ['d2'],
    );
  });

  it('more than one child matching a bare segment reaches no element', () => {
    const twin = {
      node_id: 't0',
      control_type: 'Window',
      name: 'Fixture',
      children: [
        { node_id: 't1', control_type: 'Edit', name: 'Amount', children: [] },
        { node_id: 't2', control_type: 'Edit', name: 'Note', children: [] },
      ],
    };
    const t = (value) => measureDesktopStrategyMatches(twin, { strategy: 'tree_path', value });
    assert.deepEqual(t('Window:Fixture > Edit'), []);
    assert.deepEqual(t('Window:Fixture > Edit:Note'), ['t2']);
  });

  it('an unmatched value selects nothing', () => {
    assert.deepEqual(m({ strategy: 'automation_id', value: '9999' }), []);
  });
});

describe('conformance vectors: per-strategy coverage ledger', () => {
  // The emitted extension strategies.
  const EMITTED = ['id', 'test_id', 'name', 'tag_name', 'role_name', 'label', 'text', 'placeholder', 'title', 'alt_text', 'css']; // prettier-ignore
  const ledger = JSON.parse(
    readFileSync(join(CORPUS_DIR, 'vectors-coverage.json'), 'utf8'),
  ).extension;

  it('covers exactly the emitted extension strategies', () => {
    assert.deepEqual(Object.keys(ledger).sort(), [...EMITTED].sort());
  });

  for (const strategy of EMITTED) {
    it(`${strategy}: its ledgered vector is committed and measured-unique for it`, () => {
      const row = ledger[strategy];
      assert.ok(row, `no ledger row for ${strategy}`);
      const file = join(
        CORPUS_DIR,
        'sessions',
        row.session,
        'vectors',
        `${row.vector}.vector.json`,
      );
      assert.ok(existsSync(file), `ledger vector ${row.session}/${row.vector} is not committed`);
      const vector = JSON.parse(readFileSync(file, 'utf8'));
      const unique = vector.locators.some(
        (l) =>
          l.strategy === strategy &&
          l.masked !== true &&
          l.match_count === 1 &&
          l.match_index === 0,
      );
      assert.ok(unique, `${strategy} is not measured-unique in ${row.session}/${row.vector}`);
    });
  }
});

describe('conformance vectors: per-strategy coverage ledger (desktop)', () => {
  // The emitted desktop strategies. Every one is either COVERED by a committed
  // vector or an accounted-for GAP with a reason — the union equals this set, so
  // no emitted strategy is silently dropped.
  const EMITTED = ['automation_id', 'role_name', 'class_name', 'labeled_by', 'tree_path']; // prettier-ignore
  const coverage = JSON.parse(readFileSync(join(CORPUS_DIR, 'vectors-coverage.json'), 'utf8'));
  const covered = coverage['desktop-windows'];
  const gaps = coverage['desktop-windows-gaps'];

  it('every emitted desktop strategy is covered or an accounted-for gap (disjoint, exhaustive)', () => {
    const coveredKeys = Object.keys(covered);
    const gapKeys = Object.keys(gaps);
    const overlap = coveredKeys.filter((k) => gapKeys.includes(k));
    assert.deepEqual(overlap, [], 'a strategy is both covered and a gap');
    assert.deepEqual([...coveredKeys, ...gapKeys].sort(), [...EMITTED].sort());
  });

  for (const strategy of Object.keys(covered)) {
    it(`${strategy}: its ledgered vector is committed and measured-unique for it`, () => {
      const row = covered[strategy];
      const file = join(CORPUS_DIR, 'sessions', row.fixture, 'vectors', `${row.vector}.vector.json`); // prettier-ignore
      assert.ok(existsSync(file), `ledger vector ${row.fixture}/${row.vector} is not committed`);
      const vector = JSON.parse(readFileSync(file, 'utf8'));
      assert.equal(vector.platform, 'desktop-windows', 'a desktop ledger vector is desktop');
      const unique = vector.locators.some(
        (l) =>
          l.strategy === strategy &&
          l.masked !== true &&
          l.match_count === 1 &&
          l.match_index === 0,
      );
      assert.ok(unique, `${strategy} is not measured-unique in ${row.fixture}/${row.vector}`);
    });
  }

  for (const strategy of Object.keys(gaps)) {
    it(`${strategy}: the coverage gap states a reason`, () => {
      const reason = gaps[strategy]?.reason;
      assert.ok(typeof reason === 'string' && reason.length > 0, `${strategy} gap has no reason`);
    });
  }
});
