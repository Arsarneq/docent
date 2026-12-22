/**
 * adapter-tauri.js — Tauri Desktop Platform Adapter
 *
 * Implements the PlatformAdapter interface (see shared/views/adapter.js)
 * using Tauri v2 APIs via the `tauri-bridge.js` seam: `invoke` for
 * commands and `listen` for events (the bridge reaches them through an ESM
 * import of `@tauri-apps/api`, since the app ships with `withGlobalTauri: false`),
 * plus filesystem persistence via Tauri commands.
 *
 * What this platform's panel does with the facilities the typedef declares:
 * it keeps the dispatch settings, the sync settings, the theme, and the
 * default step-context mode in its own in-memory session model and persists
 * them through its own session save. The one seam route it takes for a setting
 * is the sync-settings save (`saveSyncSettings`), whose values it mirrors back
 * into that model afterwards. That mirror-back is load-bearing: the panel's
 * next whole-blob save replaces an unmirrored seam write with the copy it was
 * already holding. What the mirror-back writes when the sync server URL is
 * cleared, and why, is the paragraph above application-shell DSH-2. The
 * requirement itself — that a desktop caller
 * taking the seam route mirrors what it saved — belongs to the typedef's header
 * (shared/views/adapter.js), where the seam declares it.
 *
 * It starts and stops capture by `invoke` instead — directly through the
 * bridge, and through this file's `stopWithCompleteness` where a commit
 * flushes first or the panel leaves the recording — under the direct-invoke closure the application shell states
 * (application-shell DSH-1); so the reorder-state reset in this file's `send`
 * arm runs for a caller that takes the seam route to capture start, and the
 * shipped panel loses nothing by taking the direct one, because both reorder
 * collections bound themselves (a resolver is deleted as its wait settles, and
 * a parked sentinel is evicted on the wait window below). It reaches the pending
 * list through the platform-specific members this file adds beside the declared
 * set: `onPendingCountChange` and `onActionEvent` when the list changes as
 * capture arrives, `getPendingActions` for the count and the actions a commit collects,
 * `clearPendingActions` when the user clears the step, once a step has been
 * committed, and when a re-record is cancelled, `openPendingActions` when a
 * recording is created or opened, `setPendingActionsAside` and
 * `takePendingActionsBack` around a re-record, `getPendingActionCounts` for the
 * recordings that hold any, and `keepPendingActionsOf` when recordings are
 * deleted.
 *
 * Which declared members the shipped panel reaches, and what for:
 * `loadSchema` for the composed schema behind an export's format stamp, a
 * dispatch payload, the sync cycle, and the import check's own stamp; `loadValidator` for the generated
 * import validator it checks an incoming file against, and each payload a sync
 * pull brings in; `loadReadingGuidance` for the prose a dispatch payload
 * carries; `hasNativeFileDialog`
 * to choose the native export/import flow over the browser one; and
 * `saveSyncSettings` for the sync-settings save, whose values it mirrors back
 * per the typedef's caller model. Every other member the typedef declares is
 * implemented here for the seam, which is what the adapter contract asks of
 * each concrete adapter (shared-core SC-3), and stays reachable for a future
 * desktop caller.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */
// Governance declared in scripts/area-map.json (see its declared-governance entry): the actions this adapter collects and redacts become .docent.json data; the per-platform schemas are authoritative for field semantics.

import { validateEndpointUrl as _validateEndpointUrl } from '../shared/dispatch-core.js';
import { setHttpTransport } from '../shared/lib/http-transport.js';
import { isSensitiveField, SENSITIVE_MASK } from '../shared/lib/field-sensitivity.js';
import { invoke, listen } from './tauri-bridge.js';
import { loadErrorText } from './persistence.js';

// ─── Native HTTP transport ──────────────────────────────────────────────
// The desktop issues sync / dispatch / connection-test requests through the
// native `sync_http_request` command (Rust) instead of the webview's `fetch`,
// which would be CORS-blocked against a non-CORS server (the reference server,
// any correctly-scoped adopter backend). Binding it here — once, at module load,
// before the panel runs any sync — routes the shared HTTP code through Rust on
// this platform while the extension keeps using `globalThis.fetch`
// (host-permission-backed).

/** Normalize the shared callers' header object into a plain `Record<string,string>`. */
function _headersToRecord(headers) {
  if (!headers) return {};
  if (typeof headers.forEach === 'function' && typeof headers.get === 'function') {
    // A Headers instance (the shared code passes plain objects, but be safe).
    const record = {};
    headers.forEach((value, key) => {
      record[key] = value;
    });
    return record;
  }
  return { ...headers };
}

