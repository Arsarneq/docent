/**
 * panel-focus.js — Where keyboard focus goes in the panel, one module for both panels.
 *
 * docs/requirements/non-functional/accessibility.md states the rule.
 *
 * A panel tells this module which view it shows. Redraws need no call: the
 * module watches the panel's markup, and when a redraw removes, hides or
 * disables the focused control it finds the same control again.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

import { createViewTrail } from './views/view-trail.js';

/**
 * The control each view starts on: the first of its selectors that can be
 * seen. Never one that deletes or discards.
 */
const STARTS = {
  projects: ['#btn-new-project'],
  newProject: ['#new-project-name'],
  project: ['#btn-new-recording'],
  newRecording: ['#new-recording-name'],
  recording: ['#narration-input', 'input[name="step-type"]:checked'],
  history: ['#btn-history-back'],
  stepDetail: ['#btn-step-detail-back'],
  settings: ['#btn-settings-back'],
  recordingSelector: ['#recording-selector-list button'],
  dispatchConfirm: ['#btn-confirm-send'],
  dispatchResult: ['#btn-result-back'],
  syncWorkflow: ['#btn-sync-workflow-back'],
};

/** The controls that switch the view and stay in sight when they do. */
const STAYING_SWITCHES = '#btn-settings, #bc-projects, #bc-project';

/**
 * The panel's lists: how a row is told from the others when the list is drawn
 * again, the control a row starts on, and the control that takes focus when
 * the last row goes (the view's own start when none is named). `opensItem`: the
 * rows are the projects or recordings a view is opened on. The metadata lists
 * are not drawn again while focus is in them (views/metadata-list.js), so their
 * rows are not told apart.
 */
const LISTS = [
  {
    list: 'project-list',
    idOf: (row) => row.dataset.projectId,
    start: '[data-action="open"]',
    opensItem: true,
  },
  {
    list: 'recording-list',
    idOf: (row) => row.dataset.recordingId,
    start: '[data-action="open"]',
    opensItem: true,
  },
  { list: 'step-list', idOf: (row) => row.dataset.logical, start: '.step-narration' },
  ...['project', 'recording'].map((owner) => ({
    list: `${owner}-metadata-list`,
    idOf: () => undefined,
    start: '.metadata-key',
    whenEmpty: `btn-add-${owner}-metadata`,
  })),
];

/** What a row's controls are told apart by, beside `data-action`. */
const ROW_PARTS = ['.step-narration'];

/** The kinds of attention badge: a row can hold one of each, with one action. */
const BADGE_KINDS = ['.attention-badge--conflict', '.attention-badge--review'];

/** What takes focus when it is clicked. */
const TAKES_FOCUS = 'button, input, select, textarea, a[href], label, summary, [tabindex]';

/**
 * @typedef {{ id: string } | { within: string, part: string } |
 *   { list: string, rowId: string | undefined, index: number, part: string, badge: string }} ControlName
 *   how a control is found again after a redraw: by its own id, by its action
 *   within the element of an id, or by its list, its row, what it is in that row
 *   and, for a badge, its kind
 */

/** Whether `el` is in the page and in no hidden part of it, read without a layout. */
function isInSight(el) {
  return !!el && el.isConnected && !el.closest('.hidden');
}

/** Whether the person can see and use `el`. */
function isUsable(el) {
  return isInSight(el) && !el.disabled && el.getClientRects().length > 0;
}

/** Whether `el` can be seen but not used for now, as a button is while it works. */
function isWaiting(el) {
  return isInSight(el) && el.disabled === true;
}

/** Whether `el` is in the panel's dialog while it is open: it keeps its own focus. */
function inDialog(el) {
  return !!el?.closest?.('dialog[open]');
}

/** Whether `el` is in the panel's notice. */
function inNotice(el) {
  return !!el.closest?.('#panel-notice');
}

/** The rows of the list `spec` describes. */
function rowsOf(spec) {
  return [...(document.getElementById(spec.list)?.children ?? [])];
}

/** The name `el` is found again by, or null for a control no redraw replaces. */
function nameOf(el) {
  if (el.id) return { id: el.id };
  const part = el.dataset.action
    ? `[data-action="${el.dataset.action}"]`
    : ROW_PARTS.find((selector) => el.matches(selector));
  const spec = LISTS.find(({ list }) => el.closest(`#${list}`));
  if (!spec) {
    const within = el.closest('[id]')?.id;
    return part && within ? { within, part } : null;
  }
  const rows = rowsOf(spec);
  const index = rows.findIndex((row) => row.contains(el));
  if (index === -1) return null;
  const badge = BADGE_KINDS.find((selector) => el.matches(selector)) ?? '';
  return { list: spec.list, rowId: spec.idOf(rows[index]), index, part: part ?? spec.start, badge };
}

