/**
 * metadata-list.js — The metadata list and its inputs, one module for both panels.
 *
 * Draws a project's or a recording's metadata rows into the list and reads them
 * back for a save. While the user works in the list, a newer map waits and the
 * list stays as it is; it is drawn once the user has left the list with nothing
 * in it unsaved. What a row holds and what a save writes are
 * metadata-editor.js's.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

import {
  collectMetadata,
  mergeMetadata,
  metadataRowsFor,
  sameMetadata,
} from './metadata-editor.js';

/**
 * @typedef {Record<string, string | string[]> | null | undefined} Metadata
 *
 * @typedef {object} ListState
 * @property {string} [id] the project or recording the list shows
 * @property {Metadata} drawn the map the list was drawn from, or last saved as
 * @property {{ metadata: Metadata }} [waiting] a newer map, not drawn yet
 * @property {boolean} leaving the key or pointer that left the list is still down
 */

/** @type {WeakMap<HTMLElement, ListState>} */
const states = new WeakMap();

/** The stored entry each row was drawn from. */
const storedOf = new WeakMap();

function stateOf(list) {
  let state = states.get(list);
  if (!state) {
    state = { drawn: undefined, leaving: false };
    states.set(list, state);
    list.addEventListener('focusout', (event) => {
      if (!list.contains(event.relatedTarget)) onLeaving(list, state);
    });
  }
  return state;
}

/**
 * The user leaves the list. A waiting map is drawn once the key or the pointer
 * is up and its click is handled: drawn earlier, it could move the control that
 * is being clicked from under the pointer.
 */
function onLeaving(list, state) {
  if (state.leaving) return;
  state.leaving = true;
  const page = list.ownerDocument;
  const released = () => {
    page.removeEventListener('pointerup', released);
    page.removeEventListener('keyup', released);
    setTimeout(() => {
      state.leaving = false;
      drawWaiting(list, state);
    });
  };
  page.addEventListener('pointerup', released);
  page.addEventListener('keyup', released);
}

function readRows(list) {
  return [...list.children].map((row) => ({
    key: row.querySelector('.metadata-key').value,
    text: row.querySelector('.metadata-value').value,
    stored: storedOf.get(row),
  }));
}

/** True while drawing the list would take something from the user. */
function inUse(list, { drawn, leaving }) {
  if (leaving || list.contains(list.ownerDocument.activeElement)) return true;
  const rows = readRows(list);
  // A row without a key is in no save, so what it holds is only here.
  return rows.some((row) => !row.key.trim()) || !sameMetadata(drawn, collectMetadata(rows, drawn));
}

function drawWaiting(list, state) {
  if (!state.waiting || inUse(list, state)) return;
  drawRows(list, state, state.waiting.metadata);
}

function drawRows(list, state, metadata) {
  state.drawn = metadata;
  state.waiting = undefined;
  list.replaceChildren(...metadataRowsFor(metadata).map((row) => rowElement(list, row)));
}

function rowElement(list, { key, text, stored }) {
  const make = (tag, className, properties) =>
    Object.assign(list.ownerDocument.createElement(tag), { className, ...properties });
  const row = make('div', 'metadata-row');
  const remove = make('button', 'btn btn--ghost btn--sm metadata-remove', {
    title: 'Remove',
    ariaLabel: 'Remove',
    textContent: '\u00d7',
  });
  row.append(
    make('input', 'metadata-key', { type: 'text', value: key, placeholder: 'key' }),
    make('span', 'metadata-eq', { textContent: '=' }),
    make('input', 'metadata-value', {
      type: 'text',
      value: text,
      placeholder: 'value (comma = list)',
    }),
    remove,
  );
  if (stored) storedOf.set(row, stored);
  return row;
}

/**
 * Show the metadata of one project or recording. While the user works in the
 * list on the same one, the list stays as it is and the map waits.
 *
 * @param {HTMLElement} list
 * @param {string} id the id of the project or recording
 * @param {Metadata} metadata
 */
export function drawMetadataList(list, id, metadata) {
  const state = stateOf(list);
  if (state.id === id && inUse(list, state)) {
    state.waiting = { metadata };
    return;
  }
  state.id = id;
  drawRows(list, state, metadata);
}

/** Add an empty row for the user to fill in. */
export function addMetadataRow(list) {
  list.append(rowElement(list, { key: '', text: '' }));
}

/**
 * What a save of the list writes, read now.
 *
 * @param {HTMLElement} list
 * @param {Metadata} stored the map as it is stored now
 * @returns {{ metadata: Record<string, string | string[]> | undefined, taken: () => void }}
 *   the map to store, or undefined to store none, and what to call once it is
 *   stored: what the list held when it was read then counts as saved
 */
export function readMetadataList(list, stored) {
  const state = stateOf(list);
  const { id } = state;
  const held = collectMetadata(readRows(list), state.drawn);
  const metadata = mergeMetadata(state.drawn, held, stored);
  return {
    metadata,
    taken() {
      if (state.id !== id) return;
      state.drawn = held;
      if (state.waiting || !sameMetadata(held, metadata)) state.waiting = { metadata };
      // After the event that saved: while a field is being left, the page names
      // no field as focused yet.
      setTimeout(() => drawWaiting(list, state));
    },
  };
}
