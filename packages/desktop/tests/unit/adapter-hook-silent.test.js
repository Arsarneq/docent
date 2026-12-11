/**
 * adapter-hook-silent.test.js — the desktop adapter and the `hook_silent` notice (DCP-22).
 *
 * The notice rides the capture:action stream like the barrier sentinel: it
 * reaches the adapter's notice listeners and never the pending list or the
 * live action list.
 *
 * adapter-tauri.js accesses window.__TAURI__ at module level, so the globals
 * are set up before the dynamic import.
 */

// see docs/architecture/application/desktop/windows/capture-principles.md

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mock } from 'node:test';

globalThis.window = {
  __TAURI__: {
    core: { invoke: mock.fn() },
    event: { listen: mock.fn(async () => () => {}) },
  },
};

const { default: adapter, _testOnly } = await import('../../src/adapter-tauri.js');

describe('adapter: hook_silent notice', () => {
  it('a hook_silent notice reaches the notice listeners and never the pending list', () => {
    const heard = [];
    adapter.onCaptureNotice((notice) => heard.push(notice));
    const before = adapter.getPendingActions().length;

    _testOnly.handleCaptureAction({ type: 'hook_silent', silent_ms: 3000, timestamp: 5 });

    assert.deepEqual(heard, [{ kind: 'hook_silent', silentMs: 3000 }]);
    assert.equal(adapter.getPendingActions().length, before);
  });

  it('a hook_silent notice is not shown to the live action list', () => {
    const shown = [];
    adapter.onActionEvent((action) => shown.push(action));
    _testOnly.handleCaptureAction({ type: 'hook_silent', silent_ms: 3000, timestamp: 5 });
    assert.deepEqual(shown, []);
  });
});