/**
 * `fetch`-shaped transport backed by the native `sync_http_request` command.
 * Returns the strict response subset the shared HTTP code uses
 * (`ok`/`status`/`headers.get`/`json`/`text`). The webview `signal` is not
 * plumbed through `invoke`; the native command enforces its own timeout. A
 * request that cannot be sent rejects with an Error carrying the native reason.
 *
 * @param {string} url
 * @param {{method?: string, headers?: object, body?: string|null}} [options]
 * @returns {Promise<object>} a `fetch`-shaped response
 */
async function tauriRequest(url, options = {}) {
  const { method = 'GET', headers = {}, body = null } = options;
  let result;
  try {
    result = await invoke('sync_http_request', {
      method,
      url,
      headers: _headersToRecord(headers),
      body: body ?? null,
    });
  } catch (err) {
    // The native command rejects with its reason as a plain string; the seam's
    // callers read a rejection as an Error, as `fetch`'s (dispatch DI-12).
    throw err instanceof Error ? err : new Error(String(err), { cause: err });
  }
  const headerMap = result?.headers ?? {};
  const status = result?.status ?? 0;
  const bodyText = result?.body ?? '';
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headerMap[String(name).toLowerCase()] ?? null },
    json: async () => JSON.parse(bodyText),
    text: async () => bodyText,
  };
}

setHttpTransport(tauriRequest);

// ─── In-memory pending actions ────────────────────────────────────────────────
// Unlike the Chrome extension (which uses chrome.storage.local for
// pendingActions), the desktop app tracks pending actions in JS memory.
// The Rust backend streams capture:action events; we count them here.

let _pendingActions = [];

// Captured actions stay with the recording they were captured in until the
// person commits or clears them. The list above is the open recording's; these
// are the other recordings' (recording id → actions), and the open recording's
// own while a step of it is re-recorded.
let _pendingRecordingId = null;
const _waitingActions = new Map();
let _actionsAside = [];

const _pendingCountCallbacks = [];

function _notifyPendingCount() {
  const count = _pendingActions.length;
  for (const cb of _pendingCountCallbacks) {
    try {
      cb(count);
    } catch {
      /* ignore */
    }
  }
}

// ─── Ordered Insertion ────────────────────────────────────────────────────────
// The frontend half of ordered insertion (desktop capture-principles DCP-2),
// which owns the guarantee and its bounds. What lives here is the mechanism:
// every event is delivered immediately and spliced into the pending list by its
// sequence_id, searching from the end because events mostly arrive in order.

// The waiter bookkeeping behind the step-commit flush barrier (docent#298;
// DCP-2 states the guarantee and what the sentinel is): `_barrierResolvers`
// holds the waiter for an in-flight commit keyed by
// barrier id; a sentinel that arrives before its waiter is registered is parked
// in `_seenBarriers`. Every `stop_capture` now runs the barrier (the flush is
// fused into stop), so a non-commit stop (re-record/cancel) emits a sentinel no
// one waits for — a parked sentinel is therefore evicted after the wait window
// so `_seenBarriers` cannot grow across a session.
const _BARRIER_SENTINEL_TIMEOUT_MS = 5000;
// The live wait bound. Separate from the constant only so tests can shrink it
// (via _testOnly.setBarrierWaitTimeout) and pin the timeout arm deterministically.
let _barrierWaitTimeoutMs = _BARRIER_SENTINEL_TIMEOUT_MS;
const _barrierResolvers = new Map();
const _seenBarriers = new Set();

// Seam parity only: the shipped panel invokes `start_capture` directly and never
// reaches this reset; it runs in `send`'s RECORDING_START arm so a caller taking
// the seam route starts from the same reorder state as the direct one.
function _resetReorderState() {
  _barrierResolvers.clear();
  _seenBarriers.clear();
}

// Sensitive-data redaction at the desktop storage chokepoint. The Rust
// capture layer masks passwords (native UIA `IsPassword` signal); this catches
// the rest with the SHARED field-sensitivity rule, `isSensitiveField`, which
// judges each element description of the action on its own (the action's
// element and a `drop`'s dragged element) before the action enters the pending
// list, and so the stored and exported recording. `isSensitiveField` also
// matches the password element_type, so this is also where the desktop
// `redacted` marker is set, keeping the marker single-sourced with the
// extension. Mutates in place.
//
// The work is split with the native layer, which alone reads the
// accessibility tree. It writes an element that is editable, sits inside an
// editable element or holds one without its name (session format, Entered
// text; desktop capture-principles DCP-11 and DCP-15), and hands over two
// fields of the action stream on each description:
// `_raw_name`, the element's own name where it withheld it, and `_name_free`,
// the element's `selector` and `tree_path` value with no name but its window's
// title. Here the field is judged by the name the provider reports (`_raw_name`
// where there is one), so a field the native layer wrote without its name is
// still told by it. A sensitive element is stored with no `name`, no `text`,
// no `role_name` locator and the paths of `_name_free`: its own name and the
// names of the elements around it are no part of what is stored. Both fields
// are deleted from every description, sensitive or not, so neither is ever
// stored. The identity locators that hold no name (`automation_id`,
// `class_name`) and a label that is an element of its own (`labeled_by`) stay.
//
// The name the provider reports is kept beside the description, never on it,
// for the one question of whether two descriptions are one field
// (`_sameField`).
const _reportedNames = new WeakMap();