/** The control of that name now, or null where it is gone. */
function sameControl(name) {
  if (!name) return null;
  if ('id' in name) return document.getElementById(name.id);
  if ('within' in name)
    return document.getElementById(name.within)?.querySelector(name.part) ?? null;
  const spec = LISTS.find(({ list }) => list === name.list);
  const rows = rowsOf(spec);
  const row = name.rowId && rows.find((each) => spec.idOf(each) === name.rowId);
  if (!row) return null;
  // A badge whose kind changed is still the same badge.
  return row.querySelector(name.part + name.badge) ?? row.querySelector(name.part);
}

/** What stands where the row of a gone control stood. */
function inPlaceOf(name) {
  if (!name || !('list' in name)) return null;
  const spec = LISTS.find(({ list }) => list === name.list);
  const rows = rowsOf(spec);
  const row = rows[Math.min(name.index, rows.length - 1)];
  if (row) return row.querySelector(spec.start);
  return spec.whenEmpty ? document.getElementById(spec.whenEmpty) : null;
}

/** The row the project or recording `item` was opened from, by its start control. */
function openedFrom(item) {
  if (item === null) return null;
  for (const spec of LISTS.filter(({ opensItem }) => opensItem)) {
    const row = rowsOf(spec).find((each) => spec.idOf(each) === item);
    if (row) return { rowId: item, control: row.querySelector(spec.start) };
  }
  return null;
}

/**
 * Create the panel's focus keeper. Called once, when the panel starts.
 *
 * @param {Record<string, HTMLElement | null>} views the panel's views, by key
 * @returns {{
 *   show: (view: string, item?: string | null) => void,
 *   goTo: (control: HTMLElement | null | undefined, from?: Element | null) => void,
 *   goToStart: (view: string, from: Element | null) => void,
 *   fieldError: (field: HTMLElement, line: HTMLElement, message: string | null) => void,
 * }}
 */
