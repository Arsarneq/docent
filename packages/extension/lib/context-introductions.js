/**
 * context-introductions.js — The record of the tabs a capture session has
 * introduced (extension capture principles ECP-19).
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
 * The record of the tabs a capture session has introduced (extension capture
 * principles ECP-19): `tabs` the tab ids a `context_switch`, a
 * `context_open` or an action brought into the recording, `firstFree`
 * whether the session's next action is the recording's first context (the
 * recording held no action when the session started), `lastSwitch` the tab the
 * last switch named.
 *
 * @param {boolean} recordingHoldsActions — the recording held actions when the session started
 * @returns {{ tabs: number[], firstFree: boolean, lastSwitch: number | null }}
 */
export function freshIntroductions(recordingHoldsActions) {
  return { tabs: [], firstFree: !recordingHoldsActions, lastSwitch: null };
}

/**
 * The record read from what a recording holds, where no record was kept: the
 * tabs of its actions, any version of any of its steps and `pending`, count as
 * introduced.
 *
 * @param {{ steps?: Array<{ actions?: Array<{ context_id?: unknown }> }> } | null} recording
 * @param {Array<{ context_id?: unknown }>} pending
 * @returns {{ tabs: number[], firstFree: boolean, lastSwitch: number | null }}
 */
export function introductionsHeld(recording, pending) {
  const actions = [
    ...(recording?.steps ?? []).flatMap((step) => step.actions ?? []),
    ...(pending ?? []),
  ];
  const tabs = [...new Set(actions.map((a) => a?.context_id).filter((id) => id != null))];
  return { tabs, firstFree: tabs.length === 0, lastSwitch: null };
}

/**
 * Whether a recording holds an action in a context: any version of any of
 * its steps, or `pending`.
 *
 * @param {{ steps?: Array<{ actions?: Array<{ context_id?: unknown }> }> } | null} recording
 * @param {Array<{ context_id?: unknown }>} pending
 * @returns {boolean}
 */
export function recordingHoldsActions(recording, pending) {
  const inContext = (action) => action?.context_id != null;
  return (
    (recording?.steps ?? []).some((step) => (step.actions ?? []).some(inContext)) ||
    (pending ?? []).some(inContext)
  );
}

/**
 * Decide what an action about to be stored asks of the record, and note what
 * it introduces:
 *
 * - `drop`: a `context_switch` into the tab the last switch named, written
 *   already (ahead of an action in the tab whose activation the browser
 *   reported after it);
 * - `switchAhead`: an action in a tab the recording has not introduced, which
 *   takes a `context_switch` into it first;
 * - neither: a `context_switch` or `context_open` (which introduce their
 *   tab), a `context_close` (which introduces none), an action with no
 *   context, the recording's first action, or an action in a tab introduced.
 *
 * @param {{ tabs: number[], firstFree: boolean, lastSwitch: number | null }} state
 * @param {{ type: string, context_id?: number | null }} action
 * @returns {{ state: object, drop: boolean, switchAhead: boolean }}
 */
export function introduceContext(state, action) {
  const id = action?.context_id;
  if (id == null || action.type === 'context_close') {
    return { state, drop: false, switchAhead: false };
  }
  const tabs = state.tabs.includes(id) ? state.tabs : [...state.tabs, id];
  if (action.type === 'context_switch') {
    if (state.lastSwitch === id) return { state, drop: true, switchAhead: false };
    return { state: { tabs, firstFree: false, lastSwitch: id }, drop: false, switchAhead: false };
  }
  if (action.type === 'context_open' || state.tabs.includes(id) || state.firstFree) {
    return {
      state: { ...state, tabs, firstFree: false },
      drop: false,
      switchAhead: false,
    };
  }
  return { state: { tabs, firstFree: false, lastSwitch: id }, drop: false, switchAhead: true };
}