// A key that enters text may have gone to the field typed into before a
// program moved the focus unreported; the native layer writes it on the field
// focused now and hands over a third field of the action stream, `_moved_from`,
// the facts each such field's sensitivity is judged by (desktop
// capture-principles DCP-11, DCP-16). Where any of them is sensitive the key,
// or a typed value, is masked on the element it names, whatever that element is. The field is deleted from every description, so it is never stored.
const _movedFromSensitive = new WeakSet();

function _redactElement(el) {
  if (!el || typeof el !== 'object') return false;
  const { _raw_name: rawName, _name_free: nameFree, _moved_from: movedFrom } = el;
  delete el._raw_name;
  delete el._name_free;
  delete el._moved_from;
  if (Array.isArray(movedFrom) && movedFrom.some((facts) => isSensitiveField(facts))) {
    _movedFromSensitive.add(el);
  }
  _reportedNames.set(el, typeof rawName === 'string' ? rawName : (el.name ?? null));
  if (el.redacted) return false;
  const judged = typeof rawName === 'string' ? { ...el, name: rawName } : el;
  if (!isSensitiveField(judged)) return false;
  el.name = null;
  // The length of a masked text is no part of the file.
  delete el.text_truncated;
  delete el.text_original_length;
  el.text = null;
  el.redacted = true;
  if (Array.isArray(el.locators)) {
    el.locators = el.locators.filter((l) => l?.strategy !== 'role_name');
  }
  if (nameFree && typeof nameFree === 'object' && typeof nameFree.selector === 'string') {
    el.selector = nameFree.selector;
    if (Array.isArray(el.locators)) {
      el.locators = el.locators.flatMap((l) => {
        if (l?.strategy !== 'tree_path') return [l];
        return typeof nameFree.tree_path === 'string' ? [{ ...l, value: nameFree.tree_path }] : [];
      });
    }
  }
  return true;
}

function _redactSensitive(action) {
  if (!action || typeof action !== 'object') return action;
  const redacted = _redactElement(action.element);
  // A value typed in a field whose facts before were a sensitive field's is
  // masked as a key there is (see _movedFromSensitive).
  if ((redacted || _movedFromSensitive.has(action.element)) && typeof action.value === 'string') {
    action.value = SENSITIVE_MASK;
  }
  _redactElement(action.source_element);
  return action;
}

// A `key` action names the character it carries, which the masking above does
// not reach. On a sensitive field a key that enters text is therefore recorded
// as what it is there — typing into the field — in the one shape that typing
// has: the field's masked `type`. Keys that enter no character (Enter, Tab,
// Backspace, the arrows, every key with a name of its own) and shortcuts
// (Meta, Ctrl without Alt or AltGr, Alt without Ctrl or AltGr: see
// _keyEntersText) stay keys.
// The test is closed on the keys that stay keys, so every other name counts
// as text and is masked: a character, `Space`, `Dead`, `Unidentified`, and
// `Process`, the key an input method took, which stands for a typing key. The native layer's password rule
// keeps the same list (NON_TEXT_KEY_NAMES in src-tauri/src/capture/worker_pool.rs).
// A key written `Unidentified` because an input method was on does not say
// by its name what it is; the native layer, which knows the key, marks the
// one that enters no character (`key_enters_no_text`, internal to this
// stream and dropped in _insertOrdered), and that key stays a key.
const _NON_TEXT_KEY_NAMES = new Set([
  'Alt',
  'Backspace',
  'Tab',
  'Enter',
  'Pause',
  'CapsLock',
  'Escape',
  'PageUp',
  'PageDown',
  'End',
  'Home',
  'ArrowLeft',
  'ArrowUp',
  'ArrowRight',
  'ArrowDown',
  'PrintScreen',
  'Insert',
  'Delete',
  'Meta',
  'NumLock',
  'ScrollLock',
  'Cancel',
  'Clear',
  'JunjaMode',
  'FinalMode',
  'Convert',
  'NonConvert',
  'Accept',
  'ModeChange',
  'Select',
  'Print',
  'Execute',
  'Help',
  'ContextMenu',
  'Standby',
  'BrowserBack',
  'BrowserForward',
  'BrowserRefresh',
  'BrowserStop',
  'BrowserSearch',
  'BrowserFavorites',
  'BrowserHome',
  'AudioVolumeMute',
  'AudioVolumeDown',
  'AudioVolumeUp',
  'MediaTrackNext',
  'MediaTrackPrevious',
  'MediaStop',
  'MediaPlayPause',
  'LaunchMail',
  'LaunchMediaPlayer',
  'LaunchApplication1',
  'LaunchApplication2',
  'Attn',
  'CrSel',
  'ExSel',
  'EraseEof',
  'Play',
  'ZoomToggle',
  'HangulMode',
  'HanjaMode',
  'KanaMode',
  'KanjiMode',
  'Alphanumeric',
  'Katakana',
  'Hiragana',
  'Hankaku',
  'Zenkaku',
  'Romaji',
]);

