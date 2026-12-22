/**
 * adapter-chrome.js — Chrome Extension Platform Adapter
 *
 * Implements the PlatformAdapter interface (see shared/views/adapter.js)
 * using Chrome extension APIs: chrome.runtime.sendMessage,
 * chrome.storage.local, and chrome.storage.onChanged.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

import { validateEndpointUrl as _validateEndpointUrl } from '../shared/dispatch-core.js';
import { encryptSecret, decryptSecret } from './secret-crypto.js';
import { STORAGE_QUOTA_KEY } from '../lib/storage-quota.js';
import { isExtensionPageSender } from '../lib/frame-trust.js';

// ─── Settings keys ────────────────────────────────────────────────────────────

const ENDPOINT_KEY = 'docentEndpointUrl';
const API_KEY_KEY = 'docentApiKey';
const THEME_KEY = 'docentTheme';
const RECORDING_MODE_KEY = 'docentRecordingMode';

// Sync settings are stored separately from dispatch settings
const SYNC_URL_KEY = 'docentSyncUrl';
const SYNC_API_KEY_KEY = 'docentSyncApiKey';

// Durable conflict-handling state (baselines, snapshots, reviews, conflicts).
// Persisted as one blob so it survives SW suspension and browser restarts.
// The shared sync-store module owns its shape; the adapter only
// reads/writes the raw value through chrome.storage.local.
const SYNC_STATE_KEY = 'docentSyncState';

// ─── Secret helpers ───────────────────────────────────────────────────────────

/**
 * Decode a stored API-key value for reading. Encrypted values are stored
 * as `{ v, iv, ct }` envelopes and decrypted here; a decrypt failure (e.g. the
 * ephemeral key was cleared by a browser restart) yields null, which callers
 * treat as "no key configured" so the user re-enters it. A bare string is
 * accepted as-is so a value that predates encryption still reads back.
 *
 * @param {unknown} stored
 * @returns {Promise<string|null>}
 */
async function _readSecret(stored) {
  if (stored == null) return null;
  if (typeof stored === 'string') return stored; // pre-encryption / legacy value
  return decryptSecret(stored);
}

// ─── Adapter ──────────────────────────────────────────────────────────────────

// The port a side panel reports the recording its view shows on: the
// recordings a sync locks (sync protocol SP-7). The panel's end is
// `showPanelView`, the service worker's `watchPanelViews`.
const PANEL_PORT = 'docent-panel';
// The id this panel document gives itself, which its view reports and the
// messages that open a recording carry (`panel_id`): Chrome names no document
// in a side panel's sender, so the worker knows a panel by this id.
let panelIdMade = null;
/** This panel's id, made the first time the panel needs it. */
const panelId = () => (panelIdMade ??= globalThis.crypto.randomUUID());
const NAMING_THE_PANEL = new Set(['RECORDING_OPEN', 'RECORDING_CREATE']);
// A port that drops within this time of opening counts as dropped at once:
// opened again at most QUICK_DROPS_MAX times in a row, then at the next view.
const QUICK_DROP_MS = 1000;
const QUICK_DROPS_MAX = 3;

// The panel's port, the view it last carried (showPanelView), when the port
// opened, and how many ports in a row dropped at once.
const panelView = { port: null, recordingId: null, openedAt: 0, quickDrops: 0 };

