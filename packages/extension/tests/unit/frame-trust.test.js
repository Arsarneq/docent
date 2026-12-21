/**
 * frame-trust.test.js — Unit tests for isTrustedActionSender and
 * isExtensionPageSender.
 *
 * The predicate decides whether an APPEND_ACTION message may be appended to a
 * recording: it must come from our own extension, during a live recording, from
 * a frame of a tab we are actively recording (the per-frame sender check that
 * closes the third-party-iframe action-injection surface).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  isCurrentDocumentOf,
  isExtensionPageSender,
  isTrustedActionSender,
} from '../../lib/frame-trust.js';

const RUNTIME_ID = 'docent-extension-id';

function makeActiveFrames(tabId, frameIds) {
  return new Map([[tabId, new Set(frameIds)]]);
}

describe('isTrustedActionSender', () => {
  it('accepts a trusted same-tab frame in the active set', () => {
    const result = isTrustedActionSender({
      sender: { id: RUNTIME_ID, frameId: 0, tab: { id: 7 } },
      runtimeId: RUNTIME_ID,
      liveRecording: true,
      activeFrames: makeActiveFrames(7, [0]),
    });
    assert.equal(result, true);
  });

  it('accepts a recorded subframe (non-zero frameId) in the active set', () => {
    const result = isTrustedActionSender({
      sender: { id: RUNTIME_ID, frameId: 42, tab: { id: 7 } },
      runtimeId: RUNTIME_ID,
      liveRecording: true,
      activeFrames: makeActiveFrames(7, [0, 42]),
    });
    assert.equal(result, true);
  });

  it('rejects a frameId not in the active set (unknown / dynamically injected frame)', () => {
    const result = isTrustedActionSender({
      sender: { id: RUNTIME_ID, frameId: 99, tab: { id: 7 } },
      runtimeId: RUNTIME_ID,
      liveRecording: true,
      activeFrames: makeActiveFrames(7, [0, 42]),
    });
    assert.equal(result, false);
  });

  it('rejects a foreign sender.id (another extension / page on the message port)', () => {
    const result = isTrustedActionSender({
      sender: { id: 'some-other-extension', frameId: 0, tab: { id: 7 } },
      runtimeId: RUNTIME_ID,
      liveRecording: true,
      activeFrames: makeActiveFrames(7, [0]),
    });
    assert.equal(result, false);
  });

  it('rejects when liveRecording is false', () => {
    const result = isTrustedActionSender({
      sender: { id: RUNTIME_ID, frameId: 0, tab: { id: 7 } },
      runtimeId: RUNTIME_ID,
      liveRecording: false,
      activeFrames: makeActiveFrames(7, [0]),
    });
    assert.equal(result, false);
  });

  it('rejects a sender from a tab not in the registry (non-recorded tab)', () => {
    const result = isTrustedActionSender({
      sender: { id: RUNTIME_ID, frameId: 0, tab: { id: 999 } },
      runtimeId: RUNTIME_ID,
      liveRecording: true,
      activeFrames: makeActiveFrames(7, [0]),
    });
    assert.equal(result, false);
  });

  it('rejects when the registry is empty (per contract — nothing is trusted)', () => {
    const result = isTrustedActionSender({
      sender: { id: RUNTIME_ID, frameId: 0, tab: { id: 7 } },
      runtimeId: RUNTIME_ID,
      liveRecording: true,
      activeFrames: new Map(),
    });
    assert.equal(result, false);
  });

  it('rejects a sender with no tab (e.g. message not from a tab frame)', () => {
    const result = isTrustedActionSender({
      sender: { id: RUNTIME_ID, frameId: 0 },
      runtimeId: RUNTIME_ID,
      liveRecording: true,
      activeFrames: makeActiveFrames(7, [0]),
    });
    assert.equal(result, false);
  });

  it('rejects a null/undefined sender without throwing', () => {
    assert.equal(
      isTrustedActionSender({
        sender: null,
        runtimeId: RUNTIME_ID,
        liveRecording: true,
        activeFrames: makeActiveFrames(7, [0]),
      }),
      false,
    );
  });
});

// ─── isCurrentDocumentOf (docent#854) ────────────────────────────────────────
// A frame missing from a tab that keeps a registry entry is admitted when the
// browser's frame table names the sender's document as the frame's current,
// active document (extension capture-principles ECP-3).

describe('isCurrentDocumentOf', () => {
  const sender = {
    id: RUNTIME_ID,
    frameId: 3,
    tab: { id: 7 },
    documentId: 'DOC-A',
    url: 'https://a.example/',
  };

  it("admits the sender whose document is the frame's current, active document", () => {
    assert.equal(
      isCurrentDocumentOf(sender, { documentId: 'DOC-A', documentLifecycle: 'active' }),
      true,
    );
  });

  it('refuses a document the frame has navigated away from', () => {
    assert.equal(
      isCurrentDocumentOf(sender, { documentId: 'DOC-B', documentLifecycle: 'active' }),
      false,
    );
  });

  it('refuses a document that is not active (cached, prerendered, being deleted)', () => {
    for (const documentLifecycle of ['cached', 'prerender', 'pending_deletion']) {
      assert.equal(isCurrentDocumentOf(sender, { documentId: 'DOC-A', documentLifecycle }), false);
    }
  });

  it('refuses a frame whose lifecycle the frame table does not state', () => {
    assert.equal(isCurrentDocumentOf(sender, { documentId: 'DOC-A' }), false);
  });

  it('refuses when the frame is gone from the frame table, or the sender names no document', () => {
    assert.equal(isCurrentDocumentOf(sender, null), false);
    assert.equal(
      isCurrentDocumentOf(
        { ...sender, documentId: undefined },
        { documentId: undefined, documentLifecycle: 'active' },
      ),
      false,
    );
  });

  it("refuses one of the extension's own pages, which no recorder runs in", () => {
    assert.equal(
      isCurrentDocumentOf(
        { ...sender, url: 'chrome-extension://abc/sidepanel/index.html' },
        { documentId: 'DOC-A', documentLifecycle: 'active' },
      ),
      false,
    );
  });
});

describe('isExtensionPageSender', () => {
  const PAGE = `chrome-extension://${RUNTIME_ID}/sidepanel/index.html`;
  const judge = (sender) => isExtensionPageSender({ sender, runtimeId: RUNTIME_ID });

  it('accepts a page of the extension, in the side panel or in a tab', () => {
    assert.equal(judge({ id: RUNTIME_ID, url: PAGE }), true);
    assert.equal(judge({ id: RUNTIME_ID, url: PAGE, tab: { id: 3 }, frameId: 0 }), true);
  });

  it("rejects the extension's own recorder in a web page", () => {
    const recorder = { id: RUNTIME_ID, url: 'https://example.test/', tab: { id: 7 }, frameId: 0 };
    assert.equal(judge(recorder), false);
  });

  it("rejects another extension's page and a host that only starts with the id", () => {
    assert.equal(judge({ id: 'other-id', url: 'chrome-extension://other-id/page.html' }), false);
    assert.equal(judge({ id: RUNTIME_ID, url: 'chrome-extension://other-id/page.html' }), false);
    assert.equal(
      judge({ id: RUNTIME_ID, url: `chrome-extension://${RUNTIME_ID}x/page.html` }),
      false,
    );
  });

  it('rejects a sender with no url, an unreadable url, or none at all, without throwing', () => {
    assert.equal(judge({ id: RUNTIME_ID }), false);
    assert.equal(judge({ id: RUNTIME_ID, url: 'not a url' }), false);
    assert.equal(judge(null), false);
    assert.equal(judge(undefined), false);
  });
});