// The control types that take no typed text: a key pressed on one presses,
// toggles or opens it, whatever its name says. The native layer's typing rule
// keeps the same list (NON_TEXT_CONTROL_TAGS in
// src-tauri/src/capture/worker_pool.rs).
const _NON_TEXT_CONTROL_TAGS = new Set([
  'Button',
  'CheckBox',
  'Hyperlink',
  'MenuItem',
  'RadioButton',
  'SplitButton',
  'TabItem',
]);

// The shortcut modifiers are Meta, Ctrl held without Alt or AltGr, and Alt
// held without Ctrl or AltGr: AltGr, and Ctrl and Alt held together, enter
// characters of the layout. `ctrl` and `alt` state only a Ctrl and an Alt the
// person held beside AltGr (`alt_graph`), so a character entered with AltGr
// and a held Ctrl or Alt is no shortcut (docent#825). The native layer's
// typing rule reads the same verdict from the keys as Windows holds them,
// AltGr counted as Ctrl and Alt together.
function _keyEntersText(action, entersNoText = false) {
  if (entersNoText) return false;
  const { ctrl = false, alt = false, meta = false, alt_graph = false } = action.modifiers || {};
  const key = action.key;
  if (typeof key !== 'string' || key === '') return false;
  // Alt held with keys of the numeric keypad enters the character with that
  // code, so each such key is text, though Alt makes a shortcut of every
  // other key. A keypad key is told by its name (NumLock on, or a key sent
  // with no physical key) or by its physical key (NumLock off, where it is
  // named as a navigation key).
  if (
    alt &&
    !ctrl &&
    !meta &&
    !alt_graph &&
    (/^Numpad\d$/.test(key) || /^Numpad\d$/.test(action.code ?? ''))
  ) {
    return true;
  }
  if (meta || (!alt_graph && ctrl !== alt)) return false;
  return !_NON_TEXT_KEY_NAMES.has(key) && !/^F\d+$/.test(key);
}

// The element's path under its window's root, from its `tree_path` locator
// (which starts at the root) with the root's own segment left out: the root
// holds the window's title, and a title changes while the element stays (an
// editor's unsaved mark). Null where the element carries no such path.
function _placeInWindow(element) {
  const path = element.locators?.find((l) => l?.strategy === 'tree_path')?.value;
  if (typeof path !== 'string') return null;
  const cut = path.indexOf(' > ');
  return cut === -1 ? '' : path.slice(cut + 3);
}

// Whether two descriptions read in one window are of the same element. Two
// whose providers report another name or another automation id are two
// elements: sibling fields of one control type share their place and their
// selector (desktop capture-principles DCP-9, one field or two). Past that: by
// their place under the window where both carry one, by selector otherwise.
function _sameField(a, b) {
  if ((a.id ?? null) !== (b.id ?? null)) return false;
  if ((_reportedNames.get(a) ?? null) !== (_reportedNames.get(b) ?? null)) return false;
  const placeA = _placeInWindow(a);
  const placeB = _placeInWindow(b);
  if (placeA !== null && placeB !== null) return placeA === placeB;
  return a.selector === b.selector;
}

function _isMaskedTypeOn(action, element, contextId) {
  return (
    !!action &&
    action.type === 'type' &&
    action.value === SENSITIVE_MASK &&
    action.context_id === contextId &&
    !!action.element &&
    typeof element.selector === 'string' &&
    element.selector !== '' &&
    _sameField(action.element, element)
  );
}

/** The masked `type` a text-entering key on a sensitive field is recorded as. */
function _maskedTypeFromKey(action) {
  const {
    key: _key,
    modifiers: _modifiers,
    repeat: _repeat,
    code: _code,
    input_method_open: _inputMethodOpen,
    input_method_conversion_mode: _inputMethodConversionMode,
    held_keys: _heldKeys,
    ...rest
  } = action;
  return { ...rest, type: 'type', value: SENSITIVE_MASK, _typedKey: true };
}