/** @type {import('../shared/views/adapter.js').PlatformAdapter} */
const chromeAdapter = {
  // ── Message passing ───────────────────────────────────────────────────────

  /**
   * Send a panel message to the service worker. A panel with no port open (one
   * just loaded, or one whose port dropped) first reports its view on a new
   * one, so its view never waits on a message the reconcile step holds
   * (sync protocol SP-7; extension runtime, the panel-worker surface).
   *
   * @param {object} message
   */
  send(message) {
    if (!panelView.port) chromeAdapter.showPanelView(panelView.recordingId);
    const sent = NAMING_THE_PANEL.has(message?.type)
      ? { ...message, panel_id: panelId() }
      : message;
    return chrome.runtime.sendMessage(sent);
  },

  // ── Dispatch settings ─────────────────────────────────────────────────────

  async loadSettings() {
    try {
      const result = await chrome.storage.local.get([ENDPOINT_KEY, API_KEY_KEY]);
      return {
        endpointUrl: result[ENDPOINT_KEY] ?? null,
        apiKey: await _readSecret(result[API_KEY_KEY]),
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

    if (endpointUrl === '') {
      await chrome.storage.local.remove(ENDPOINT_KEY);
    } else {
      await chrome.storage.local.set({ [ENDPOINT_KEY]: endpointUrl });
    }

    if (apiKey === '') {
      await chrome.storage.local.remove(API_KEY_KEY);
    } else {
      await chrome.storage.local.set({ [API_KEY_KEY]: await encryptSecret(apiKey) });
    }
  },

  // ── Sync settings ───────────────────────────────────────────────────────────

  async loadSyncSettings() {
    try {
      const result = await chrome.storage.local.get([SYNC_URL_KEY, SYNC_API_KEY_KEY]);
      return {
        serverUrl: result[SYNC_URL_KEY] ?? null,
        apiKey: await _readSecret(result[SYNC_API_KEY_KEY]),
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

    if (serverUrl === '') {
      // Clear both sync URL and API key when serverUrl is empty
      await chrome.storage.local.remove([SYNC_URL_KEY, SYNC_API_KEY_KEY]);
    } else {
      await chrome.storage.local.set({ [SYNC_URL_KEY]: serverUrl });
      if (apiKey === '') {
        await chrome.storage.local.remove(SYNC_API_KEY_KEY);
      } else {
        await chrome.storage.local.set({ [SYNC_API_KEY_KEY]: await encryptSecret(apiKey) });
      }
    }
  },

  // ── Sync conflict-handling state (SyncStore adapter) ──────────────────────────

  /**
   * Load the persisted durable conflict-handling state blob. Returns the
   * raw stored value (or null when nothing is persisted yet); the shared
   * sync-store `loadSyncState` normalizes it into the full SyncState shape, so
   * the adapter never has to know the shape. A storage failure yields null so the
   * shared layer falls back to a fresh empty state rather than throwing.
   *
   * @returns {Promise<unknown>}
   */
  async loadSyncState() {
    try {
      const result = await chrome.storage.local.get(SYNC_STATE_KEY);
      return result[SYNC_STATE_KEY] ?? null;
    } catch {
      return null;
    }
  },

  /**
   * Persist the durable conflict-handling state blob. The shared
   * sync-store `saveSyncState` passes the already-normalized SyncState here; the
   * adapter writes it verbatim under a single key.
   *
   * @param {object} state - the SyncState blob to persist
   * @returns {Promise<void>}
   */
  async saveSyncState(state) {
    await chrome.storage.local.set({ [SYNC_STATE_KEY]: state });
  },

  /**
   * Subscribe to changes to the durable SyncState blob written by ANY context.
   * The background service worker hosts the Auto-Sync cycle and owns
   * the `chrome.alarms` trigger; when a background cycle records new
   * Review/Conflict items or auto-disables Auto-Sync after a 401/403,
   * it rewrites this blob. The panel watches it so its attention indicators and
   * its Settings state (the Auto-Sync toggle, the Connection_Test status, and
   * the manual Sync button's visibility) stay in agreement with what the SW just
   * did — even though the panel never owns the trigger itself. The callback
   * receives the new raw blob (or null when cleared); the shared `loadSyncState`
   * normalizes it.
   *
   * @param {(state: unknown) => void} callback
   * @returns {void}
   */
  onSyncStateChange(callback) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes[SYNC_STATE_KEY]) {
        callback(changes[SYNC_STATE_KEY].newValue ?? null);
      }
    });
  },

  /**
   * Read what the service worker keeps in storage about capture: whether it
   * runs, and the id of the recording it goes to. A storage failure yields a safe, fully-idle snapshot.
   *
   * @returns {Promise<{recording: boolean, activeRecordingId: string|null}>}
   */
  async loadLiveState() {
    try {
      const result = await chrome.storage.local.get(['recording', 'activeRecordingId']);
      return {
        recording: result.recording === true,
        activeRecordingId: result.activeRecordingId ?? null,
      };
    } catch {
      return { recording: false, activeRecordingId: null };
    }
  },

  // ── Theme ─────────────────────────────────────────────────────────────────

  async loadTheme() {
    try {
      const result = await chrome.storage.local.get(THEME_KEY);
      return result[THEME_KEY] ?? 'auto';
    } catch {
      return 'auto';
    }
  },

  async saveTheme(theme) {
    await chrome.storage.local.set({ [THEME_KEY]: theme });
  },

  // ── Recording mode ────────────────────────────────────────────────────────

  async loadRecordingMode() {
    try {
      const result = await chrome.storage.local.get(RECORDING_MODE_KEY);
      return result[RECORDING_MODE_KEY] ?? 'narration';
    } catch {
      return 'narration';
    }
  },

  async saveRecordingMode(mode) {
    await chrome.storage.local.set({ [RECORDING_MODE_KEY]: mode });
  },

  // ── Reading guidance ──────────────────────────────────────────────────────

  async loadReadingGuidance() {
    try {
      const url = chrome.runtime.getURL('shared/assets/reading-guidance.md');
      const response = await fetch(url);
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
      const url = chrome.runtime.getURL('shared/session.schema.json');
      const response = await fetch(url);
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
      const url = chrome.runtime.getURL('shared/generated/validate-extension.js');
      const mod = await import(url);
      return mod.default;
    } catch (err) {
      console.warn('[Docent] Failed to load import validator:', err);
      return null;
    }
  },

  /**
   * Subscribe to the notice the service worker sends every open panel once a
   * sync cycle it ran has ended (extension runtime, the panel-worker surface).
   * The callback takes the id of the cycle when a panel's SYNC_RUN gave one,
   * else null; the listener returns nothing, so no reply channel stays open.
   *
   * @param {(cycle: string | null) => void} callback
   */
  onSyncCycleEnd(callback) {
    chrome.runtime.onMessage.addListener((message) => {
      if (message?.type === 'SYNC_CYCLE_ENDED') callback(message.cycle ?? null);
    });
  },

  /**
   * Tell the service worker the recording this panel's view shows, or null
   * when it shows none: the recordings a sync locks (sync protocol SP-7). The
   * panel holds a `docent-panel` port open for it; the worker drops the view
   * when the port disconnects, so a port the worker's stop closed is opened
   * again with the view it last carried. A port that drops as soon as it opens
   * is opened again at most three times in a row, and then at the next view
   * or message.
   *
   * @param {string | null} recordingId
   */
  showPanelView(recordingId) {
    panelView.recordingId = recordingId;
    if (!panelView.port) {
      let port;
      try {
        port = chrome.runtime.connect({ name: PANEL_PORT });
      } catch {
        return; // the extension's context is gone: nothing to tell
      }
      panelView.port = port;
      panelView.openedAt = Date.now();
      port.onDisconnect.addListener(() => {
        panelView.port = null;
        const atOnce = Date.now() - panelView.openedAt < QUICK_DROP_MS;
        panelView.quickDrops = atOnce ? panelView.quickDrops + 1 : 0;
        if (panelView.quickDrops <= QUICK_DROPS_MAX) {
          chromeAdapter.showPanelView(panelView.recordingId);
        }
      });
    }
    panelView.port.postMessage({
      type: 'PANEL_VIEW',
      recording_id: recordingId,
      panel_id: panelId(),
    });
  },

  /**
   * The service worker's end of the panels' ports (see showPanelView). Called
   * once, by the worker. Each panel's view is kept by its port. A panel names
   * itself by the id it gives itself (`panel_id`), which its view reports and
   * the messages that open a recording carry: Chrome names the document in a
   * sender only for a panel open in a tab, and a side panel's sender carries
   * the extension's id, the url and the origin alone.
   *
   * - `shown()`: the recordings the open panels' views show now, with each
   *   recording a panel was just answered for opening (`opened`) until that
   *   panel next reports its view or its port closes.
   * - `opened(panelId, recordingId)`: the panel `panelId` was answered for
   *   opening `recordingId`.
   * - `allReported()`: resolves once every panel the browser has open has
   *   reported its view on its port. A panel in a tab is matched to its port
   *   by the document id Chrome names in both; the side panels, whose ports
   *   name no document, are matched by number: the browser's side panels that
   *   no port names are no more than the reported ports that name no
   *   document. A port reports once its panel has, so an open panel that has
   *   not reported is one more listed panel than there are reported ports to
   *   match it, and the step waits for it.
   *
   * `onRecordingLeft` is called when a panel's view leaves the recording it
   * showed: the panel reports another view, or another recording (the recording
   * close sync protocol SP-21 counts). A panel known by its id that reports the
   * same recording again on a new port has not left it.
   *
   * @param {{ onRecordingLeft?: () => void }} [hooks]
   * @returns {{
   *   shown: () => Set<string>,
   *   opened: (panelId: string | undefined, recordingId: string) => void,
   *   allReported: () => Promise<void>,
   * }}
   */
  watchPanelViews({ onRecordingLeft = () => {} } = {}) {
    const views = new Map(); // port → { panelId, recordingId }, once reported
    const lastShown = new Map(); // panel id (or port) → the recording it last showed
    const justOpened = new Map(); // panel id → recording id
    let changed = () => {};
    const change = () => changed();
    chrome.runtime.onConnect.addListener((port) => {
      if (port.name !== PANEL_PORT) return;
      // A panel's port is the extension's own pages' surface (runtime ERT-7):
      // one from any other sender is cut off before its view is heard.
      if (!isExtensionPageSender({ sender: port.sender, runtimeId: chrome.runtime.id })) {
        port.disconnect();
        return;
      }
      port.onMessage.addListener((message) => {
        if (message?.type !== 'PANEL_VIEW') return;
        const panelId = typeof message.panel_id === 'string' ? message.panel_id : null;
        const recordingId = typeof message.recording_id === 'string' ? message.recording_id : null;
        views.set(port, { panelId, recordingId });
        if (panelId !== null) justOpened.delete(panelId);
        const panel = panelId ?? port;
        const left = lastShown.get(panel) ?? null;
        lastShown.set(panel, recordingId);
        change();
        if (left !== null && left !== recordingId) onRecordingLeft();
      });
      port.onDisconnect.addListener(() => {
        const view = views.get(port);
        views.delete(port);
        lastShown.delete(port); // a panel known by its id keeps its entry
        if (view) justOpened.delete(view.panelId);
        change();
      });
    });
    const panelUrl = chrome.runtime.getURL('sidepanel/index.html');
    const allReported = async () => {
      for (;;) {
        const next = new Promise((resolve) => (changed = resolve));
        const open = await chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL', 'TAB'] });
        const documents = [...views.keys()].map((port) => port.sender?.documentId);
        const named = new Set(documents.filter(Boolean));
        const waiting = open.filter(
          (c) => c.documentUrl?.startsWith(panelUrl) && !named.has(c.documentId),
        );
        const sidePanelsReported = documents.filter((d) => !d).length;
        const sidePanelsWaiting = waiting.filter((c) => c.contextType === 'SIDE_PANEL').length;
        const othersWaiting = waiting.length - sidePanelsWaiting;
        if (othersWaiting === 0 && sidePanelsWaiting <= sidePanelsReported) return;
        await next;
      }
    };
    return {
      shown: () =>
        new Set(
          [...[...views.values()].map((view) => view.recordingId), ...justOpened.values()].filter(
            Boolean,
          ),
        ),
      opened: (panelId, recordingId) => {
        if (typeof panelId === 'string') justOpened.set(panelId, recordingId);
      },
      allReported,
    };
  },

  // ── Captured actions in no step ───────────────────────────────────────────

  /**
   * Called each time the captured actions in no step may have changed, for any
   * recording. The panel reads them again (loadCapturedActions); the notice
   * carries nothing, so nothing shown comes from anywhere but storage.
   */
  onCapturedActionsChange(callback) {
    const keys = ['pendingActions', 'waitingActions', 'activeRecordingId'];
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && keys.some((key) => key in changes)) callback();
    });
  },

  /**
   * The captured actions in no step, as the worker stores them: `active`, the
   * id of the recording capture goes to, or null, and `captured`, a map from
   * recording id to `{ waiting, now }`. `waiting` were captured before capture
   * went to another recording or a re-record began; `now` are the ones the
   * active recording was given since, or the re-record's own.
   */
  async loadCapturedActions() {
    const stored = await chrome.storage.local.get([
      'pendingActions',
      'waitingActions',
      'activeRecordingId',
    ]);
    const captured = new Map(
      Object.entries(stored.waitingActions ?? {}).map(([id, waiting]) => [
        id,
        { waiting, now: [] },
      ]),
    );
    const active = stored.activeRecordingId ?? null;
    if (active !== null && stored.pendingActions?.length > 0) {
      const waiting = captured.get(active)?.waiting ?? [];
      captured.set(active, { waiting, now: stored.pendingActions });
    }
    return { active, captured };
  },

  // ── Storage quota pressure (#127) ─────────────────────────────────────────

  /**
   * Subscribe to storage-quota pressure changes the service worker publishes
   * (band: 'ok' | 'warn' | 'exceeded', plus whether capture is paused). The panel
   * surfaces a non-blocking banner from this. The callback receives the new state,
   * or null when the key is cleared.
   *
   * @param {(state: {band: string, paused: boolean, bytesInUse: number} | null) => void} callback
   */
  onStorageQuotaChange(callback) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes[STORAGE_QUOTA_KEY]) {
        callback(changes[STORAGE_QUOTA_KEY].newValue ?? null);
      }
    });
  },

  /** Read the current storage-quota pressure state (for the initial panel render). */
  async loadStorageQuota() {
    try {
      const { [STORAGE_QUOTA_KEY]: state } = await chrome.storage.local.get(STORAGE_QUOTA_KEY);
      return state ?? null;
    } catch {
      return null;
    }
  },

  // ── Platform capabilities ─────────────────────────────────────────────────

  hasNativeFileDialog: false,
};

export default chromeAdapter;
