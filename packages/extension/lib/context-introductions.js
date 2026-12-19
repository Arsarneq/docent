/**
 * context-introductions.js — The record of the tabs a recording's capture
 * sessions introduced in this browser session (extension capture principles
 * ECP-19).
 *
 * Pure: the service worker keeps the record in session storage and asks
 * `introduceContext` of every action its append chokepoint stores, so the
 * unit suite exercises the decision the worker runs.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 */
// Governance declared in scripts/area-map.json (see its declared-governance entry): decides when a context_switch enters the stream ahead of an action, so it bears on the format's context-introduction rule; the per-platform schemas are authoritative for field semantics.

/**
 * The record of the tabs the capture sessions of one recording introduced in
 * this browser session (extension capture principles ECP-19): `recording` the
 * recording's id, `tabs` the tab ids a `context_switch`, a `context_open`, a
 * `context_close` or an action brought into it, `firstFree` whether the next
 * action is the recording's first context (the recording held no entry when
 * the session started), `aheadInto` the tab a switch was just written ahead
 * of an action in, whose activation the browser may still report, while
 * nothing has happened in another tab since.
 *
 * @typedef {{ recording: string | null, tabs: number[], firstFree: boolean, aheadInto: number | null }} Introductions
 */

/**
 * The tabs a recording's entries are in: every version of every step, and
 * `pending`.
 *
 * @param {{ steps?: Array<{ actions?: Array<{ context_id?: unknown }> }> } | null} recording
 * @param {Array<{ context_id?: unknown }>} pending
 * @returns {number[]}
 */
export function heldContexts(recording, pending) {
  const actions = [
    ...(recording?.steps ?? []).flatMap((step) => step.actions ?? []),
    ...(pending ?? []),
  ];
  return [...new Set(actions.map((a) => a?.context_id).filter((id) => id != null))];
}

/**
 * The record a capture session in `recordingId` starts with, `held` the tabs
 * the recording's entries are in ({@link heldContexts}), `kept` the record the
 * last session left (null where none is kept: a new browser session). A tab
 * stays introduced only where `kept` is the same recording's and holds it and
 * the recording still has an entry in it: one only discarded actions held
 * takes its switch again.
 *
 * @param {Introductions | null} kept
 * @param {string | null} recordingId
 * @param {number[]} held
 * @returns {Introductions}
 */
export function introductionsAtStart(kept, recordingId, held) {
  const tabs = kept?.recording === recordingId ? kept.tabs.filter((id) => held.includes(id)) : [];
  return { recording: recordingId, tabs, firstFree: held.length === 0, aheadInto: null };
}

/**
 * Decide what an action about to be stored asks of the record, and note what
 * it introduces:
 *
 * - `drop`: a `context_switch` into the tab a switch was just written ahead
 *   of an action in (`aheadInto`): the browser reported the tab's activation
 *   after the action, and the switch stands for it already;
 * - `switchAhead`: an action in a tab the recording has not introduced, which
 *   takes a `context_switch` into it first;
 * - neither: a `context_switch`, `context_open` or `context_close` (which
 *   introduce their tab), an action with no context, the recording's first
 *   action, or an action in a tab introduced.
 *
 * Any switch, open or close, and any action in another tab, ends `aheadInto`:
 * a later activation of that tab is the person's and is written.
 *
 * @param {Introductions} state
 * @param {{ type: string, context_id?: number | null }} action
 * @returns {{ state: object, drop: boolean, switchAhead: boolean }}
 */
export function introduceContext(state, action) {
  const id = action?.context_id;
  if (id == null) return { state, drop: false, switchAhead: false };
  const tabs = state.tabs.includes(id) ? state.tabs : [...state.tabs, id];
  if (action.type === 'context_switch' && state.aheadInto === id) {
    return { state: { ...state, aheadInto: null }, drop: true, switchAhead: false };
  }
  if (CONTEXT_EVENTS.has(action.type)) {
    return {
      state: { ...state, tabs, firstFree: false, aheadInto: null },
      drop: false,
      switchAhead: false,
    };
  }
  if (state.tabs.includes(id) || state.firstFree) {
    const aheadInto = state.aheadInto === id ? id : null;
    return {
      state: { ...state, tabs, firstFree: false, aheadInto },
      drop: false,
      switchAhead: false,
    };
  }
  return {
    state: { ...state, tabs, firstFree: false, aheadInto: id },
    drop: false,
    switchAhead: true,
  };
}

const CONTEXT_EVENTS = new Set(['context_switch', 'context_open', 'context_close']);
