/**
 * captured-actions.js — What both panels show of the captured actions that are
 * in no step yet.
 *
 * The actions belong to the recording they were captured in until the person
 * commits or clears them. The recording view lists them, with a note on the
 * ones captured earlier, and the project view names their number on the row of
 * the recording that holds them. Each panel hands over the actions as its
 * platform holds them, every time they change; nothing is counted here.
 */

import { renderStepDetail } from './render.js';

/** The rows a list shows, as they were drawn. @type {WeakMap<object, string[]>} */
const drawnRows = new WeakMap();

/** The note on actions captured before the recording was opened, or before a re-record. */
export function earlierActionsText(count) {
  return count === 1
    ? '1 action captured earlier is in no step yet. The next step you commit takes it; Clear removes it.'
    : `${count} actions captured earlier are in no step yet. The next step you commit takes them; Clear removes them.`;
}

/** What a recording's row says of its captured actions; empty when it has none. */
export function capturedCountText(count) {
  return count > 0 ? ` · ${count} captured action${count === 1 ? '' : 's'} in no step` : '';
}

/**
 * Show `actions` in the recording view's live list, numbered from 1 as a
 * step's detail view numbers them. Rows that are the same stay as they are, so
 * an action captured last is one row added, and one that arrives behind a later
 * one is drawn in its place.
 *
 * @param {{ section: HTMLElement, list: HTMLElement, count: HTMLElement, note: HTMLElement }} elements
 * @param {object[]} actions The recording's actions in no step, in order.
 * @param {number} earlier How many of them were captured earlier.
 */
export function drawCapturedActions({ section, list, count, note }, actions, earlier) {
  const rows = actions.map((action, i) => renderStepDetail([action], i + 1)[0].trim());
  const drawn = drawnRows.get(list) ?? [];
  let same = 0;
  // A list that does not hold what was drawn is drawn again whole.
  const intact = list.children.length === drawn.length;
  while (intact && same < drawn.length && drawn[same] === rows[same]) same += 1;
  while (list.children.length > same) list.lastElementChild.remove();
  if (rows.length > same) list.insertAdjacentHTML('beforeend', rows.slice(same).join(''));
  drawnRows.set(list, rows);
  count.textContent = String(rows.length);
  section.classList.toggle('hidden', rows.length === 0);
  note.textContent = earlier > 0 ? earlierActionsText(earlier) : '';
  note.classList.toggle('hidden', earlier === 0);
}

/**
 * Name on each row of the project view's recording list how many captured
 * actions its recording has in no step.
 *
 * @param {HTMLElement} recordingList
 * @param {Map<string, number>} counts recording id → number of actions
 */
export function showCapturedCounts(recordingList, counts) {
  for (const row of recordingList.querySelectorAll('[data-recording-id]')) {
    row.querySelector('.card-item-captured').textContent = capturedCountText(
      counts.get(row.dataset.recordingId) ?? 0,
    );
  }
}
