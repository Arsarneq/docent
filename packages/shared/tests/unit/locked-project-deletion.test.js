/**
 * locked-project-deletion.test.js — a server deletion of a whole project that
 * holds a locked recording.
 *
 * A recording open in the recording view is locked: its incoming changes are
 * neither applied nor offered until it is closed (sync-protocol SP-7). A server
 * deletion of the project that holds it is such a change. So while the lock
 * holds, the cycle neither deletes the project nor offers the deletion for
 * review, with Auto-accept deletions on or off; once the lock is gone, the next
 * cycle classifies the deletion as for any other project.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { sync } from '../../sync-client.js';
import { createEmptySyncState } from '../../sync-store.js';
import { advanceBaseline } from '../../sync-baseline.js';
import { STUB_SCHEMA } from '../fixtures/stub-schema.js';

const PROJECT_ID = '01900000-0000-7000-8000-000000000001';
const LOCKED_ID = '01900000-0000-7000-8000-000000000002';
const OTHER_ID = '01900000-0000-7000-8000-000000000003';

const step = (uuid) => ({ uuid, logical_id: uuid, step_number: 1, deleted: false });

/** P, holding the recording open in the recording view and one other. */
const PROJECT = Object.freeze({
  project_id: PROJECT_ID,
  name: 'P',
  created_at: '2026-01-01T00:00:00.000Z',
  recordings: [
    {
      recording_id: LOCKED_ID,
      name: 'Open',
      created_at: '2026-01-01T00:00:00.000Z',
      steps: [step('01900000-0000-7000-8000-00000000000a')],
    },
    {
      recording_id: OTHER_ID,
      name: 'Closed',
      created_at: '2026-01-01T00:00:00.000Z',
      steps: [step('01900000-0000-7000-8000-00000000000b')],
    },
  ],
});

function makeResponse(status, body = null) {
  return { status, ok: status >= 200 && status < 300, json: async () => body };
}

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** Every push the server took, by URL. */
let pushes = [];

/** A server that has deleted every project: an empty manifest, pushes accepted. */
function installEmptyServer() {
  pushes = [];
  globalThis.fetch = async (url, options) => {
    if ((options?.method ?? 'GET') === 'PUT') {
      pushes.push(url);
      return makeResponse(200, { ok: true });
    }
    if (url.endsWith('/projects')) return makeResponse(200, []);
    return makeResponse(404);
  };
}

function makeStore(initial) {
  let saved = structuredClone(initial);
  return {
    async load() {
      return structuredClone(saved);
    },
    async save(state) {
      saved = structuredClone(state);
    },
    getState() {
      return saved;
    },
  };
}

function liveState(locked) {
  return {
    isCaptureActive: () => false,
    getLockedRecordingIds: () => new Set(locked),
    recordingsWithPendingActions: () => new Set(),
  };
}

function passValidator() {
  return true;
}
passValidator.errors = [];

/** P agreed with the server, then deleted there; Auto-accept deletions as given. */
function agreedStore(autoAcceptDeletions) {
  const state = createEmptySyncState();
  state.settings.autoAcceptDeletions = autoAcceptDeletions;
  advanceBaseline(state, PROJECT_ID, structuredClone(PROJECT));
  return makeStore(state);
}

function cycle(projects, store, locked) {
  return sync(
    'https://srv.test',
    null,
    projects,
    STUB_SCHEMA,
    passValidator,
    store,
    liveState(locked),
  );
}

// Regression: #914 — a server deletion of a project holding the open recording was offered or applied.
describe('a server deletion of a project that holds a locked recording', () => {
  for (const autoAcceptDeletions of [false, true]) {
    const toggle = autoAcceptDeletions ? 'on' : 'off';

    it(`regression_914_is_neither_applied_nor_offered_while_the_lock_holds_auto_accept_${toggle}`, async () => {
      installEmptyServer();
      const store = agreedStore(autoAcceptDeletions);

      const { result, projects } = await cycle([structuredClone(PROJECT)], store, [LOCKED_ID]);

      assert.equal(result.halted, false);
      assert.deepEqual(result.autoAppliedDeletions, [], 'no deletion applied');
      assert.deepEqual(result.review, [], 'no deletion offered');
      assert.deepEqual(result.conflicts, [], 'no conflict');
      const state = store.getState();
      assert.deepEqual(Object.keys(state.reviews), [], 'no review item stored');
      assert.deepEqual(Object.keys(state.conflicts), [], 'no conflict item stored');
      assert.deepEqual(
        projects.find((p) => p.project_id === PROJECT_ID),
        PROJECT,
        'the project stays as it is locally',
      );
      assert.ok(state.baselines[PROJECT_ID], 'its baseline is kept');
      assert.deepEqual(pushes, [], 'nothing pushed, so the server keeps the deletion');
    });

    it(`regression_914_is_classified_again_once_the_lock_is_gone_auto_accept_${toggle}`, async () => {
      installEmptyServer();
      const store = agreedStore(autoAcceptDeletions);
      const held = await cycle([structuredClone(PROJECT)], store, [LOCKED_ID]);

      const { result, projects } = await cycle(held.projects, store, []);

      if (autoAcceptDeletions) {
        assert.deepEqual(result.autoAppliedDeletions, [PROJECT_ID], 'the deletion is applied');
        assert.equal(
          projects.find((p) => p.project_id === PROJECT_ID),
          undefined,
          'the project is gone',
        );
      } else {
        assert.deepEqual(result.review, [PROJECT_ID], 'the deletion is offered');
        assert.ok(
          projects.find((p) => p.project_id === PROJECT_ID),
          'the project stays',
        );
      }
    });
  }
});