export function createPanelFocus(views) {
  const trail = createViewTrail();
  let shownView = 'projects';
  trail.show(shownView, null, null);

  /**
   * The control that has or last had focus; null once the person clicked
   * beside every control. `lost` when focus is due back on it: it could not
   * hold focus, or the person went from it to the notice.
   * @type {{ el: HTMLElement, name: ControlName | null, lost: boolean } | null}
   */
  let held = null;

  /** Whether the person has been on a control, or clicked beside them, since the panel opened. */
  let begun = false;

  /** The control in sight the person pressed to switch the view, until it is switched. */
  let switchPressed = null;

  /** The person's move that came due under a dialog or behind another window. */
  let due = null;

  function hold(el) {
    begun = true;
    held = { el, name: nameOf(el), lost: false };
  }

  /** Whether focus is on nothing, or on a control that is gone or cannot be used. */
  function focusIsLost() {
    const active = document.activeElement;
    return !active || active === document.body || !isUsable(active);
  }

  /** The control that has or last had focus, as it is drawn now, or null where it cannot be used. */
  const heldNow = () => held && firstUsable(held.el, sameControl(held.name));

  /** Whether focus is the panel's to move: no dialog has it, and no other window. */
  const canMove = () => document.hasFocus() && !inDialog(document.activeElement);

  /** Make `move` now, or once the panel has focus back; a later move replaces it. */
  function whenAble(move) {
    if (canMove()) move();
    else due = move;
  }

  function startOf(view) {
    for (const selector of STARTS[view] ?? []) {
      const control = [...views[view].querySelectorAll(selector)].find(isUsable);
      if (control) return control;
    }
    return null;
  }

  function firstUsable(...controls) {
    return controls.find(isUsable) ?? null;
  }

  /** Put focus that was lost to a redraw back, or on what took the control's place. */
  function settle() {
    if (!held) return;
    const { el, name } = held;
    if (document.activeElement === el && isInSight(el) && !el.disabled) {
      // In place. Its row may have moved: that is where it is looked for next.
      hold(el);
      return;
    }
    if (!focusIsLost()) return;
    const again = el.isConnected ? el : sameControl(name);
    if (isWaiting(again)) {
      // It has focus again when it is done.
      held = { el: again, name, lost: true };
      return;
    }
    // Usable and never lost: the person took focus off it.
    if (again === el && isUsable(el) && !held.lost) return;
    if (!document.hasFocus()) {
      // Looked for again when the person is back.
      held.lost = true;
      return;
    }
    const target = firstUsable(again, inPlaceOf(name)) ?? startOf(shownView);
    // The person may have scrolled on since: what they look at stays in view.
    target?.focus({ preventScroll: true });
  }

  function show(view, item = null) {
    const step = trail.show(view, item, held?.name ?? null);
    shownView = view;
    const pressed = switchPressed;
    switchPressed = null;
    if (step.kind !== 'same') whenAble(() => land(view, step, pressed));
  }

  /** Put focus where `step` of the trail ends, in `view`; `pressed` is what switched it. */
  function land(view, step, pressed) {
    // Focus on a control still in sight is the person's, unless that control
    // is what they switched the view with.
    if (!focusIsLost() && document.activeElement !== pressed) return;
    let target = null;
    if (step.kind === 'back') {
      const { left } = step;
      const opened = openedFrom(step.item);
      const leftThatRow = !opened || (left && 'list' in left && left.rowId === opened.rowId);
      target = leftThatRow
        ? firstUsable(sameControl(left), opened?.control, inPlaceOf(left))
        : opened.control;
    }
    target = firstUsable(target) ?? startOf(view);
    target?.focus();
  }

  function goTo(control, from = null) {
    if (!isUsable(control)) return;
    const pressed = from && nameOf(from);
    whenAble(() => {
      if (!isUsable(control)) return;
      // A redraw may just have taken the control the person is on: it counts
      // as theirs, drawn again.
      const on = focusIsLost() ? heldNow() : document.activeElement;
      if (!on || on === from || on === sameControl(pressed)) control.focus();
      else settle();
    });
  }

  function goToStart(view, from) {
    goTo(startOf(view), from);
  }

  /**
   * The panel has focus back, from a dialog or from another window. The browser
   * gives it to the control that had it; what is left is a move that waited,
   * and a control that is gone or off.
   */
  function resume() {
    if (!canMove()) return;
    const move = due;
    due = null;
    move?.();
    settle();
  }

  function fieldError(field, line, message) {
    line.textContent = message ?? '';
    line.classList.toggle('hidden', message === null);
    if (message === null) {
      field.removeAttribute('aria-invalid');
      return;
    }
    field.setAttribute('aria-invalid', 'true');
    whenAble(() => field.focus());
  }

  document.addEventListener('focusin', (e) => {
    if (inDialog(e.target)) return;
    // The notice's Dismiss goes away when it is pressed: focus is due back on
    // the control the person came from.
    if (!begun || !inNotice(e.target)) hold(e.target);
    else if (held) held.lost = true;
  });
  document.addEventListener('pointerdown', (e) => {
    if (inDialog(e.target) || e.target.closest(TAKES_FOCUS)) return;
    // A press on the page's own scrollbar is no press beside the controls.
    const page = document.documentElement;
    if (e.clientX >= page.clientWidth || e.clientY >= page.clientHeight) return;
    const forget = () => {
      if (!focusIsLost()) return;
      begun = true;
      held = null;
    };
    forget();
    // And once the press has done its own, which may leave focus where it is.
    setTimeout(forget);
  });

  document.addEventListener(
    'click',
    (e) => {
      switchPressed = e.target.closest(STAYING_SWITCHES);
    },
    true,
  );

  // A key held down presses the control it went down on, once: focus moves
  // while it is down, and its repeats must not press the control focus went to.
  let pressedOn = null;
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      if (!e.repeat) pressedOn = e.target;
      else if (pressedOn !== e.target) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true,
  );

  window.addEventListener('focus', resume);
  // `close` does not bubble.
  document.addEventListener(
    'close',
    () => {
      resume();
      // A message at startup comes before the person is on any control.
      if (!begun) goTo(startOf(shownView));
    },
    true,
  );
  new MutationObserver(settle).observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['class', 'disabled'],
  });

  return {
    /** Tell which view is shown now, and the project or recording it shows. */
    show,
    /**
     * Move focus on to `control`, as part of what the person's press of `from`
     * did. Focus the person moved elsewhere meanwhile stays.
     */
    goTo,
    /** {@link goTo} the control `view` starts on; nothing once the person has left the view. */
    goToStart,
    /**
     * Show `message` on `line` as what is wrong with `field`, with focus in
     * the field; null takes the error away. The markup names the line in the
     * field's `aria-describedby`, so a screen reader reads it with the field.
     */
    fieldError,
  };
}
