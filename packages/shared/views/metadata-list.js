/**
 * metadata-list.js — The metadata list's inputs, one module for both panels.
 *
 * Draws a project's or a recording's metadata rows into the list, reads them
 * back for a save, and redraws the list from new data without touching a row
 * the user has typed in and not saved. What a row holds and what a save writes
 * are metadata-editor.js's; this module only moves that between the rows and
 * their inputs.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

import { collectMetadata, redrawnRows, savedRow } from './metadata-editor.js';

/** @typedef {import('./metadata-editor.js').MetadataRow} MetadataRow */

/** The id of the project or recording each list shows. */
const shownIn = new WeakMap();

/** The stored entry each row was drawn from or last saved as. */
const storedOf = new WeakMap();

const keyOf = (element) => element.querySelector('.metadata-key');
const valueOf = (element) => element.querySelector('.metadata-value');

function rowElements(list) {
  return [...list.querySelectorAll('.metadata-row')];
}

function readRow(element) {
  return {
    key: keyOf(element).value,
    text: valueOf(element).value,
    stored: storedOf.get(element),
  };
}

function writeRow(element, { key, text, stored }) {
  // Only a changed text is written: writing one moves the caret.
  if (keyOf(element).value !== key) keyOf(element).value = key;
  if (valueOf(element).value !== text) valueOf(element).value = text;
  if (stored) storedOf.set(element, stored);
  else storedOf.delete(element);
}

function newRowElement(list) {
  const element = list.ownerDocument.createElement('div');
  element.className = 'metadata-row';
  element.innerHTML = `
    <input class="metadata-key" type="text" value="" placeholder="key" />
    <span class="metadata-eq">=</span>
    <input class="metadata-value" type="text" value="" placeholder="value (comma = list)" />
    <button class="btn btn--ghost btn--sm metadata-remove" title="Remove" aria-label="Remove">&times;</button>
  `;
  return element;
}

/**
 * Show the metadata of one project or recording. While the list already shows
 * the same one, a row the user has not saved keeps its text and its focus.
 *
 * @param {HTMLElement} list
 * @param {string} id the id of the project or recording
 * @param {Record<string, string | string[]> | null | undefined} metadata
 */
export function drawMetadataList(list, id, metadata) {
  if (shownIn.get(list) !== id) list.replaceChildren();
  shownIn.set(list, id);

  const before = rowElements(list);
  const rows = redrawnRows(before.map(readRow), metadata);
  const kept = new Set(rows.map((row) => row.from));
  before.forEach((element, i) => {
    if (!kept.has(i)) element.remove();
  });
  rows.forEach((row, i) => {
    const element = row.from === undefined ? newRowElement(list) : before[row.from];
    writeRow(element, row);
    // A row already in its place is not moved: moving it would take its focus.
    if (list.children[i] !== element) list.insertBefore(element, list.children[i] ?? null);
  });
}

/** Add an empty row for the user to fill in. */
export function addMetadataRow(list) {
  list.appendChild(newRowElement(list));
}

/**
 * What a save of the list writes, read now.
 *
 * @param {HTMLElement} list
 * @param {Record<string, string | string[]> | null | undefined} stored the map
 *   the list was drawn from
 * @returns {{ metadata: Record<string, string | string[]> | undefined, taken: () => void }}
 *   the map to store, or undefined to store none, and what to call once it is
 *   stored: the rows it was read from then count as saved, except one the user
 *   has typed in since
 */
export function readMetadataList(list, stored) {
  const read = rowElements(list).map((element) => ({ element, row: readRow(element) }));
  return {
    metadata: collectMetadata(
      read.map(({ row }) => row),
      stored,
    ),
    taken() {
      for (const { element, row } of read) {
        const saved = savedRow(row);
        if (!saved.stored) continue;
        const now = readRow(element);
        const typedSince = now.key !== row.key || now.text !== row.text;
        writeRow(element, typedSince ? { ...now, stored: saved.stored } : saved);
      }
    },
  };
}