// Typing into a sensitive field is one masked `type`: a key recorded as a
// masked `type` that sits right behind the field's masked `type`, or right
// ahead of the one its value change produced, is already recorded by it. This
// runs when a step's actions are complete and in order, so an action still on
// its way from another worker (a click between two typing runs) is in its
// place before neighbours are judged.
function _joinTypedKeys() {
  const before = _pendingActions.length;
  // A run of typed keys is one masked `type`: each joins the one behind it.
  const runs = [];
  for (const action of _pendingActions) {
    const last = runs[runs.length - 1];
    if (action._typedKey && _isMaskedTypeOn(last, action.element, action.context_id)) continue;
    runs.push(action);
  }
  // What is left of a run joins the masked `type` its value change produced.
  _pendingActions = runs.filter(
    (action, i) =>
      !(action._typedKey && _isMaskedTypeOn(runs[i + 1], action.element, action.context_id)),
  );
  for (const action of _pendingActions) delete action._typedKey;
  if (_pendingActions.length !== before) _notifyPendingCount();
}

function _insertOrdered(action) {
  const seqId = action.sequence_id;

  // Strip sequence_id before adding to pending actions, and with it the
  // key-downs the held keys are down by and the mark of an unnamed key that
  // enters no text: all three are internal to this stream.
  const {
    sequence_id: _seq,
    held_presses: heldPresses,
    key_enters_no_text: entersNoText,
    ...received
  } = action;
  _redactSensitive(received);
  const typedOnSensitiveField =
    received.type === 'key' &&
    !!received.element &&
    ((received.element.redacted === true &&
      // A key whose element could not be described carries the window's title
      // as its name; a title is no field name, so it decides nothing here.
      !(received.element.tag === 'Unknown' && received.element.selector === '') &&
      !_NON_TEXT_CONTROL_TAGS.has(received.element.tag)) ||
      // A key that may have gone to a sensitive field before an unreported
      // focus move: what the element focused now takes plays no part.
      _movedFromSensitive.has(received.element)) &&
    _keyEntersText(received, entersNoText === true);
  const cleanAction = typedOnSensitiveField ? _maskedTypeFromKey(received) : received;
  // Which of the keys that were down are held keys of the recording is known
  // only when the step's actions are complete (see _nameHeldKeys). Until then
  // the names are kept aside: one of them can be a character typed into a
  // field, which no action may name.
  if (Array.isArray(cleanAction.held_keys)) {
    if (Array.isArray(heldPresses) && heldPresses.length > 0) {
      cleanAction._held = cleanAction.held_keys.map((key, i) => ({ key, press: heldPresses[i] }));
    }
    cleanAction.held_keys = [];
  }

  if (seqId == null) {
    // No sequence_id — append to end
    _pendingActions.push(cleanAction);
  } else {
    // Find the correct insertion position by sequence_id.
    // Events mostly arrive in order, so searching from the end is fast.
    // We store the sequence_id temporarily on the action for sorting,
    // then strip it.
    cleanAction._seq = seqId;
    let insertIdx = _pendingActions.length;
    while (insertIdx > 0 && (_pendingActions[insertIdx - 1]._seq || 0) > seqId) {
      insertIdx--;
    }
    _pendingActions.splice(insertIdx, 0, cleanAction);
  }

  _notifyPendingCount();
  for (const cb of _actionEventCallbacks) {
    try {
      cb(cleanAction);
    } catch {
      /* ignore */
    }
  }
}

// ─── Completeness Guarantee ───────────────────────────────────────────────────
// The frontend half of the step-commit flush barrier (docent#298; desktop
// capture-principles DCP-2 states the guarantee, and the capture pipeline's
// commit flush barrier section why the wait is on the stream rather than on
// the command). What lives here: wait for the
// `barrier_complete` sentinel the backend emits last on the capture:action
// stream, then strip the internal _seq fields from all pending actions.

/** Resolve (or park) the delivery sentinel for a completed barrier. */
function _resolveBarrier(barrierId) {
  const resolve = _barrierResolvers.get(barrierId);
  if (resolve) {
    _barrierResolvers.delete(barrierId);
    resolve();
  } else {
    // Arrived before the waiter registered — remember it, but evict after the
    // wait window: a non-commit stop's sentinel has no waiter, so this bounds
    // `_seenBarriers` instead of letting it accumulate across a session. The
    // eviction is pure cleanup, so it must never hold the process/event loop
    // open (unref where supported — a no-op with the browser's numeric handle).
    _seenBarriers.add(barrierId);
    const evict = setTimeout(() => _seenBarriers.delete(barrierId), _barrierWaitTimeoutMs);
    if (typeof evict?.unref === 'function') evict.unref();
  }
}

/**
 * Wait for the `barrier_complete` sentinel for `barrierId` to arrive on the
 * capture:action stream. Bounded so a lost sentinel can never hang a commit —
 * and truthful about it: resolves `'sentinel'` when the sentinel arrived and
 * `'timeout'` when the bound expired without it, so the caller can surface an
 * expiry instead of finalizing as if delivery had been confirmed.
 */
