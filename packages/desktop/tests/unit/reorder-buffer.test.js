/**
 * reorder-buffer.test.js — Property and unit tests for the ordered insertion
 * logic in adapter-tauri.js.
 *
 * Events from the worker pool may arrive out of order. The adapter inserts
 * each event at the correct position in the pending actions list based on
 * its sequence_id, delivering immediately (no buffering). These tests verify
 * ordering, completeness, and sequence_id stripping.
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';
import { readFileSync } from 'node:fs';

// ─── Mock Tauri globals before importing adapter-tauri.js ─────────────────────

globalThis.window = {
  __TAURI__: {
    core: { invoke: async () => ({}) },
    event: { listen: async () => () => {} },
  },
};

// Dynamic import after globals are set up
const { _testOnly } = await import('../../src/adapter-tauri.js');

const { resetReorderState, insertOrdered, stripSeqFields } = _testOnly;

const adapterModule = await import('../../src/adapter-tauri.js');
const adapter = adapterModule.default;

const { SENSITIVE_MASK } = await import('../../shared/lib/field-sensitivity.js');

// ─── Events are delivered in sequence order ───────────────────────
// Reorder buffer ordering

describe('Reorder buffer emits events in sequence order', () => {
  beforeEach(() => {
    resetReorderState();
    adapter.clearPendingActions();
  });

  it('any permutation of sequence_ids 1..N results in correctly ordered pending actions', async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 1, max: 50 }), (n) => {
        resetReorderState();
        adapter.clearPendingActions();

        // Create events with sequence_ids 1..N
        const events = Array.from({ length: n }, (_, i) => ({
          type: 'click',
          timestamp: 1000 + i,
          sequence_id: i + 1,
          element: { selector: `#el-${i + 1}` },
        }));

        // Shuffle to create a random permutation
        const shuffled = [...events];
        for (let i = shuffled.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
        }

        // Insert all events in shuffled order
        for (const event of shuffled) {
          insertOrdered(event);
        }

        // Strip _seq fields (as commitWithCompleteness would)
        stripSeqFields();

        // Verify output order is strictly 1, 2, 3, ..., N by timestamp
        const delivered = adapter.getPendingActions();
        assert.strictEqual(
          delivered.length,
          n,
          `Expected ${n} delivered actions, got ${delivered.length}`,
        );

        for (let i = 0; i < delivered.length; i++) {
          assert.strictEqual(
            delivered[i].timestamp,
            1000 + i,
            `Action at index ${i} should have timestamp ${1000 + i}, got ${delivered[i].timestamp}`,
          );
        }
      }),
      { numRuns: 20 },
    );
  });
});

// The step-commit completeness guarantee is no longer a frontend
// highest-sequence poll — it is the backend flush barrier (docent#298), whose
// delivery-sentinel behaviour is covered by adapter-tauri.test.js's
// commitWithCompleteness suite. These tests cover only the ordered-insertion
// half that still lives in this module.

// ─── sequence_id stripped before delivery ────────────────────────
// sequence_id stripped

describe('sequence_id stripped before delivery', () => {
  beforeEach(() => {
    resetReorderState();
    adapter.clearPendingActions();
  });

  it('delivered actions do not contain sequence_id field after stripSeqFields', async () => {
    await fc.assert(
      fc.property(fc.integer({ min: 1, max: 30 }), (n) => {
        resetReorderState();
        adapter.clearPendingActions();

        for (let i = 1; i <= n; i++) {
          insertOrdered({
            type: 'click',
            timestamp: i * 100,
            sequence_id: i,
            element: { selector: `#el-${i}` },
            capture_mode: 'accessibility',
          });
        }

        stripSeqFields();

        const delivered = adapter.getPendingActions();
        assert.strictEqual(delivered.length, n);

        for (const action of delivered) {
          assert.ok(
            !('sequence_id' in action),
            `sequence_id should be stripped: ${JSON.stringify(action)}`,
          );
          assert.ok(!('_seq' in action), `_seq should be stripped: ${JSON.stringify(action)}`);
        }
      }),
      { numRuns: 20 },
    );
  });
});

// ─── Unit tests ───────────────────────────────────────────────────────────────

describe('Ordered insertion unit tests', () => {
  beforeEach(() => {
    resetReorderState();
    adapter.clearPendingActions();
  });

  it('reset is safe and insertion continues to work afterwards', () => {
    insertOrdered({ type: 'click', timestamp: 300, sequence_id: 3, element: { selector: '#a' } });
    assert.strictEqual(adapter.getPendingActions().length, 1);

    resetReorderState();
    adapter.clearPendingActions();

    insertOrdered({ type: 'click', timestamp: 100, sequence_id: 1, element: { selector: '#b' } });
    assert.strictEqual(adapter.getPendingActions().length, 1);
    assert.strictEqual(adapter.getPendingActions()[0]._seq, 1);
  });

  it('an event without sequence_id is appended at its arrival point, behind the events already pending', () => {
    insertOrdered({ type: 'click', timestamp: 100, sequence_id: 1, element: { selector: '#a' } });
    insertOrdered({ type: 'click', timestamp: 200, sequence_id: 2, element: { selector: '#b' } });
    // An earlier timestamp than the pending ones: the place is the arrival's, not the clock's.
    insertOrdered({ type: 'click', timestamp: 50, element: { selector: '#no-seq' } });

    const delivered = adapter.getPendingActions();
    assert.deepStrictEqual(
      delivered.map((a) => a.element.selector),
      ['#a', '#b', '#no-seq'],
    );
    assert.ok(!('sequence_id' in delivered[2]));
  });

  it('consecutive in-order events are delivered immediately', () => {
    insertOrdered({ type: 'click', timestamp: 100, sequence_id: 1, element: { selector: '#a' } });
    assert.strictEqual(adapter.getPendingActions().length, 1);

    insertOrdered({ type: 'click', timestamp: 200, sequence_id: 2, element: { selector: '#b' } });
    assert.strictEqual(adapter.getPendingActions().length, 2);

    insertOrdered({ type: 'click', timestamp: 300, sequence_id: 3, element: { selector: '#c' } });
    assert.strictEqual(adapter.getPendingActions().length, 3);
  });

  it('out-of-order events are inserted at the correct position', () => {
    // Insert seq 3, then 1, then 2
    insertOrdered({ type: 'click', timestamp: 300, sequence_id: 3, element: { selector: '#c' } });
    insertOrdered({ type: 'click', timestamp: 100, sequence_id: 1, element: { selector: '#a' } });
    insertOrdered({ type: 'click', timestamp: 200, sequence_id: 2, element: { selector: '#b' } });

    const delivered = adapter.getPendingActions();
    assert.strictEqual(delivered.length, 3, 'All 3 should be delivered immediately');

    // Verify correct order by _seq (internal sorting field)
    assert.strictEqual(delivered[0]._seq, 1);
    assert.strictEqual(delivered[1]._seq, 2);
    assert.strictEqual(delivered[2]._seq, 3);
  });

  it('all events delivered immediately regardless of arrival order', () => {
    // Insert 5, 3, 1, 4, 2
    insertOrdered({ type: 'click', timestamp: 500, sequence_id: 5, element: { selector: '#e' } });
    assert.strictEqual(adapter.getPendingActions().length, 1);

    insertOrdered({ type: 'click', timestamp: 300, sequence_id: 3, element: { selector: '#c' } });
    assert.strictEqual(adapter.getPendingActions().length, 2);

    insertOrdered({ type: 'click', timestamp: 100, sequence_id: 1, element: { selector: '#a' } });
    assert.strictEqual(adapter.getPendingActions().length, 3);

    insertOrdered({ type: 'click', timestamp: 400, sequence_id: 4, element: { selector: '#d' } });
    assert.strictEqual(adapter.getPendingActions().length, 4);

    insertOrdered({ type: 'click', timestamp: 200, sequence_id: 2, element: { selector: '#b' } });
    assert.strictEqual(adapter.getPendingActions().length, 5);

    // All delivered, in correct order
    const delivered = adapter.getPendingActions();
    assert.strictEqual(delivered[0]._seq, 1);
    assert.strictEqual(delivered[1]._seq, 2);
    assert.strictEqual(delivered[2]._seq, 3);
    assert.strictEqual(delivered[3]._seq, 4);
    assert.strictEqual(delivered[4]._seq, 5);
  });
});

// ─── sensitive-value redaction at the desktop storage chokepoint ─────────
// _insertOrdered runs the shared field-sensitivity util before an action enters
// the pending list (and so the stored recording). The Rust layer masks passwords
// natively; this covers cc/ssn/secret fields named in the accessibility tree and
// sets the `redacted` marker (single-sourced with the extension).

describe('_insertOrdered redacts sensitive elements', () => {
  beforeEach(() => {
    resetReorderState();
    adapter.clearPendingActions();
  });

  it('masks a sensitive (cc-named) field value, nulls its text, and flags it redacted', () => {
    insertOrdered({
      type: 'type',
      timestamp: 1,
      element: { tag: 'Edit', name: 'creditCardNumber', selector: 'x', text: '4111111111111111' },
      value: '4111111111111111',
    });
    const a = adapter.getPendingActions()[0];
    assert.equal(a.value, SENSITIVE_MASK);
    assert.equal(a.element.text, null);
    assert.equal(a.element.redacted, true);
  });

  it('flags a password element (type=password) redacted', () => {
    insertOrdered({
      type: 'type',
      timestamp: 1,
      element: { tag: 'Edit', name: 'pw', type: 'password', selector: 'x', text: null },
      value: SENSITIVE_MASK, // Rust already masked the value
    });
    assert.equal(adapter.getPendingActions()[0].element.redacted, true);
  });

  // The desktop chokepoint masks with its own `_redactElement` (it also
  // withholds names); this case holds that ordered insertion applies it to a
  // drop's dragged element (core CP-11). Regression: no issue. A drop's dragged
  // element is judged on its own; a flagged one is stored masked, with no
  // length of its text.
  it('regression_noissue_a_flagged_dragged_element_is_masked_where_the_drop_is_stored', () => {
    const target = { tag: 'List', name: 'Done', selector: 'Window > List:Done', text: 'Done' };
    insertOrdered({
      type: 'drop',
      timestamp: 1,
      sequence_id: 1,
      x: 10,
      y: 20,
      modifiers: { ctrl: false, shift: false, alt: false, meta: false },
      held_keys: [],
      element: { ...target },
      source_element: {
        tag: 'Text',
        id: 'apiKeyLabel',
        name: 'API secret',
        selector: 'Window > Text:API secret',
        text: 'sk-live-0123456789',
        text_truncated: true,
        text_original_length: 300,
      },
      context_id: 7,
      capture_mode: 'accessibility',
    });
    const actions = adapter.getPendingActions();
    assert.equal(actions.length, 1);
    assert.equal(actions[0].type, 'drop');
    assert.equal(actions[0].source_element.text, null);
    assert.equal(actions[0].source_element.redacted, true);
    for (const key of ['text_truncated', 'text_original_length']) {
      assert.equal(key in actions[0].source_element, false, key);
    }
    // The element dropped on keeps its own judgment.
    assert.deepEqual(actions[0].element, target);
  });

  // A `key` names the character it carries, so on a sensitive field a
  // text-entering key is recorded as the field's masked `type` instead.
  const cardField = () => ({ tag: 'Edit', name: 'creditCardNumber', selector: 'card', text: null });
  const keyOn = (element, key, seq, modifiers = {}) => ({
    type: 'key',
    timestamp: seq,
    sequence_id: seq,
    key,
    modifiers: { ctrl: false, shift: false, alt: false, meta: false, ...modifiers },
    repeat: false,
    held_keys: [],
    element,
    context_id: 7,
    capture_mode: 'accessibility',
  });
  // The step's actions as they are once it is complete (the commit barrier).
  const shape = () => {
    stripSeqFields();
    return adapter
      .getPendingActions()
      .map((a) =>
        a.type === 'key' ? `key ${a.key}` : `${a.type} ${a.value ?? a.element.selector}`,
      );
  };

  it('regression_noissue_text_keys_on_a_sensitive_field_are_one_masked_type', () => {
    // Keys typed into a card-number field that reports no value change were
    // stored as `key` actions; they are the field's one masked `type`.
    // A character in either case, a space, a dead key, a key with no name
    // and the key an input method took.
    ['4', '1', 'a', 'A', 'Space', '+', '?', 'Dead', 'Unidentified', 'Process'].forEach((key, i) =>
      insertOrdered(keyOn(cardField(), key, i + 1)),
    );
    insertOrdered(keyOn(cardField(), '€', 11, { ctrl: true, alt: true })); // AltGr

    assert.deepEqual(shape(), [`type ${SENSITIVE_MASK}`]);
    const actions = adapter.getPendingActions();
    assert.equal(actions[0]._typedKey, undefined);
    assert.equal(actions[0].key, undefined);
    assert.equal(actions[0].modifiers, undefined);
    assert.equal(actions[0].element.redacted, true);
    assert.equal(actions[0].context_id, 7);
    assert.equal(actions[0].capture_mode, 'accessibility');
  });

  it('regression_734_typed_keys_across_a_change_of_the_window_title_are_one_masked_type', () => {
    // The selector holds the window's title; the field is the same field
    // under another title, told by its path under the window's root.
    const cardUnder = (title, field = 'Edit:Card') => ({
      tag: 'Edit',
      name: 'creditCardNumber',
      selector: `Window:${title} > Pane > ${field}`,
      locators: [{ strategy: 'tree_path', value: `Window:${title} > Pane > ${field}` }],
      text: null,
    });
    insertOrdered(keyOn(cardUnder('Pay - Shop'), '4', 1));
    insertOrdered(keyOn(cardUnder('*Pay - Shop'), '1', 2));
    assert.deepEqual(shape(), [`type ${SENSITIVE_MASK}`]);
  });

  it('regression_734_typed_keys_on_two_fields_of_one_window_stay_two_masked_types', () => {
    const cardUnder = (field) => ({
      tag: 'Edit',
      name: 'creditCardNumber',
      selector: `Window:Pay > ${field}`,
      locators: [{ strategy: 'tree_path', value: `Window:Pay > ${field}` }],
      text: null,
    });
    insertOrdered(keyOn(cardUnder('Edit:Card'), '4', 1));
    insertOrdered(keyOn(cardUnder('Edit:Card again'), '1', 2));
    // A field with no path under a window is told by its selector, as before.
    insertOrdered(keyOn({ ...cardField(), selector: 'a' }, '4', 3));
    insertOrdered(keyOn({ ...cardField(), selector: 'b' }, '4', 4));
    assert.deepEqual(shape(), Array(4).fill(`type ${SENSITIVE_MASK}`));
  });

  it('regression_noissue_keys_on_a_field_whose_id_is_a_payment_token_are_one_masked_type', () => {
    // A web field inside another application's window is described with its
    // id and no name; `autocomplete` is not among what the desktop reads.
    const webCardField = () => ({
      tag: 'Edit',
      id: 'cc-number',
      name: null,
      role: 'edit',
      selector: 'doc > edit',
      text: '4',
    });
    ['4', '0', '0', '0'].forEach((key, i) => insertOrdered(keyOn(webCardField(), key, i + 1)));

    assert.deepEqual(shape(), [`type ${SENSITIVE_MASK}`]);
    const [action] = adapter.getPendingActions();
    assert.equal(action.element.redacted, true);
    assert.equal(action.element.text, null);
    assert.equal(action.key, undefined);
  });

  it('regression_noissue_a_character_code_entered_with_alt_and_the_keypad_on_a_sensitive_field_is_the_masked_type', () => {
    // Alt held with digits of the numeric keypad enters the character with
    // that code; Alt with any other key is a shortcut and stays a key.
    const alt = { alt: true };
    ['Numpad0', 'Numpad2', 'Numpad3', 'Numpad3'].forEach((key, i) =>
      insertOrdered(keyOn(cardField(), key, i + 1, alt)),
    );
    insertOrdered(keyOn(cardField(), 'A', 5, alt));

    assert.deepEqual(shape(), [`type ${SENSITIVE_MASK}`, 'key A']);
  });

  it('regression_noissue_a_character_code_entered_with_alt_and_the_keypad_with_numlock_off_on_a_sensitive_field_is_the_masked_type', () => {
    // With NumLock off the keypad's keys are named as navigation keys, and
    // their physical key (`code`) still names the keypad: Alt with them
    // enters a character code all the same. The main block's navigation key
    // has another physical key and stays a shortcut.
    const alt = { alt: true };
    [
      ['Insert', 'Numpad0'],
      ['ArrowDown', 'Numpad2'],
      ['PageDown', 'Numpad3'],
      ['VK_0x0C', 'Numpad5'],
    ].forEach(([key, code], i) => insertOrdered({ ...keyOn(cardField(), key, i + 1, alt), code }));
    insertOrdered({ ...keyOn(cardField(), 'End', 5, alt), code: 'End' });

    assert.deepEqual(shape(), [`type ${SENSITIVE_MASK}`, 'key End']);
    assert.equal('code' in adapter.getPendingActions()[0], false);
  });

  it('regression_696_a_key_recorded_as_the_masked_type_carries_no_repeat', () => {
    // `repeat` is a fact of a `key`; the masked `type` a text key becomes on
    // a sensitive field has no such field, held key or not.
    insertOrdered(keyOn(cardField(), '4', 1));
    insertOrdered({ ...keyOn(cardField(), '4', 2), repeat: true });

    assert.deepEqual(shape(), [`type ${SENSITIVE_MASK}`]);
    assert.equal('repeat' in adapter.getPendingActions()[0], false);
  });

  it('regression_717_a_key_recorded_as_the_masked_type_carries_no_code', () => {
    // `code` names the physical key, which on a sensitive field says as much
    // as the character does: the masked `type` does not carry it.
    insertOrdered({ ...keyOn(cardField(), '4', 1), code: 'Digit4' });

    assert.deepEqual(shape(), [`type ${SENSITIVE_MASK}`]);
    assert.equal('code' in adapter.getPendingActions()[0], false);
  });

  it('regression_237_a_key_unnamed_for_the_input_method_stays_a_key_where_it_enters_no_text', () => {
    // A key pressed with an input method on is written `Unidentified`
    // (docent#237). The native layer knows the key and says where it enters
    // no character (`key_enters_no_text`, internal to this stream): that key
    // stays a key on a sensitive field, and the mark is not stored. One
    // without the mark counts as text, as every `Unidentified` does.
    const unnamed = (seq, mark) => ({
      ...keyOn(cardField(), 'Unidentified', seq),
      input_method_open: true,
      ...mark,
    });
    insertOrdered(unnamed(1, {}));
    insertOrdered({ ...unnamed(2, { key_enters_no_text: true }), code: 'Enter' });

    assert.deepEqual(shape(), [`type ${SENSITIVE_MASK}`, 'key Unidentified']);
    const enter = adapter.getPendingActions()[1];
    assert.equal(enter.code, 'Enter');
    assert.equal(enter.input_method_open, true);
    assert.equal('key_enters_no_text' in enter, false);
    // Off a sensitive field the mark is dropped all the same.
    adapter.clearPendingActions();
    resetReorderState();
    insertOrdered({
      ...keyOn({ tag: 'Edit', name: 'Notes', selector: 'notes', text: null }, 'Unidentified', 1),
      input_method_open: true,
      key_enters_no_text: true,
    });
    stripSeqFields();
    assert.equal('key_enters_no_text' in adapter.getPendingActions()[0], false);
  });

  it('regression_237_a_key_recorded_as_the_masked_type_carries_no_input_method_fields', () => {
    // The fields belong to a `key` action; the masked `type` is none.
    insertOrdered({
      ...keyOn(cardField(), '4', 1),
      input_method_open: true,
      input_method_conversion_mode: 9,
    });

    assert.deepEqual(shape(), [`type ${SENSITIVE_MASK}`]);
    assert.equal('input_method_open' in adapter.getPendingActions()[0], false);
    assert.equal('input_method_conversion_mode' in adapter.getPendingActions()[0], false);
  });

  it('regression_237_a_key_that_stays_a_key_keeps_its_input_method_fields', () => {
    insertOrdered({
      ...keyOn(cardField(), 'Enter', 1),
      input_method_open: false,
      input_method_conversion_mode: 0,
    });

    stripSeqFields();
    assert.equal(adapter.getPendingActions()[0].input_method_open, false);
    assert.equal(adapter.getPendingActions()[0].input_method_conversion_mode, 0);
  });

  it('regression_717_a_key_that_stays_a_key_on_a_sensitive_field_keeps_its_code', () => {
    insertOrdered({ ...keyOn(cardField(), 'Enter', 1), code: 'NumpadEnter' });

    stripSeqFields();
    assert.equal(adapter.getPendingActions()[0].code, 'NumpadEnter');
  });

  it('regression_696_a_key_on_a_sensitive_named_control_that_takes_no_text_stays_a_key', () => {
    // Space on a "Remember password" checkbox ticks it; no text is typed into
    // a checkbox, so the key is the record, on every such control type.
    const tags = [
      'Button',
      'CheckBox',
      'Hyperlink',
      'MenuItem',
      'RadioButton',
      'SplitButton',
      'TabItem',
    ];
    tags.forEach((tag, i) =>
      insertOrdered(
        keyOn({ tag, name: 'Remember password', selector: `c${i}`, text: null }, 'Space', i + 1),
      ),
    );
    // The same name on a control that may take text is still masked typing.
    insertOrdered(
      keyOn({ tag: 'Edit', name: 'Remember password', selector: 'e', text: null }, 'Space', 9),
    );

    assert.deepEqual(shape(), [...tags.map(() => 'key Space'), `type ${SENSITIVE_MASK}`]);
  });

  // The native layer states, for each key that was down at an action, its
  // name and the key-down it is down by (docent#706). Only a key whose
  // key-down is a `key` action of the step is a held key of the recording.
  const heldBy = (names, presses) => ({ held_keys: names, held_presses: presses });
  const clickAt = (seq, held) => ({
    type: 'click',
    timestamp: seq,
    sequence_id: seq,
    x: 1,
    y: 2,
    modifiers: { ctrl: false, shift: false, alt: false, meta: false },
    ...held,
    element: { tag: 'Button', name: 'OK', selector: 'ok', text: null },
    context_id: 7,
    capture_mode: 'accessibility',
  });
  const plainField = () => ({ tag: 'Edit', name: 'Title', selector: 'title', text: null });

  it('regression_706_held_keys_names_only_keys_whose_key_down_is_a_key_action', () => {
    // Space (1) is a `key` action; the letter (2) became text and has none.
    insertOrdered(keyOn(plainField(), 'Space', 1));
    insertOrdered(clickAt(3, heldBy(['Space', 'a'], [1, 2])));
    insertOrdered({ ...keyOn(plainField(), 'Tab', 4), ...heldBy(['a', 'Space'], [2, 1]) });
    stripSeqFields();

    const [space, click, tab] = adapter.getPendingActions();
    assert.deepEqual(space.held_keys, []);
    assert.deepEqual(click.held_keys, ['Space']);
    assert.deepEqual(tab.held_keys, ['Space']);
    for (const action of [space, click, tab]) {
      assert.equal('held_presses' in action, false);
      assert.deepEqual(
        Object.keys(action).filter((k) => k.startsWith('_')),
        [],
      );
    }
  });

  it('regression_706_a_held_key_is_named_whichever_of_the_two_actions_arrives_first', () => {
    insertOrdered(clickAt(2, heldBy(['Enter'], [1])));
    insertOrdered(keyOn(plainField(), 'Enter', 1));
    stripSeqFields();

    assert.deepEqual(
      adapter.getPendingActions().map((a) => a.held_keys),
      [[], ['Enter']],
    );
  });

  it('regression_706_no_held_key_name_is_exposed_before_the_step_is_complete', () => {
    // Until the step's actions are all in, nothing shows which names are of
    // written keys: a name could be a character typed into a field.
    insertOrdered(clickAt(3, heldBy(['p'], [2])));

    const [click] = adapter.getPendingActions();
    assert.deepEqual(click.held_keys, []);
    assert.equal('held_presses' in click, false);
  });

  it('regression_706_a_key_recorded_as_the_masked_type_is_no_held_key_and_states_none', () => {
    // A character typed into a sensitive field is its masked `type`: the
    // `type` states no held keys, and no action names that character as held.
    insertOrdered({ ...keyOn(cardField(), '4', 1), ...heldBy(['Space'], [9]) });
    insertOrdered(clickAt(2, heldBy(['4'], [1])));
    stripSeqFields();

    const [typed, click] = adapter.getPendingActions();
    assert.equal(typed.type, 'type');
    assert.equal('held_keys' in typed, false);
    assert.equal('held_presses' in typed, false);
    assert.deepEqual(click.held_keys, []);
  });

  it('an action that states no held keys keeps what it has', () => {
    insertOrdered(clickAt(1, { held_keys: [] }));
    insertOrdered({ type: 'focus', timestamp: 2, sequence_id: 2, element: plainField() });
    stripSeqFields();

    const [click, focus] = adapter.getPendingActions();
    assert.deepEqual(click.held_keys, []);
    assert.equal('held_keys' in focus, false);
  });

  it('keeps repeat on a key that stays a key on a sensitive field', () => {
    insertOrdered(keyOn(cardField(), 'Backspace', 1));
    insertOrdered({ ...keyOn(cardField(), 'Backspace', 2), repeat: true });
    stripSeqFields();

    assert.deepEqual(
      adapter.getPendingActions().map((a) => a.repeat),
      [false, true],
    );
  });

  it('regression_noissue_text_keys_beside_the_masked_type_of_a_sensitive_field_join_it', () => {
    // Keys released by a control key ahead of the field's value change were
    // stored beside the masked `type`, whichever arrived first.
    insertOrdered(keyOn(cardField(), '4', 1));
    insertOrdered(keyOn(cardField(), '1', 2));
    insertOrdered(keyOn(cardField(), 'Enter', 3));
    insertOrdered({
      type: 'type',
      timestamp: 5,
      sequence_id: 5,
      element: { ...cardField(), text: '41' },
      value: '41',
      context_id: 7,
      capture_mode: 'accessibility',
    });

    assert.deepEqual(shape(), [`type ${SENSITIVE_MASK}`, 'key Enter', `type ${SENSITIVE_MASK}`]);
  });

  // Regression: #825 — AltGr is written as `alt_graph`, and `ctrl` and `alt`
  // state only a Ctrl or an Alt held beside it. A character entered with AltGr
  // and a held Ctrl or Alt is no shortcut: on a sensitive field it is the
  // field's masked `type`, never a `key` naming the character.
  // https://github.com/Arsarneq/docent/issues/825
  it('regression_825_a_character_entered_with_altgr_on_a_sensitive_field_is_masked', () => {
    insertOrdered(keyOn(cardField(), '\u20ac', 1, { alt_graph: true })); // AltGr
    insertOrdered(keyOn(cardField(), '\u20ac', 2, { ctrl: true, alt_graph: true })); // Ctrl and AltGr
    insertOrdered(keyOn(cardField(), '\u20ac', 3, { alt: true, alt_graph: true })); // Alt and AltGr
    insertOrdered(keyOn(cardField(), '\u20ac', 4, { ctrl: true, alt: true })); // Ctrl and Alt
    assert.deepEqual(shape(), [`type ${SENSITIVE_MASK}`]);
  });

  // Regression: #825 — the right Alt on a layout with no AltGr is a plain
  // Alt, and Ctrl or Alt alone is a shortcut whatever `alt_graph` says.
  // https://github.com/Arsarneq/docent/issues/825
  it('regression_825_ctrl_or_alt_without_altgr_stays_a_shortcut_key', () => {
    insertOrdered(keyOn(cardField(), 'v', 1, { ctrl: true, alt_graph: false }));
    insertOrdered(keyOn(cardField(), 'f', 2, { alt: true, alt_graph: false }));
    insertOrdered(keyOn(cardField(), 'd', 3, { meta: true, alt_graph: true }));
    assert.deepEqual(shape(), ['key v', 'key f', 'key d']);
  });

  it('keeps control keys and shortcuts on a sensitive field as keys', () => {
    insertOrdered(keyOn(cardField(), 'Enter', 1));
    insertOrdered(keyOn(cardField(), 'Backspace', 2));
    insertOrdered(keyOn(cardField(), 'v', 3, { ctrl: true }));
    insertOrdered(keyOn(cardField(), 'f', 4, { alt: true }));
    insertOrdered(keyOn(cardField(), 'd', 5, { meta: true }));
    insertOrdered(keyOn(cardField(), 'F5', 6));
    // A key with a name of its own enters no character.
    insertOrdered(keyOn(cardField(), 'ContextMenu', 7));
    insertOrdered(keyOn(cardField(), 'AudioVolumeUp', 8));
    insertOrdered(keyOn(cardField(), 'Clear', 9));

    assert.deepEqual(shape(), [
      'key Enter',
      'key Backspace',
      'key v',
      'key f',
      'key d',
      'key F5',
      'key ContextMenu',
      'key AudioVolumeUp',
      'key Clear',
    ]);
  });

  it('keeps a second typing run when the click between the runs arrives late', () => {
    insertOrdered(keyOn(cardField(), '4', 1));
    insertOrdered(keyOn(cardField(), '1', 4));
    insertOrdered({
      type: 'click',
      timestamp: 2,
      sequence_id: 2,
      element: { tag: 'Button', name: 'Submit', selector: 'submit' },
      context_id: 7,
      capture_mode: 'accessibility',
    });

    assert.deepEqual(shape(), [`type ${SENSITIVE_MASK}`, 'click submit', `type ${SENSITIVE_MASK}`]);
  });

  it('joins every typed key ahead of the masked type their value change produced', () => {
    insertOrdered(keyOn(cardField(), '4', 1));
    insertOrdered(keyOn(cardField(), '1', 2));
    insertOrdered({
      type: 'type',
      timestamp: 3,
      sequence_id: 3,
      element: { ...cardField(), text: '41' },
      value: '41',
      context_id: 7,
      capture_mode: 'accessibility',
    });

    assert.deepEqual(shape(), [`type ${SENSITIVE_MASK}`]);
  });

  it('masks a typed key on a described sensitive field whose control type is unknown', () => {
    const field = { tag: 'Unknown', name: 'creditCardNumber', selector: 'card', text: null };
    insertOrdered(keyOn(field, '4', 1));

    assert.deepEqual(shape(), [`type ${SENSITIVE_MASK}`]);
  });

  it('leaves a key on an element that could not be described as a key', () => {
    const fallback = { tag: 'Unknown', name: 'Secret Santa.docx', selector: '', text: null };
    [...'keep'].forEach((key, i) => insertOrdered(keyOn(fallback, key, i + 1)));

    assert.deepEqual(shape(), ['key k', 'key e', 'key e', 'key p']);
  });

  it('keeps the same list of keys that enter no character as the native layer', () => {
    const rust = readFileSync(
      new URL('../../src-tauri/src/capture/worker_pool.rs', import.meta.url),
      'utf8',
    );
    const block = /const NON_TEXT_KEY_NAMES: &\[&str\] = &\[([^\]]*)\];/.exec(rust);
    assert.ok(block, 'NON_TEXT_KEY_NAMES not found in worker_pool.rs');
    const native = [...block[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();
    assert.deepEqual([..._testOnly.nonTextKeyNames].sort(), native);
  });

  it('does not join the masked type of a field it cannot tell apart', () => {
    const unnamed = () => ({ tag: 'Edit', name: 'cvv', selector: '', text: null });
    insertOrdered(keyOn(unnamed(), '1', 1));
    insertOrdered(keyOn(unnamed(), '2', 2));

    assert.deepEqual(shape(), [`type ${SENSITIVE_MASK}`, `type ${SENSITIVE_MASK}`]);
  });

  it('keeps a masked type per sensitive field and per window', () => {
    const other = { ...cardField(), selector: 'cvv', name: 'cvv' };
    insertOrdered(keyOn(cardField(), '4', 1));
    insertOrdered(keyOn(other, '1', 2));
    insertOrdered({ ...keyOn(other, '2', 3), context_id: 8 });

    stripSeqFields();
    assert.deepEqual(
      adapter.getPendingActions().map((a) => `${a.type} ${a.element.selector} ${a.context_id}`),
      ['type card 7', 'type cvv 7', 'type cvv 8'],
    );
  });

  it('records every repeated key on a field that is not sensitive', () => {
    const plain = { tag: 'Edit', name: 'username', selector: 'u', text: null };
    [...'keeeeeep'].forEach((key, i) => insertOrdered(keyOn(plain, key, i + 1)));

    assert.deepEqual(
      shape(),
      [...'keeeeeep'].map((k) => `key ${k}`),
    );
  });

  it('leaves a normal field untouched (no over-masking)', () => {
    insertOrdered({
      type: 'type',
      timestamp: 1,
      element: { tag: 'Edit', name: 'username', selector: 'x', text: 'alice' },
      value: 'alice',
    });
    const a = adapter.getPendingActions()[0];
    assert.equal(a.value, 'alice');
    assert.equal(a.element.text, 'alice');
    assert.equal(a.element.redacted, undefined);
  });
});

// ─── names beside an editable region at the storage chokepoint ────────────
// The native layer writes an element that is editable, sits inside an
// editable element or holds one without its name, and hands the chokepoint two
// fields of the action stream: `_raw_name`, the name it withheld, which the
// sensitivity judgement reads, and `_name_free`, the element's paths with no
// name but its window's title, which a sensitive element is stored with.
// Neither is stored.

describe('_insertOrdered and the names beside an editable region', () => {
  beforeEach(() => {
    resetReorderState();
    adapter.clearPendingActions();
  });

  const TOKEN = 'QXJZ';
  const stored = () => JSON.stringify(adapter.getPendingActions());
  const namedPath = 'Window:T > Pane > Button > Edit';
  // A field named SSN inside a button named from what the field holds, as the
  // native layer describes it: no name, the paths without names.
  const ssnField = () => ({
    tag: 'Edit',
    id: null,
    name: null,
    text: null,
    selector: namedPath,
    locators: [{ strategy: 'tree_path', value: namedPath }],
    _raw_name: `SSN ${TOKEN}`,
    _name_free: { selector: namedPath, tree_path: namedPath },
  });
  const wrapper = () => ({
    tag: 'Button',
    id: null,
    name: null,
    text: null,
    selector: 'Window:T > Pane > Button',
    locators: [{ strategy: 'tree_path', value: 'Window:T > Pane > Button' }],
    _raw_name: `Comment: ${TOKEN}`,
    _name_free: {
      selector: 'Window:T > Pane > Button',
      tree_path: 'Window:T > Pane > Button',
    },
  });
  const keyOn = (element, key, seq) => ({
    type: 'key',
    timestamp: seq,
    sequence_id: seq,
    key,
    modifiers: { ctrl: false, shift: false, alt: false, meta: false },
    element,
    context_id: 7,
  });

  it('stores a masked field and a click on the element around it without a character of the value', () => {
    insertOrdered(keyOn(ssnField(), 'Q', 1));
    insertOrdered({
      type: 'type',
      timestamp: 2,
      sequence_id: 2,
      value: TOKEN,
      element: ssnField(),
      context_id: 7,
    });
    insertOrdered({
      type: 'click',
      timestamp: 3,
      sequence_id: 3,
      x: 1,
      y: 2,
      element: wrapper(),
      context_id: 7,
    });
    stripSeqFields();
    assert.ok(!stored().includes(TOKEN), stored());
    const [typed, click] = adapter.getPendingActions();
    assert.equal(adapter.getPendingActions().length, 2);
    assert.equal(typed.value, SENSITIVE_MASK);
    assert.equal(typed.element.redacted, true);
    assert.equal(click.type, 'click');
    assert.equal(click.element.redacted, undefined);
  });

  it('judges a field by the name the native layer withheld, so its keys are its masked type', () => {
    const field = () => ({ ...ssnField(), _raw_name: 'SSN' });
    insertOrdered(keyOn(field(), 'Q', 1));
    insertOrdered(keyOn(field(), 'X', 2));
    stripSeqFields();
    const actions = adapter.getPendingActions();
    assert.deepEqual(
      actions.map((a) => `${a.type} ${a.value ?? a.key}`),
      [`type ${SENSITIVE_MASK}`],
    );
    assert.equal(actions[0].element.redacted, true);
    assert.equal(actions[0].element.name, null);
    assert.equal(actions[0].element.selector, namedPath);
  });

  // A key the native layer wrote on the field the focus is in now, though a
  // program moved the focus there unreported and the key may have gone to the
  // field typed into before: `_moved_from` holds that field's facts.
  const notes = () => ({
    tag: 'Edit',
    id: 'notes',
    name: 'Notes',
    text: null,
    selector: 'Window:T > Pane > Edit:Notes',
    locators: [{ strategy: 'tree_path', value: 'Window:T > Pane > Edit:Notes' }],
  });

  it('masks a key that may have gone to a sensitive field before, on the field it names', () => {
    insertOrdered(
      keyOn({ ...notes(), _moved_from: [{ name: 'Social security number', id: null }] }, '7', 1),
    );
    insertOrdered(
      keyOn({ ...notes(), _moved_from: [{ name: 'Social security number', id: null }] }, '8', 2),
    );
    stripSeqFields();
    const actions = adapter.getPendingActions();
    assert.deepEqual(
      actions.map((a) => `${a.type} ${a.value ?? a.key} ${a.element.name}`),
      [`type ${SENSITIVE_MASK} Notes`],
    );
    assert.ok(!stored().includes('_moved_from'), stored());
    assert.ok(!stored().includes('Social'), stored());
  });

  it('masks a key that may have gone to a sensitive field before where the focus is now on a button', () => {
    const next = {
      tag: 'Button',
      id: 'next',
      name: 'Next',
      text: 'Next',
      selector: 'Window:T > Pane > Button:Next',
    };
    insertOrdered(keyOn({ ...next, _moved_from: [{ name: 'SSN', id: null }] }, '9', 1));
    stripSeqFields();
    assert.deepEqual(
      adapter.getPendingActions().map((a) => `${a.type} ${a.value ?? a.key} ${a.element.name}`),
      [`type ${SENSITIVE_MASK} Next`],
    );
  });

  it('masks a typed value on a field whose facts before were a sensitive field', () => {
    insertOrdered({
      type: 'type',
      timestamp: 1,
      sequence_id: 1,
      value: '4111111111111111',
      element: { ...notes(), _moved_from: [{ name: null, id: 'cardNumber' }] },
      context_id: 7,
    });
    stripSeqFields();
    assert.deepEqual(
      adapter.getPendingActions().map((a) => `${a.type} ${a.value}`),
      [`type ${SENSITIVE_MASK}`],
    );
    assert.ok(!stored().includes('4111'), stored());
  });

  it('masks a key where any of the fields it may have gone to before is sensitive', () => {
    insertOrdered(
      keyOn(
        {
          ...notes(),
          _moved_from: [
            { name: 'Comment', id: null },
            { name: 'Social security number', id: null },
          ],
        },
        '8',
        1,
      ),
    );
    stripSeqFields();
    assert.deepEqual(
      adapter.getPendingActions().map((a) => `${a.type} ${a.value ?? a.key}`),
      [`type ${SENSITIVE_MASK}`],
    );
  });

  it('keeps a key that may have gone to a field before that is not sensitive', () => {
    insertOrdered(keyOn({ ...notes(), _moved_from: [{ name: 'Full name', id: null }] }, '7', 1));
    stripSeqFields();
    const actions = adapter.getPendingActions();
    assert.deepEqual(
      actions.map((a) => `${a.type} ${a.key} ${a.element.name}`),
      ['key 7 Notes'],
    );
    assert.ok(!stored().includes('_moved_from'), stored());
  });

  it('keeps a key that enters no text where the field before was sensitive', () => {
    insertOrdered(
      keyOn({ ...notes(), _moved_from: [{ type: 'password', name: null, id: null }] }, 'Enter', 1),
    );
    stripSeqFields();
    assert.deepEqual(
      adapter.getPendingActions().map((a) => `${a.type} ${a.key}`),
      ['key Enter'],
    );
  });

  it('stores a sensitive element that is not editable with no name and the paths without names', () => {
    const cell = 'Window:T > DataGrid:People > DataItem:SSN QXJZ';
    insertOrdered({
      type: 'click',
      timestamp: 1,
      sequence_id: 1,
      x: 1,
      y: 2,
      element: {
        tag: 'DataItem',
        id: null,
        name: `SSN ${TOKEN}`,
        text: `SSN ${TOKEN}`,
        selector: cell,
        locators: [
          { strategy: 'automation_id', value: 'row7', match_count: 1, match_index: 0 },
          { strategy: 'role_name', role: 'DataItem', name: `SSN ${TOKEN}`, match_count: 1 },
          { strategy: 'labeled_by', value: 'Person' },
          { strategy: 'tree_path', value: cell },
        ],
        _name_free: {
          selector: 'Window:T > DataGrid > DataItem',
          tree_path: 'Window:T > DataGrid > DataItem',
        },
      },
      context_id: 7,
    });
    stripSeqFields();
    const [click] = adapter.getPendingActions();
    assert.ok(!stored().includes(TOKEN), stored());
    assert.equal(click.element.redacted, true);
    assert.equal(click.element.name, null);
    assert.equal(click.element.text, null);
    assert.equal(click.element.selector, 'Window:T > DataGrid > DataItem');
    assert.deepEqual(click.element.locators, [
      { strategy: 'automation_id', value: 'row7', match_count: 1, match_index: 0 },
      { strategy: 'labeled_by', value: 'Person' },
      { strategy: 'tree_path', value: 'Window:T > DataGrid > DataItem' },
    ]);
  });

  // Two sibling sensitive fields of one control type share their place: each
  // is stored with the paths that hold no name. What their providers report
  // tells them apart (desktop capture-principles DCP-9, one field or two).
  const siblingPath = 'Window:T > Pane > Edit';
  const sibling = (rawName, id) => ({
    tag: 'Edit',
    id,
    name: null,
    text: null,
    selector: siblingPath,
    locators: [
      ...(id === null ? [] : [{ strategy: 'automation_id', value: id }]),
      { strategy: 'tree_path', value: siblingPath },
    ],
    ...(rawName === null ? {} : { _raw_name: rawName }),
    _name_free: { selector: siblingPath, tree_path: siblingPath },
  });
  const typeOn = (element, seq) => ({
    type: 'type',
    timestamp: seq,
    sequence_id: seq,
    value: TOKEN,
    element,
    context_id: 7,
  });
  // Keys typed into the first field with no value change read in time, then
  // a key and a value change in the second.
  const typedInBoth = (first, second) => {
    insertOrdered(keyOn(first(), 'Q', 1));
    insertOrdered(keyOn(first(), 'X', 2));
    insertOrdered(keyOn(second(), 'J', 3));
    insertOrdered(typeOn(second(), 4));
    stripSeqFields();
    return adapter.getPendingActions();
  };
  const maskedTypesOf = (actions) => actions.map((a) => [a.type, a.value, a.element.redacted]);
  const twoMaskedTypes = [
    ['type', SENSITIVE_MASK, true],
    ['type', SENSITIVE_MASK, true],
  ];

  for (const [title, first, second] of [
    [
      'another name and another automation id',
      () => sibling('Card number', 'cardnumber'),
      () => sibling('CVV', 'cvv'),
    ],
    ['another name alone', () => sibling('Card number', null), () => sibling('CVV', null)],
    ['another automation id alone', () => sibling(null, 'cardnumber'), () => sibling(null, 'cvv')],
    [
      'a name where the other reports none',
      () => sibling('Card number', 'pay'),
      () => sibling(null, 'secret'),
    ],
  ]) {
    it(`keeps a masked type for each of two sibling sensitive fields at one place whose providers report ${title}`, () => {
      const firstId = first().id;
      const secondId = second().id;
      const actions = typedInBoth(first, second);
      assert.deepEqual(maskedTypesOf(actions), twoMaskedTypes);
      assert.deepEqual(
        actions.map((a) => a.element.id),
        [firstId, secondId],
      );
      assert.ok(!stored().includes(TOKEN), stored());
      assert.ok(!stored().includes('Card number'), stored());
    });
  }

  it('joins the keys and the value change of one sensitive field its provider reports alike each time', () => {
    const field = () => sibling('Card number', 'cardnumber');
    const actions = typedInBoth(field, field);
    assert.deepEqual(maskedTypesOf(actions), [['type', SENSITIVE_MASK, true]]);
  });

  it('keeps two sibling sensitive fields apart where the keys of the second come ahead of its value change', () => {
    insertOrdered(typeOn(sibling('Card number', 'cardnumber'), 1));
    insertOrdered(keyOn(sibling('CVV', 'cvv'), 'J', 2));
    stripSeqFields();
    const actions = adapter.getPendingActions();
    assert.deepEqual(maskedTypesOf(actions), twoMaskedTypes);
    assert.deepEqual(
      actions.map((a) => a.element.id),
      ['cardnumber', 'cvv'],
    );
  });

  it('never stores the two fields of the action stream, on any element of any action', () => {
    const plain = {
      tag: 'Button',
      name: 'Save',
      text: 'Save',
      selector: 'Window:T > Button:Save',
      locators: [{ strategy: 'tree_path', value: 'Window:T > Button:Save' }],
      _name_free: { selector: 'Window:T > Button', tree_path: 'Window:T > Button' },
    };
    insertOrdered({
      type: 'click',
      timestamp: 1,
      sequence_id: 1,
      x: 1,
      y: 2,
      element: { ...plain },
    });
    insertOrdered({
      type: 'drop',
      timestamp: 2,
      sequence_id: 2,
      x: 1,
      y: 2,
      element: wrapper(),
      source_element: ssnField(),
    });
    insertOrdered({ type: 'focus', timestamp: 3, element: wrapper() });
    const text = stored();
    assert.ok(!text.includes('_raw_name'), text);
    assert.ok(!text.includes('_name_free'), text);
    // An element that is not sensitive keeps what the native layer wrote.
    const [click] = adapter.getPendingActions();
    assert.equal(click.element.name, 'Save');
    assert.equal(click.element.selector, 'Window:T > Button:Save');
  });
});
