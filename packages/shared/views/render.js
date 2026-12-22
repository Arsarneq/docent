/**
 * render.js — Shared View Rendering Functions
 *
 * Pure rendering functions extracted from the extension's panel.js: no DOM
 * manipulation, no platform API calls, no side-effects. Each takes data and
 * returns an HTML string, except `deleteProjectQuestionText`, which returns
 * plain text for a native confirm dialog.
 *
 * Both the Chrome extension and the Tauri desktop app import these
 * functions and insert the returned HTML into their own DOM.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */
// Governance declared in scripts/area-map.json (see its declared-governance entry): resolves and renders the committed step-history model (active-view resolution over logical_id/uuid versions and tombstones), so it is bound by the format's step-resolution rules; the per-platform schemas are authoritative for field semantics.

import { oneLine } from './dialogs.js';
import { resolveActiveSteps } from '../lib/session.js';

// ─── Utilities ────────────────────────────────────────────────────────────────

/**
 * Escape special HTML characters to prevent XSS when inserting
 * user-provided text into the DOM via innerHTML.
 *
 * @param {string} str — raw string
 * @returns {string} HTML-safe string
 */
export function escapeHtml(str = '') {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * The question that confirms deleting a project. A deletion here is local: a
 * sync server that holds the project keeps it, and a later sync adds back the
 * server's copy (sync-protocol SP-13).
 *
 * The result is plain text for a native confirm dialog, which shows text as
 * given, so the name is not escaped (unlike {@link escapeHtml}'s output).
 *
 * @param {string} name — the project's name, as the person gave it
 * @returns {string} plain text, not HTML
 */
export function deleteProjectQuestionText(name) {
  return (
    `Delete project "${oneLine(name)}" from this device? If a sync server holds it, a later sync ` +
    "adds back the server's copy, and changes here not yet synced are lost. Otherwise " +
    'this cannot be undone.'
  );
}

/**
 * Return a human-readable description of a single captured action.
 *
 * @param {Object} action — an action object from a step's actions array
 * @returns {string} HTML-safe description string
 */
export function describeAction(action) {
  switch (action.type) {
    case 'navigate':
      return escapeHtml(action.url);
    case 'click':
      return escapeHtml(action.element?.text || action.element?.selector || '');
    case 'right_click':
      return `right-click ${escapeHtml(action.element?.text || action.element?.selector || '')}`;
    case 'type':
      return `${escapeHtml(action.element?.selector || '')} → "${escapeHtml(action.value || '')}"`;
    case 'select':
      return `${escapeHtml(action.element?.selector || '')} → "${escapeHtml(action.value || '')}"`;
    case 'key':
      return `${escapeHtml(action.key)}${action.modifiers?.ctrl ? ' (Ctrl)' : ''}${action.modifiers?.shift ? ' (Shift)' : ''} on ${escapeHtml(action.element?.selector || '')}`;
    case 'focus':
      return `focus ${escapeHtml(action.element?.selector || '')}`;
    case 'file_upload':
      return `${escapeHtml(action.element?.selector || '')} → ${(action.files ?? []).map((f) => escapeHtml(f.name)).join(', ')}`;
    case 'drag_start':
      return `drag ${escapeHtml(action.element?.text || action.element?.selector || '')}`;
    case 'drop':
      return `drop onto ${escapeHtml(action.element?.text || action.element?.selector || '')}`;
    case 'paste':
      return `paste into ${escapeHtml(action.element?.selector || '')}`;
    case 'scroll':
      return `scroll ${action.delta_y > 0 ? '↓' : '↑'} ${Math.abs(action.delta_y)}px`;
    case 'context_switch':
      return `switch to tab: ${escapeHtml(action.title || action.source || '')}`;
    case 'context_open':
      return `new tab opened${action.source ? ': ' + escapeHtml(action.source) : ''}`;
    case 'context_close':
      return `tab closed`;
    case 'file_dialog':
      return `${escapeHtml(action.dialog_type || 'file')} dialog → ${escapeHtml(action.file_path || '')}`;
    default:
      return '';
  }
}

// ─── SVG Icons ────────────────────────────────────────────────────────────────

const SVG_DELETE = `<svg viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <path d="M3 5h14M8 5V3h4v2M6 5l1 11h6l1-11" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

const SVG_EDIT = `<svg viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <path d="M13.5 3.5a2.121 2.121 0 0 1 3 3L7 16l-4 1 1-4 9.5-9.5z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>
</svg>`;

const SVG_HISTORY = `<svg viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <circle cx="10" cy="10" r="7.5" stroke="currentColor" stroke-width="1.6"/>
  <path d="M10 6v4l2.5 2.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

// ─── Rendering Functions ──────────────────────────────────────────────────────

/**
 * Render the project list as HTML.
 *
 * Returns an array of HTML strings, one per project. The caller is
 * responsible for inserting them into the DOM and wiring up event
 * listeners on the `[data-action]` buttons.
 *
 * Each `<li>` contains:
 *   - `[data-action="open"]`   — open the project
 *   - `[data-action="delete"]` — delete the project
 *
 * @param {Array<{name: string, recording_count: number, project_id: string}>} projects
 * @returns {string[]} array of `<li>` HTML strings
 */
export function renderProjectList(projects) {
  return projects.map(
    (p) => `
    <li class="card-item" data-project-id="${escapeHtml(p.project_id)}">
      <div class="card-item-main">
        <span class="card-item-name">${escapeHtml(p.name)}</span>
        <span class="card-item-meta">${p.recording_count} recording${p.recording_count !== 1 ? 's' : ''}</span>
      </div>
      <div class="card-item-actions">
        <button class="btn btn--ghost btn--sm" data-action="open">Open</button>
        <button class="btn btn--ghost btn--sm btn--danger" data-action="delete" title="Delete" aria-label="Delete">
          ${SVG_DELETE}
        </button>
      </div>
    </li>
  `,
  );
}

/**
 * Render the recording list for a project as HTML.
 *
 * Returns an array of HTML strings, one per recording. The caller
 * wires up event listeners on `[data-action]` buttons.
 *
 * Each `<li>` contains:
 *   - `[data-action="open"]`   — open the recording
 *   - `[data-action="delete"]` — delete the recording
 *
 * @param {Array<{name: string, recording_id: string, steps?: Array}>} recordings
 * @returns {string[]} array of `<li>` HTML strings
 */
export function renderRecordingList(recordings) {
  return recordings.map((r) => {
    // Canonical resolver takes a recording; guard the optional steps array so a
    // stepless recording resolves to an empty active view rather than throwing.
    const activeSteps = resolveActiveSteps(r.steps ? r : { steps: [] });
    const count = activeSteps.length;

    return `
      <li class="card-item" data-recording-id="${escapeHtml(r.recording_id)}">
        <div class="card-item-main">
          <span class="card-item-name">${escapeHtml(r.name)}</span>
          <span class="card-item-meta">${count} step${count !== 1 ? 's' : ''}<span class="card-item-captured"></span></span>
        </div>
        <div class="card-item-actions">
          <button class="btn btn--ghost btn--sm" data-action="open">Open</button>
          <button class="btn btn--ghost btn--sm btn--danger" data-action="delete" title="Delete" aria-label="Delete">
            ${SVG_DELETE}
          </button>
        </div>
      </li>
    `;
  });
}

/**
 * Render the step list for a recording as HTML.
 *
 * Returns an array of HTML strings, one per step. Each `<li>` is
 * draggable and contains action buttons the caller wires up:
 *   - `.step-narration` (click, Enter or Space) — view step detail;
 *     Alt+Up and Alt+Down move the step (see `stepKeyAction`)
 *   - `[data-action="edit"]`    — re-record
 *   - `[data-action="history"]` — view history
 *   - `[data-action="delete"]`  — delete step
 *
 * @param {Array<{logical_id: string, narration?: string, step_type?: string, expect?: string, step_number?: number, actions?: Array}>} steps
 * @returns {string[]} array of `<li>` HTML strings
 */
export function renderStepList(steps) {
  return steps.map((step, index) => {
    let label;
    if (step.narration) {
      label = escapeHtml(step.narration);
    } else if (step.step_type) {
      label = escapeHtml(step.step_type) + (step.expect ? ` (${escapeHtml(step.expect)})` : '');
    } else {
      label = `Step ${index + 1}`;
    }
    return `
    <li class="step-item" data-logical="${escapeHtml(step.logical_id)}" draggable="true">
      <span class="step-number">${index + 1}</span>
      <span class="step-narration step-narration--link" role="button" tabindex="0" title="View actions. Alt+Up or Alt+Down moves the step.">${label}</span>
      <div class="step-actions">
        <button class="btn btn--ghost btn--sm" data-action="edit" title="Re-record" aria-label="Re-record">
          ${SVG_EDIT}
        </button>
        <button class="btn btn--ghost btn--sm" data-action="history" title="History" aria-label="History">
          ${SVG_HISTORY}
        </button>
        <button class="btn btn--ghost btn--sm btn--danger" data-action="delete" title="Delete" aria-label="Delete">
          ${SVG_DELETE}
        </button>
      </div>
    </li>
  `;
  });
}

/**
 * What a key press on a step's text asks for: `'open'` (Enter or Space, the
 * way a click does), `'up'` or `'down'` (Alt with the arrow key, the way a
 * drag moves the step), or `null` for any other key.
 *
 * @param {{key: string, altKey?: boolean, ctrlKey?: boolean, shiftKey?: boolean, metaKey?: boolean}} event
 * @returns {'open'|'up'|'down'|null}
 */
export function stepKeyAction(event) {
  const { key, altKey = false, ctrlKey = false, shiftKey = false, metaKey = false } = event;
  if (ctrlKey || shiftKey || metaKey) return null;
  if (altKey) {
    if (key === 'ArrowUp') return 'up';
    if (key === 'ArrowDown') return 'down';
    return null;
  }
  return key === 'Enter' || key === ' ' ? 'open' : null;
}

/**
 * The order of step ids after the step `logicalId` moves one place `up` or
 * `down`, or `null` when it is not in the list or is already at that end.
 *
 * @param {string[]} ids — the current order
 * @param {string} logicalId
 * @param {'up'|'down'} direction
 * @returns {string[]|null}
 */
export function movedOrder(ids, logicalId, direction) {
  const from = ids.indexOf(logicalId);
  const to = direction === 'up' ? from - 1 : from + 1;
  if (from === -1 || to < 0 || to >= ids.length) return null;
  const next = [...ids];
  [next[from], next[to]] = [next[to], next[from]];
  return next;
}

/**
 * What the status region says after a step moved to `place` of `total`.
 *
 * @param {number} from — the step's place before, counted from 1
 * @param {number} place — its place now
 * @param {number} total
 * @returns {string}
 */
export function movedStatusText(from, place, total) {
  return `Step ${from} moved to place ${place} of ${total}`;
}

/**
 * Render the step detail view (list of actions within a step) as HTML.
 *
 * Returns an array of HTML strings, one per action. If the step has
 * no actions, returns a single empty-state `<li>`.
 *
 * Each row is numbered by its place in the step: the first action given is
 * number `firstNumber`, so a list built a row at a time passes the row's own
 * place.
 *
 * @param {Array<{type: string, [key: string]: any}>} actions — the step's actions array
 * @param {number} [firstNumber=1] — the number of the first action given
 * @returns {string[]} array of `<li>` HTML strings
 */
export function renderStepDetail(actions, firstNumber = 1) {
  if (!actions?.length) {
    return ['<li class="step-detail-empty">No actions recorded.</li>'];
  }

  return actions.map(
    (action, i) => `
    <li class="step-detail-item">
      <span class="step-detail-index">${firstNumber + i}</span>
      <span class="step-detail-type">${escapeHtml(action.type)}</span>
      <span class="step-detail-desc">${describeAction(action)}</span>
    </li>
  `,
  );
}