function _waitForBarrierSentinel(barrierId, timeoutMs = _barrierWaitTimeoutMs) {
  return new Promise((resolve) => {
    if (_seenBarriers.delete(barrierId)) {
      resolve('sentinel');
      return;
    }
    let settled = false;
    let bound = null;
    const done = (outcome) => {
      if (settled) return;
      settled = true;
      // The bound is no longer needed once the wait has ended.
      clearTimeout(bound);
      _barrierResolvers.delete(barrierId);
      resolve(outcome);
    };
    _barrierResolvers.set(barrierId, () => done('sentinel'));
    bound = setTimeout(() => done('timeout'), timeoutMs);
  });
}

// Wait for a barrier `report`'s delivery sentinel (if the barrier engaged), then
// strip the internal _seq fields from the collected actions. Shared by the
// stop-path flush and the panel's step commit when capture is already stopped.
// A falsy or zero `barrier_id` means nothing was flushed — no active capture, or an unsupported platform — so we
// just normalise what is already pending.
async function _completeBarrier(report) {
  if (!report || !report.barrier_id) {
    _stripSeqFields();
    return;
  }

  if (report.wedged_workers > 0) {
    console.warn(
      `[Docent] Commit barrier: ${report.wedged_workers} worker(s) did not flush in time; their buffered actions were rescued.`,
    );
  }

  // Truthful completion: the backend reports how the barrier completed. A
  // `fallback_drained` report means the in-order path could not finish within
  // its bound, so the held actions were recovered by draining the pool
  // directly — completeness holds, strict marker ordering does not (sequence
  // ids still splice recovered actions into place where present). An absent
  // field (an older report shape) reads as marker-ordered.
  if (report.completion === 'fallback_drained') {
    console.warn(
      '[Docent] Commit barrier: the in-order flush could not complete; buffered actions were recovered by fallback drain.',
    );
  }

  const outcome = await _waitForBarrierSentinel(report.barrier_id);
  if (outcome === 'timeout') {
    console.warn(
      `[Docent] Commit barrier: delivery sentinel for barrier ${report.barrier_id} did not arrive within ${_barrierWaitTimeoutMs}ms; committing the actions delivered so far.`,
    );
  }
  _stripSeqFields();
}

// Stop capture AND run the in-order commit flush barrier atomically in the
// backend (docent#298): `stop_capture` drains behind this step's events and
// returns the barrier report this waits on, per DCP-2. This is the completeness
// path for a commit while recording, and for leaving the recording view, so
// what the stop drains is in the recording it was captured in, or is discarded
// with the re-record it belongs to.
async function stopWithCompleteness() {
  await _completeBarrier(await invoke('stop_capture'));
}

// The completeness path for a commit while capture is NOT active (a commit
// while recording flushes through stopWithCompleteness instead). With no
// active capture nothing is in flight, so `commit_barrier` reports the
// `barrier_id: 0` no-op and this just collects what is already pending.
async function commitWithCompleteness() {
  await _completeBarrier(await invoke('commit_barrier'));
}

// An action's `held_keys` names the keys that were down at it whose own
// key-down is a `key` action of the step. A key-down that was written as text
// (a `type`, masked or not) or not written at all is no such key, and its name
// is dropped. Runs when the step's actions are complete, while each still
// carries its sequence id.
function _nameHeldKeys() {
  const writtenKeyDowns = new Set(
    _pendingActions.filter((a) => a.type === 'key' && a._seq != null).map((a) => a._seq),
  );
  for (const action of _pendingActions) {
    if (!action._held) continue;
    action.held_keys = action._held.filter((h) => writtenKeyDowns.has(h.press)).map((h) => h.key);
    delete action._held;
  }
}

function _stripSeqFields() {
  _joinTypedKeys();
  _nameHeldKeys();
  for (const action of _pendingActions) {
    delete action._seq;
  }
}

// ─── Action event listeners ───────────────────────────────────────────────────

const _actionEventCallbacks = [];

// Listeners for the notices the backend sends about the capture itself rather
// than about anything the person did (DCP-22).
const _captureNoticeCallbacks = [];

// Handle one message from the capture:action stream. The step-commit flush
// barrier (docent#298) rides this same stream: a `barrier_complete` sentinel is
// consumed here to resolve the pending commit and is never inserted or exported.
function _handleCaptureAction(action) {
  if (action && action.type === 'barrier_complete') {
    _resolveBarrier(action.barrier_id);
    return;
  }
  // A `hook_silent` notice (DCP-22) says the low-level hooks were handed no
  // input while Windows saw the person's. Like the sentinel it is no action:
  // it goes to the notice listeners and never enters the pending list.
  if (action && action.type === 'hook_silent') {
    for (const cb of _captureNoticeCallbacks) {
      cb({ kind: 'hook_silent', silentMs: action.silent_ms });
    }
    return;
  }
  _insertOrdered(action);
}

