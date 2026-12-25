/**
 * metadata-editor.test.js — Unit tests for both panels' metadata editor rules
 *
 * The rows a metadata list shows and the map a save writes back run against
 * the shipped module both panels import (shared/views/metadata-editor.js). A
 * row is plain data here, as each panel reads it from its inputs: the key text,
 * the value text, and the stored key and value the row was drawn from.
 *
 * Uses Node's built-in test runner (node:test) and fast-check.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';
import {
  metadataRowsFor,
  collectMetadata,
  mergeMetadata,
  sameMetadata,
} from '../../views/metadata-editor.js';

/** A row typed into an added, empty row: no stored value behind it. */
const typed = (key, text) => ({ key, text });

describe('metadataRowsFor', () => {
  test('draws one row per key, a list as its items joined by a comma and a space', () => {
    assert.deepEqual(metadataRowsFor({ env: 'staging', tags: ['a', 'b'] }), [
      { key: 'env', text: 'staging', stored: { key: 'env', value: 'staging' } },
      { key: 'tags', text: 'a, b', stored: { key: 'tags', value: ['a', 'b'] } },
    ]);
  });

  test('an absent or empty map draws no rows', () => {
    assert.deepEqual(metadataRowsFor(undefined), []);
    assert.deepEqual(metadataRowsFor(null), []);
    assert.deepEqual(metadataRowsFor({}), []);
  });
});

describe('collectMetadata', () => {
  test('regression_noissue_a_stored_empty_map_stays_empty_when_no_row_is_left', () => {
    assert.deepEqual(collectMetadata([], {}), {});
    assert.deepEqual(collectMetadata([typed('', '')], {}), {});
  });

  test('a stored absent map stays absent when no row is left', () => {
    assert.equal(collectMetadata([], undefined), undefined);
    assert.equal(collectMetadata([typed('  ', 'x')], undefined), undefined);
  });

  test('a stored map whose rows were all removed is written absent', () => {
    assert.equal(collectMetadata([], { env: 'staging' }), undefined);
  });

  test('regression_noissue_an_untouched_row_keeps_the_value_it_was_stored_with', () => {
    const stored = { note: 'one, two', none: [], pad: ' x ' };
    assert.deepEqual(collectMetadata(metadataRowsFor(stored), stored), stored);
  });

  test('a changed row follows the comma rule: a list of its non-empty trimmed parts', () => {
    const stored = { note: 'one, two' };
    const [row] = metadataRowsFor(stored);
    assert.deepEqual(collectMetadata([{ ...row, text: 'one, two, three' }], stored), {
      note: ['one', 'two', 'three'],
    });
    assert.deepEqual(collectMetadata([typed(' env ', ' staging ')], undefined), { env: 'staging' });
    assert.deepEqual(collectMetadata([typed('k', 'a,,b, ')], undefined), { k: ['a', 'b'] });
  });

  test('a row whose key was renamed is a changed row', () => {
    const stored = { note: 'one, two' };
    const [row] = metadataRowsFor(stored);
    assert.deepEqual(collectMetadata([{ ...row, key: 'memo' }], stored), { memo: ['one', 'two'] });
  });

  test('regression_noissue_rows_sharing_a_key_are_saved_as_one_list_of_all_their_values', () => {
    assert.deepEqual(collectMetadata([typed('tag', 'a'), typed('tag', 'b, c')], undefined), {
      tag: ['a', 'b', 'c'],
    });
    const stored = { tag: 'one, two' };
    const rows = [...metadataRowsFor(stored), typed('tag', 'three')];
    assert.deepEqual(collectMetadata(rows, stored), { tag: ['one, two', 'three'] });
  });

  test('any stored map read back untouched is written as it was stored (property)', async () => {
    const value = fc.oneof(fc.string(), fc.array(fc.string(), { maxLength: 4 }));
    const map = fc.dictionary(
      fc.string({ minLength: 1 }).filter((k) => k.trim() !== ''),
      value,
      { maxKeys: 5, noNullPrototype: true },
    );
    await fc.assert(
      fc.property(fc.option(map, { nil: undefined }), (stored) => {
        assert.deepEqual(collectMetadata(metadataRowsFor(stored), stored), stored);
      }),
    );
  });
});

describe('sameMetadata', () => {
  test('an absent map and an empty one are not the same', () => {
    assert.equal(sameMetadata(undefined, null), true);
    assert.equal(sameMetadata(undefined, {}), false);
    assert.equal(sameMetadata({}, undefined), false);
    assert.equal(sameMetadata({}, {}), true);
  });

  test('keys and values decide, not their order', () => {
    assert.equal(sameMetadata({ a: '1', b: ['x'] }, { b: ['x'], a: '1' }), true);
    assert.equal(sameMetadata({ a: '1' }, { a: ['1'] }), false);
    assert.equal(sameMetadata({ a: '1' }, { b: '1' }), false);
    assert.equal(sameMetadata({ a: '1' }, { a: '1', b: '1' }), false);
  });
});

describe('mergeMetadata', () => {
  const drawn = { env: 'staging', team: 'a', tag: 'x' };

  test('what the user changed is written over the map stored now', () => {
    const held = { env: 'staging', team: 'b', own: 'mine' };
    const stored = { env: 'production', team: 'a', tag: 'x', added: 'there' };
    assert.deepEqual(mergeMetadata(drawn, held, stored), {
      env: 'production',
      team: 'b',
      added: 'there',
      own: 'mine',
    });
  });

  test('a key changed on both sides is written as the user changed it', () => {
    assert.deepEqual(mergeMetadata({ env: 'a' }, { env: 'mine' }, { env: 'theirs' }), {
      env: 'mine',
    });
    assert.deepEqual(mergeMetadata({ env: 'a' }, { env: 'mine' }, undefined), { env: 'mine' });
    assert.equal(mergeMetadata({ env: 'a' }, undefined, { env: 'theirs' }), undefined);
  });

  test('a list the user changed nothing in writes the map stored now', () => {
    assert.deepEqual(mergeMetadata(drawn, { ...drawn }, { env: 'b' }), { env: 'b' });
    assert.equal(mergeMetadata(drawn, { ...drawn }, undefined), undefined);
    assert.deepEqual(mergeMetadata(undefined, undefined, {}), {});
  });

  test('with the stored map as it was drawn, the save writes what the list holds (property)', async () => {
    const map = fc.option(
      fc.dictionary(fc.string({ minLength: 1 }), fc.string(), {
        maxKeys: 5,
        noNullPrototype: true,
      }),
      { nil: undefined },
    );
    await fc.assert(
      fc.property(map, map, (before, held) => {
        assert.deepEqual(mergeMetadata(before, held, before), held);
      }),
    );
  });
});
