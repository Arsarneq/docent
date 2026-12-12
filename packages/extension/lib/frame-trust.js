/**
 * frame-trust.js — Pure sender-trust decision for captured actions.
 *
 * The service worker tracks the frames of recorded tabs in an active-frame
 * registry, populated and cleared along the routes extension capture-principles
 * ECP-3 states. A capture-path message that acts on the recording (an
 * `APPEND_ACTION`, a `POINTER_PRESSED`) is trusted only when it comes from
 * our own extension, during a live recording, from a (tab, frame) pair present
 * in that registry — otherwise a page that can reach the extension's message
 * port could inject arbitrary actions into a session (an embedded ad /
 * analytics / third-party widget).
 *
 * Extracted from service-worker.js for unit testability, mirroring
 * navigation-logic.js: a pure predicate over plain data, with no chrome.*
 * side-effects. The service worker owns the `activeFrames` Map (and the
 * lazy-reseed escape hatch ECP-3 states); this only decides trust.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

/**
 * Decide whether a capture-path sender is a trusted, recorded frame.
 *
 * @param {object} params
 * @param {object} params.sender — chrome.runtime message sender
 * @param {string} [params.sender.id] — sending extension's id
 * @param {number} [params.sender.frameId] — frame the message came from
 * @param {object} [params.sender.tab] — tab the message came from
 * @param {number} [params.sender.tab.id] — tab id
 * @param {string} params.runtimeId — our own chrome.runtime.id
 * @param {boolean} params.liveRecording — whether a recording is active
 * @param {Map<number, Set<number>>} params.activeFrames — tabId → registered
 *   frameIds (the active-frame registry)
 * @returns {boolean} true only if the message is from our own extension, during
 *   a live recording, from a frame of a tab we are actively recording.
 */
export function isTrustedActionSender({ sender, runtimeId, liveRecording, activeFrames }) {
  // Must be our own extension's content script — not another extension or a
  // page reaching the message port.
  if (!sender || sender.id !== runtimeId) return false;

  // Only ever trusted while a recording is live.
  if (liveRecording !== true) return false;

  // Must originate from a tab we are recording.
  const tabId = sender.tab?.id;
  if (tabId == null) return false;
  const frames = activeFrames.get(tabId);
  if (!frames) return false;

  // Must originate from a specific frame in the active-frame registry.
  return frames.has(sender.frameId);
}

/**
 * Decide whether a sender missing from the registry may be admitted by its
 * document: the browser's frame table names the sender's document as the
 * frame's current, active document (extension capture-principles ECP-3). A
 * document the frame has navigated away from, or one cached, prerendered or
 * being deleted, is refused; so is one of the extension's own pages, where no
 * recorder runs.
 *
 * @param {object} sender — chrome.runtime message sender (`documentId`, `url`)
 * @param {object|null} frame — `chrome.webNavigation.getFrame`'s answer for
 *   the sender's (tab, frame), or null where the frame is gone
 * @returns {boolean}
 */
export function isCurrentDocumentOf(sender, frame) {
  if (!sender?.documentId || !frame) return false;
  if (typeof sender.url === 'string' && sender.url.startsWith('chrome-extension:')) return false;
  if ((frame.documentLifecycle ?? 'active') !== 'active') return false;
  return frame.documentId === sender.documentId;
}