// Start listening for capture:action events from the Rust backend
listen('capture:action', (event) => {
  _handleCaptureAction(event.payload);
});

// ─── Adapter ──────────────────────────────────────────────────────────────────

/** @type {import('../shared/views/adapter.js').PlatformAdapter} */
const tauriAdapter = {
  // ── Message passing ───────────────────────────────────────────────────────

  /**
   * Send a command to the Tauri backend via invoke().
   * The desktop app handles session state in the frontend (unlike the
   * extension which delegates to the service worker), so most messages
   * are handled locally. This method is provided for commands that need
   * the Rust backend (start_capture, stop_capture, list_windows, etc.).
   */
  async send(message) {
    // Map message types to Tauri commands where applicable
    switch (message.type) {
      case 'RECORDING_START':
        _resetReorderState();
        await invoke('start_capture', { pid: message.pid ?? null });
        return { ok: true };
      case 'RECORDING_STOP':
        await invoke('stop_capture');
        return { ok: true };
      default:
        // Other messages are handled locally by panel.js
        return {};
    }
  },

  // ── Dispatch settings ─────────────────────────────────────────────────────

  async loadSettings() {
    try {
      const json = await invoke('load_state');
      const state = JSON.parse(json);
      return {
        endpointUrl: state?.settings?.endpointUrl ?? null,
        apiKey: state?.settings?.apiKey ?? null,
      };
    } catch {
      return { endpointUrl: null, apiKey: null };
    }
  },

  async saveSettings(endpointUrl, apiKey) {
    const urlError = _validateEndpointUrl(endpointUrl);
    if (endpointUrl !== '' && urlError !== null) {
      throw new Error(urlError);
    }

    try {
      const json = await invoke('load_state');
      const state = JSON.parse(json);
      if (!state.settings) state.settings = {};
      state.settings.endpointUrl = endpointUrl || null;
      state.settings.apiKey = apiKey || null;
      await invoke('save_state', { data: JSON.stringify(state) });
    } catch (err) {
      throw new Error(`Failed to save settings: ${loadErrorText(err)}`, { cause: err });
    }
  },

  // ── Sync settings ───────────────────────────────────────────────────────────

  async loadSyncSettings() {
    try {
      const json = await invoke('load_state');
      const state = JSON.parse(json);
      return {
        serverUrl: state?.settings?.syncUrl ?? null,
        apiKey: state?.settings?.syncApiKey ?? null,
      };
    } catch {
      return { serverUrl: null, apiKey: null };
    }
  },

  async saveSyncSettings(serverUrl, apiKey) {
    const urlError = _validateEndpointUrl(serverUrl);
    if (serverUrl !== '' && urlError !== null) {
      throw new Error(urlError);
    }

    try {
      const json = await invoke('load_state');
      const state = JSON.parse(json);
      if (!state.settings) state.settings = {};

      if (serverUrl === '') {
        // Clear both sync URL and API key when serverUrl is empty
        delete state.settings.syncUrl;
        delete state.settings.syncApiKey;
      } else {
        state.settings.syncUrl = serverUrl;
        state.settings.syncApiKey = apiKey || null;
      }

      await invoke('save_state', { data: JSON.stringify(state) });
    } catch (err) {
      throw new Error(`Failed to save sync settings: ${loadErrorText(err)}`, { cause: err });
    }
  },

  // ── Theme ─────────────────────────────────────────────────────────────────

  async loadTheme() {
    try {
      const json = await invoke('load_state');
      const state = JSON.parse(json);
      return state?.settings?.theme ?? 'auto';
    } catch {
      return 'auto';
    }
  },

  async saveTheme(theme) {
    try {
      const json = await invoke('load_state');
      const state = JSON.parse(json);
      if (!state.settings) state.settings = {};
      state.settings.theme = theme;
      await invoke('save_state', { data: JSON.stringify(state) });
    } catch {
      // Silently fail — theme is non-critical
    }
  },

  // ── Recording mode ────────────────────────────────────────────────────────

  async loadRecordingMode() {
    try {
      const json = await invoke('load_state');
      const state = JSON.parse(json);
      return state?.settings?.recordingMode ?? 'narration';
    } catch {
      return 'narration';
    }
  },

  async saveRecordingMode(mode) {
    try {
      const json = await invoke('load_state');
      const state = JSON.parse(json);
      if (!state.settings) state.settings = {};
      state.settings.recordingMode = mode;
      await invoke('save_state', { data: JSON.stringify(state) });
    } catch {
      // Silently fail — recording mode is non-critical
    }
  },

  // ── Reading guidance ──────────────────────────────────────────────────────

  async loadReadingGuidance() {
    try {
      const response = await fetch('../shared/assets/reading-guidance.md');
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.text();
    } catch (err) {
      console.warn('[Docent] Failed to load reading guidance:', err);
      return '';
    }
  },

  // ── Schema ────────────────────────────────────────────────────────────────

  async loadSchema() {
    try {
      const response = await fetch('../shared/session.schema.json');
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    } catch (err) {
      console.warn('[Docent] Failed to load schema:', err);
      return {};
    }
  },

  // ── Import validator ────────────────────────────────────────────────────────

  async loadValidator() {
    try {
      const mod = await import('../shared/generated/validate-desktop-windows.js');
      return mod.default;
    } catch (err) {
      console.warn('[Docent] Failed to load import validator:', err);
      return null;
    }
  },

  // ── Pending action count ──────────────────────────────────────────────────

  onPendingCountChange(callback) {
    _pendingCountCallbacks.push(callback);
  },

  // ── Action events ─────────────────────────────────────────────────────────

  onActionEvent(callback) {
    _actionEventCallbacks.push(callback);
  },

  /**
   * Desktop-specific: subscribe to notices about the capture itself (DCP-22).
   * The callback fires with `{ kind: 'hook_silent', silentMs }` when Windows
   * saw input the capture hooks were not handed.
   */
  onCaptureNotice(callback) {
    _captureNoticeCallbacks.push(callback);
  },

  // ── Pending actions management ────────────────────────────────────────────
  // Desktop-specific: direct access to the pending actions array

  getPendingActions() {
    return _pendingActions;
  },

  clearPendingActions() {
    _pendingActions = [];
    _notifyPendingCount();
  },

  /** The recording `recordingId` is opened or created: the pending actions are now its own. */
  openPendingActions(recordingId) {
    if (_pendingActions.length > 0) _waitingActions.set(_pendingRecordingId, _pendingActions);
    _pendingRecordingId = recordingId;
    _pendingActions = _waitingActions.get(recordingId) ?? [];
    _waitingActions.delete(recordingId);
    _notifyPendingCount();
  },

  /** A re-record begins: the pending actions wait, and the list is the re-record's own. */
  setPendingActionsAside() {
    _actionsAside = _pendingActions;
    _pendingActions = [];
    _notifyPendingCount();
  },

  /** The re-record has ended, its own actions committed or discarded: the others are back. */
  takePendingActionsBack() {
    _pendingActions = [..._actionsAside, ..._pendingActions];
    _actionsAside = [];
    _notifyPendingCount();
  },

  /** recording id → number of actions in no step, for each recording that holds any. */
  getPendingActionCounts() {
    const counts = new Map([..._waitingActions].map(([id, actions]) => [id, actions.length]));
    const open = _pendingActions.length + _actionsAside.length;
    if (open > 0) counts.set(_pendingRecordingId, open);
    return counts;
  },

  /** Drop the actions of every recording not in `recordingIds`: it is deleted. */
  keepPendingActionsOf(recordingIds) {
    for (const id of _waitingActions.keys()) {
      if (!recordingIds.has(id)) _waitingActions.delete(id);
    }
    if (recordingIds.has(_pendingRecordingId)) return;
    _pendingActions = [];
    _actionsAside = [];
    _notifyPendingCount();
  },

  // ── Platform capabilities ─────────────────────────────────────────────────

  hasNativeFileDialog: true,
};

export default tauriAdapter;

export { commitWithCompleteness, stopWithCompleteness };

// Test-only exports for reorder internals, the redaction chokepoint, and the
// commit-barrier sentinel path (docent#298).
export const _testOnly = {
  nonTextKeyNames: _NON_TEXT_KEY_NAMES,
  resetReorderState: _resetReorderState,
  insertOrdered: _insertOrdered,
  handleCaptureAction: _handleCaptureAction,
  stripSeqFields: _stripSeqFields,
  redactSensitive: _redactSensitive,
  /**
   * The barrier ids parked because their sentinel arrived before a waiter did.
   * Read-only: the returned array is a copy, so a reader cannot reach the set
   * the sentinel path owns. It makes the reorder state observable from outside
   * — a reset is otherwise silent, since a parked sentinel resolves nothing.
   *
   * @returns {number[]} the parked ids
   */
  seenBarrierIds: () => [..._seenBarriers],
  /**
   * Override the sentinel-wait bound (ms) so the timeout arm is pinnable
   * without a five-second test. Returns the previous bound so a test can
   * restore it.
   */
  setBarrierWaitTimeout(ms) {
    const previous = _barrierWaitTimeoutMs;
    _barrierWaitTimeoutMs = ms;
    return previous;
  },
};
