/**
 * metadata-editor.js — The metadata editor's rows and saves, one module for both panels.
 *
 * A project's or a recording's metadata list shows one row per key. A row the
 * user did not edit is written back with the value it was stored with, and a
 * map the user changed nothing in is written back in its stored form: an
 * absent map and an empty one are different units to a sync (sync protocol
 * SP-9). A row the user typed or edited follows the comma rule (a value with a
 * comma is a list of its non-empty, trimmed parts), and rows that share a key
 * are written as one list holding the values of all of them. Plain data in and
 * out, no DOM: metadata-list.js draws the rows and reads the inputs back into this
 * shape, and the unit suite imports the same functions.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

/**
 * @typedef {string | string[]} MetadataValue
 * @typedef {{ key: string, text: string, stored?: { key: string, value: MetadataValue } }} MetadataRow
 *   `key` and `text` are what the row's inputs hold; `stored` is the stored
 *   entry the row was drawn from, absent on a row the user added.
 */

/** The text a row's value input shows for a stored value. */
function displayText(value) {
  return Array.isArray(value) ? value.join(', ') : value;
}

/** A typed value under the comma rule. */
function parseText(text) {
  const value = text.trim();
  return value.includes(',')
    ? value
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
    : value;
}

/** A value as the items of a list, for a key two rows share. */
function asList(value) {
  return Array.isArray(value) ? value : [value];
}

/**
 * The rows a stored metadata map is drawn as, in its key order.
 *
 * @param {Record<string, MetadataValue> | null | undefined} metadata
 * @returns {MetadataRow[]}
 */
export function metadataRowsFor(metadata) {
  if (!metadata) return [];
  return Object.entries(metadata).map(([key, value]) => ({
    key,
    text: displayText(value),
    stored: { key, value },
  }));
}

/**
 * The map a save writes for the rows the list holds now.
 *
 * @param {MetadataRow[]} rows the list's rows, in order, as their inputs read
 * @param {Record<string, MetadataValue> | null | undefined} stored the map the
 *   list was drawn from
 * @returns {Record<string, MetadataValue> | undefined} the map to store, or
 *   undefined to store none
 */
export function collectMetadata(rows, stored) {
  /** @type {Map<string, MetadataValue>} */
  const entries = new Map();
  for (const row of rows) {
    const untouched =
      row.stored !== undefined &&
      row.key === row.stored.key &&
      row.text === displayText(row.stored.value);
    const key = untouched ? row.stored.key : row.key.trim();
    if (!key) continue;
    const value = untouched ? row.stored.value : parseText(row.text);
    entries.set(key, entries.has(key) ? [...asList(entries.get(key)), ...asList(value)] : value);
  }
  if (entries.size > 0) return Object.fromEntries(entries);
  const storedEmpty = !!stored && typeof stored === 'object' && Object.keys(stored).length === 0;
  return storedEmpty ? {} : undefined;
}

/**
 * True for a row whose inputs hold something no save has taken: a row the user
 * added, or one that no longer reads as the entry it was drawn from.
 *
 * @param {MetadataRow} row
 * @returns {boolean}
 */
function isUnsaved(row) {
  return (
    row.stored === undefined ||
    row.key !== row.stored.key ||
    row.text !== displayText(row.stored.value)
  );
}

/**
 * A row as it stands once a save has taken it: `stored` is the entry the save
 * wrote for it. A row without a key was not saved and comes back as it was.
 *
 * @param {MetadataRow} row
 * @returns {MetadataRow}
 */
export function savedRow(row) {
  const key = row.key.trim();
  if (!key || !isUnsaved(row)) return row;
  const value = parseText(row.text);
  return { key, text: displayText(value), stored: { key, value } };
}

/**
 * The rows to show for a stored map while the list already shows `shown`: the
 * map as it stands now, with every row the user has not saved left as typed.
 * An unsaved row whose stored entry is still there stands in for that entry;
 * one whose entry is gone, or that has none, stays where it is. `from` is the
 * index of the shown row a row continues, absent on a new one.
 *
 * @param {MetadataRow[]} shown the list's rows, in order, as their inputs read
 * @param {Record<string, MetadataValue> | null | undefined} metadata
 * @returns {(MetadataRow & { from?: number })[]}
 */
export function redrawnRows(shown, metadata) {
  const claimed = new Set();
  const rows = metadataRowsFor(metadata).map((row) => {
    const from = shown.findIndex((one, i) => !claimed.has(i) && one.stored?.key === row.stored.key);
    if (from === -1) return row;
    claimed.add(from);
    return isUnsaved(shown[from])
      ? { key: shown[from].key, text: shown[from].text, stored: row.stored, from }
      : { ...row, from };
  });
  shown.forEach((row, from) => {
    if (claimed.has(from) || !isUnsaved(row)) return;
    // Behind the nearest row above it that is still shown.
    let at = 0;
    for (let i = from - 1; i >= 0 && at === 0; i--) at = rows.findIndex((r) => r.from === i) + 1;
    // Its stored entry is gone, so what it holds is an added row's.
    rows.splice(at, 0, { key: row.key, text: row.text, from });
  });
  return rows;
}
