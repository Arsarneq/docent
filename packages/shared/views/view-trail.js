/**
 * view-trail.js — The views the person came through in the panel.
 *
 * It answers, for each view the panel shows, whether the person went on or came
 * back, and what they left it from. Plain data in and out, no DOM: the panel's
 * focus rule (../panel-focus.js) finds the controls.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

/**
 * @typedef {import('../panel-focus.js').ControlName} ControlName
 * @typedef {{ view: string, item: string | null, left: ControlName | null }} TrailEntry
 *   a view on the way to the one shown, the project or recording it shows, and
 *   the control the person left it from
 */

/**
 * The views on the way to the one shown, with the control each was left from.
 *
 * @returns {{ show: (view: string, item: string | null, left: ControlName | null) =>
 *   ({ kind: 'same' } | { kind: 'forward' } |
 *    { kind: 'back', left: ControlName | null, item: string | null }) }}
 */
export function createViewTrail() {
  /** @type {TrailEntry[]} */
  let trail = [];
  return {
    /**
     * Go to `view`, leaving the shown one from the control `left`. The answer
     * says whether that is the view already shown, a view further on, or one
     * the person came through; going back names the control that view was left
     * from and the project or recording that was opened from it.
     */
    show(view, item, left) {
      const shown = trail.at(-1);
      if (shown?.view === view && shown.item === item) return { kind: 'same' };
      if (shown) shown.left = left;
      const at = trail.findIndex((entry) => entry.view === view);
      if (at === -1) {
        trail.push({ view, item, left: null });
        return { kind: 'forward' };
      }
      const [entry, ...after] = trail.slice(at);
      trail = [...trail.slice(0, at), { view, item, left: null }];
      // The same view of another project or recording was not come through.
      if (entry.item !== item) return { kind: 'forward' };
      return {
        kind: 'back',
        left: entry.left,
        item: after.find((later) => later.item !== null)?.item ?? null,
      };
    },
  };
}
