/**
 * size-budget.js: the headroom rule for the build-size budgets, shared by the
 * extension's and the desktop's build-size tests.
 *
 * A size budget is a regression tripwire. It fails loudly when the shipped
 * files grow unexpectedly, as from a stray dependency or an accidental import,
 * because the project keeps its bundles lean. It is not a platform limit.
 *
 * The headroom rule: a budget is the measured size it was last set from, plus
 * 3%, rounded up to the next whole KB. Each test file records that measured
 * size, in bytes, as a constant beside the budget and computes the budget from
 * it with `budgetKB`, so the test itself checks that the number follows the
 * rule. A raise records the new measured size, taken with `node_modules`
 * linked inside the checkout after `npm run sync-shared` (and, for the desktop,
 * `npm run build:desktop-dist`). Whether the growth was intended is checked by
 * review, not by a script: the change that raises a budget says in its
 * description what grew and why. A budget stated as a fixed figure has no
 * recorded measured size yet; its next raise records one.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

/** The headroom the rule adds to a measured size. */
export const HEADROOM = 0.03;

/**
 * The budget, in whole KB, that the headroom rule gives for a measured size.
 *
 * @param {number} measuredBytes
 * @returns {number}
 */
export function budgetKB(measuredBytes) {
  return Math.ceil((measuredBytes * (1 + HEADROOM)) / 1024);
}

/**
 * The headroom rule's figures for a size measured now: the budget it would
 * give and the margin that budget would leave, for a failure message.
 *
 * @param {number} bytes
 * @returns {string}
 */
export function nextBudget(bytes) {
  const kb = budgetKB(bytes);
  return `${bytes} B measured; the headroom rule's next budget is ${kb}KB, leaving ${kb * 1024 - bytes} B`;
}

/**
 * The two outcomes of a tripwire, for a failure message: the procedure itself
 * is this file's header, which the message points to.
 *
 * @param {string} what - what to look for when the growth was not intended
 * @returns {string}
 */
export function raiseOrLook(what) {
  return `This is a regression tripwire, not a platform limit. If the growth is an intended artifact, raise the budget as packages/shared/tests/support/size-budget.js states. Otherwise look for ${what}.`;
}

/**
 * A size in bytes, for a message.
 *
 * @param {number} bytes
 * @returns {string}
 */
export function formatSize(bytes) {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)}MB`;
}
