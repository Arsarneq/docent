/**
 * locked-project-deletion.test.js — a server deletion of a whole project that
 * the client keeps without the person deciding.
 *
 * A recording open in the recording view is locked: its incoming changes are
 * neither applied nor offered until it is closed (sync-protocol SP-7). A server
 * deletion of the project that holds it is such a change. So while the lock
 * holds, the cycle neither deletes the project nor offers the deletion for
 * review, with Auto-accept deletions on or off, and does not push the project
 * back; once the lock is gone, the next cycle classifies the deletion as for
 * any other project.
 *
 * A server deletion of a project changed locally is a delete-vs-change
 * conflict (SP-11), and a deferred unit is never pushed (SP-13): the project is
 * kept locally and not pushed back while the conflict waits.
 *
 * The server here keeps what is pushed, so a push would bring the deleted
 * project back into its manifest.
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
import { resolveConflict } from '../../conflict-resolution.js';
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

/**
 * A server that has deleted every project and keeps what is pushed to it: a
 * pushed project is listed and served again.
 */
function installEmptyServer() {
  pushes = [];
  const kept = new Map();
  globalThis.fetch = async (url, options) => {
    const id = decodeURIComponent(url.split('/').pop());
    if ((options?.method ?? 'GET') === 'PUT') {
      pushes.push(url);
      kept.set(id, JSON.parse(options.body));
      return makeResponse(200, { ok: true });
    }
    if (url.endsWith('/projects')) {
      return makeResponse(
        200,
        [...kept.values()].map((p) => ({ project_id: p.project.project_id, name: p.project.name })),
      );
    }
    return kept.has(id) ? makeResponse(200, kept.get(id)) : makeResponse(404);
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

      assert.deepEqual(pushes, [], 'nothing pushed in either cycle');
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

/** A recording of P with one step. */
const recording = (recording_id, name, uuid) => ({
  recording_id,
  name,
  created_at: '2026-01-01T00:00:00.000Z',
  steps: [step(uuid)],
});

/** P as changed locally since it was agreed, and the recording open in it. */
const LOCAL_CHANGES = [
  {
    name: 'the_open_recording_is_new_here',
    locked: '01900000-0000-7000-8000-000000000004',
    project: () => {
      const p = structuredClone(PROJECT);
      p.recordings.push(
        recording(
          '01900000-0000-7000-8000-000000000004',
          'New',
          '01900000-0000-7000-8000-00000000000c',
        ),
      );
      return p;
    },
  },
  {
    name: 'another_recording_was_edited_here',
    locked: LOCKED_ID,
    project: () => {
      const p = structuredClone(PROJECT);
      p.recordings[1].name = 'Closed, renamed';
      return p;
    },
  },
  {
    name: 'the_project_was_renamed_here',
    locked: LOCKED_ID,
    project: () => ({ ...structuredClone(PROJECT), name: 'P, renamed' }),
  },
];

describe('a server deletion of a locked project that was also changed locally', () => {
  for (const change of LOCAL_CHANGES) {
    it(`regression_914_is_held_and_not_pushed_back_while_the_lock_holds_when_${change.name}`, async () => {
      installEmptyServer();
      const store = agreedStore(true);
      const local = change.project();

      const held = await cycle([local], store, [change.locked]);

      assert.deepEqual(pushes, [], 'nothing pushed, so the server keeps the deletion');
      assert.deepEqual(held.result.review, [], 'no deletion offered');
      assert.deepEqual(held.result.conflicts, [], 'no conflict while the lock holds');
      assert.deepEqual(held.result.autoAppliedDeletions, [], 'no deletion applied');
      assert.deepEqual(
        held.projects.find((p) => p.project_id === PROJECT_ID),
        local,
        'the project stays as it is locally',
      );

      const { result } = await cycle(held.projects, store, []);

      assert.deepEqual(pushes, [], 'nothing pushed once the lock is gone either');
      assert.deepEqual(result.conflicts, [PROJECT_ID], 'the deletion meets the local change');
      assert.ok(store.getState().conflicts[PROJECT_ID], 'the conflict is stored');
    });
  }
});

// Regression: #915 — a server deletion of a project changed locally was recorded as a conflict and pushed back.
describe('a server deletion of a project that was changed locally', () => {
  it('regression_915_is_a_conflict_and_the_project_is_not_pushed_back', async () => {
    installEmptyServer();
    const store = agreedStore(false);
    const local = LOCAL_CHANGES[1].project();

    const first = await cycle([local], store, []);

    assert.deepEqual(first.result.conflicts, [PROJECT_ID], 'a delete-vs-change conflict');
    assert.deepEqual(pushes, [], 'the project is not pushed while the conflict waits');

    const second = await cycle(first.projects, store, []);

    assert.deepEqual(second.result.conflicts, [PROJECT_ID], 'the conflict still waits');
    assert.deepEqual(pushes, [], 'and the project is still not pushed');
  });

  it('keeping the local version brings the project back to the server on the next sync', async () => {
    installEmptyServer();
    const store = agreedStore(false);
    const local = LOCAL_CHANGES[1].project();
    const first = await cycle([local], store, []);

    const state = store.getState();
    const resolved = resolveConflict(state, first.projects, PROJECT_ID, structuredClone(local));
    assert.equal(resolved.ok, true, 'the conflict is resolved by keeping the local version');
    await store.save(state);

    const { result } = await cycle(resolved.projects, store, []);

    assert.deepEqual(result.pushed, [PROJECT_ID], 'the kept project is pushed');
    assert.equal(pushes.length, 1, 'once');
  });
});
