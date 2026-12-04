/**
 * server-recording-deletion-push.test.js — a recording the server deleted, in a
 * project the server kept, is not written back by the push while the client
 * keeps it without a decision.
 *
 * A server deletion of a recording unchanged here waits for review, one of a
 * recording changed here is a delete-vs-change conflict (SP-11), and one of a
 * recording open in the recording view is neither applied nor offered while it
 * is open (SP-7). In each case the client keeps the recording locally. A unit
 * in an unresolved conflict or pending review is never pushed, and a locked
 * recording is never sent at its un-reconciled local edits (SP-13), so the
 * server still holds the project without that recording after the cycle. The
 * same holds for a recording in a conflict that was never agreed with the
 * server: the server held it when the conflict was recorded, so it is held, not
 * new.
 *
 * The server here keeps what is pushed, so a push that carries the recording
 * puts it back.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { sync, buildPayloadForProject } from '../../sync-client.js';
import { createEmptySyncState } from '../../sync-store.js';
import { advanceBaseline } from '../../sync-baseline.js';
import { acceptReview, declineReview, resolveConflict } from '../../conflict-resolution.js';
import { STUB_SCHEMA } from '../fixtures/stub-schema.js';

const PROJECT_ID = '01900000-0000-7000-8000-000000000001';
const KEPT_ID = '01900000-0000-7000-8000-000000000002';
const DELETED_ID = '01900000-0000-7000-8000-000000000003';

const step = (uuid) => ({ uuid, logical_id: uuid, step_number: 1, deleted: false });

/** P, agreed with the server, holding the recording the server keeps and the one it deletes. */
const PROJECT = Object.freeze({
  project_id: PROJECT_ID,
  name: 'P',
  created_at: '2026-01-01T00:00:00.000Z',
  recordings: [
    {
      recording_id: KEPT_ID,
      name: 'Kept',
      created_at: '2026-01-01T00:00:00.000Z',
      steps: [step('01900000-0000-7000-8000-00000000000a')],
    },
    {
      recording_id: DELETED_ID,
      name: 'Deleted on the server',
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

/** The server's copy of each project, by id. */
let kept;
/** Every push the server took, by URL. */
let pushes;

/**
 * A server that holds P without the deleted recording and keeps what is pushed
 * to it.
 */
function installServerWithoutTheDeletedRecording() {
  const onServer = structuredClone(PROJECT);
  onServer.recordings = onServer.recordings.filter((r) => r.recording_id !== DELETED_ID);
  kept = new Map([[PROJECT_ID, buildPayloadForProject(onServer, STUB_SCHEMA)]]);
  pushes = [];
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

/** P agreed with the server; Auto-accept deletions as given. */
function agreedStore(autoAcceptDeletions) {
  const state = createEmptySyncState();
  state.settings.autoAcceptDeletions = autoAcceptDeletions;
  advanceBaseline(state, PROJECT_ID, structuredClone(PROJECT));
  return makeStore(state);
}

function cycle(projects, store, locked = []) {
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

/** The recording ids the server holds for P after the cycle. */
function serverRecordingIds() {
  return kept.get(PROJECT_ID).recordings.map((r) => r.recording_id);
}

/** The local copy of P the cycle returns. */
function localProject(projects) {
  return projects.find((p) => p.project_id === PROJECT_ID);
}

// Regression: #917 — a recording the server deleted was pushed back while it waited for a decision.
describe('a recording the server deleted, in a project the server kept', () => {
  it('regression_917_is_not_pushed_back_while_its_deletion_waits_for_review', async () => {
    installServerWithoutTheDeletedRecording();
    const store = agreedStore(false);
    const { result, projects } = await cycle([structuredClone(PROJECT)], store);

    assert.deepEqual(result.review, [`${PROJECT_ID}:${DELETED_ID}`], 'the deletion is offered');
    assert.ok(
      localProject(projects).recordings.some((r) => r.recording_id === DELETED_ID),
      'the recording stays here until the person decides',
    );
    assert.deepEqual(serverRecordingIds(), [KEPT_ID], 'the server keeps the deletion');
    assert.deepEqual(pushes, [], 'leaving it out is not by itself something to write');
  });

  it('regression_917_is_not_pushed_back_while_its_delete_vs_change_conflict_waits', async () => {
    installServerWithoutTheDeletedRecording();
    const store = agreedStore(false);
    const local = structuredClone(PROJECT);
    local.recordings[1].name = 'Changed here';
    const { result } = await cycle([local], store);

    assert.deepEqual(result.conflicts, [`${PROJECT_ID}:${DELETED_ID}`], 'a conflict is recorded');
    assert.deepEqual(serverRecordingIds(), [KEPT_ID], 'the server keeps the deletion');
  });

  it('regression_917_is_not_pushed_back_while_it_is_open_here', async () => {
    installServerWithoutTheDeletedRecording();
    const store = agreedStore(true);
    const local = structuredClone(PROJECT);
    local.recordings[1].name = 'Edited while open';
    const { result } = await cycle([local], store, [DELETED_ID]);

    assert.deepEqual(result.autoAppliedDeletions, [], 'the deletion is not applied while open');
    assert.deepEqual(serverRecordingIds(), [KEPT_ID], 'the server keeps the deletion');
  });

  it('is removed here and stays deleted on the server when Auto-accept deletions applies it', async () => {
    installServerWithoutTheDeletedRecording();
    const store = agreedStore(true);
    const { result, projects } = await cycle([structuredClone(PROJECT)], store);

    assert.deepEqual(result.autoAppliedDeletions, [`${PROJECT_ID}:${DELETED_ID}`]);
    assert.deepEqual(
      localProject(projects).recordings.map((r) => r.recording_id),
      [KEPT_ID],
    );
    assert.deepEqual(serverRecordingIds(), [KEPT_ID]);
  });

  it('regression_917_is_not_pushed_back_after_the_person_declines_its_deletion', async () => {
    installServerWithoutTheDeletedRecording();
    const store = agreedStore(false);
    const first = await cycle([structuredClone(PROJECT)], store);
    const state = store.getState();
    const declined = declineReview(state, first.projects, `${PROJECT_ID}:${DELETED_ID}`);
    assert.equal(declined.ok, true, 'the deletion is declined');
    await store.save(state);
    const { result, projects } = await cycle(declined.projects, store);

    assert.deepEqual(result.review, [], 'the declined deletion is not offered again');
    assert.ok(
      localProject(projects).recordings.some((r) => r.recording_id === DELETED_ID),
      'the recording stays here',
    );
    assert.deepEqual(serverRecordingIds(), [KEPT_ID], 'the server keeps the deletion');
    assert.deepEqual(pushes, []);
  });

  it('regression_917_an_edit_after_declining_its_deletion_is_a_conflict_and_is_not_pushed', async () => {
    installServerWithoutTheDeletedRecording();
    const store = agreedStore(false);
    const first = await cycle([structuredClone(PROJECT)], store);
    const state = store.getState();
    const unitRef = `${PROJECT_ID}:${DELETED_ID}`;
    const declined = declineReview(state, first.projects, unitRef);
    assert.equal(declined.ok, true, 'the deletion is declined');
    await store.save(state);
    const local = structuredClone(declined.projects);
    local[0].recordings.find((r) => r.recording_id === DELETED_ID).name =
      'Edited after the decline';
    const { result } = await cycle(local, store);

    assert.deepEqual(result.conflicts, [unitRef], 'the deletion meets the edit: a conflict');
    assert.deepEqual(serverRecordingIds(), [KEPT_ID], 'the server keeps the deletion');
    assert.deepEqual(pushes, [], 'nothing is pushed until the person chooses');
  });

  it('regression_917_a_push_for_other_local_work_leaves_it_out_while_its_deletion_waits', async () => {
    installServerWithoutTheDeletedRecording();
    const store = agreedStore(false);
    const local = structuredClone(PROJECT);
    local.recordings[0].name = 'Kept, edited here';
    await cycle([local], store);

    const onServer = kept.get(PROJECT_ID).recordings;
    assert.deepEqual(
      onServer.map((r) => [r.recording_id, r.name]),
      [[KEPT_ID, 'Kept, edited here']],
      'the other local change reaches the server and the deletion stays',
    );
  });

  it('regression_917_is_not_pushed_with_its_live_edits_while_open_nor_after_it_is_closed', async () => {
    installServerWithoutTheDeletedRecording();
    const store = agreedStore(false);
    const local = structuredClone(PROJECT);
    local.recordings[1].name = 'Edited while open';
    const open = await cycle([local], store, [DELETED_ID]);
    assert.deepEqual(pushes, [], 'nothing pushed while it is open');

    const closed = await cycle(open.projects, store);
    assert.deepEqual(
      closed.result.conflicts,
      [`${PROJECT_ID}:${DELETED_ID}`],
      'once closed, the deletion meets the edit: a conflict',
    );
    assert.deepEqual(serverRecordingIds(), [KEPT_ID], 'the server keeps the deletion');
    assert.deepEqual(pushes, []);
  });

  it('keeping the local version of its conflict brings it back to the server on the next sync', async () => {
    installServerWithoutTheDeletedRecording();
    const store = agreedStore(false);
    const local = structuredClone(PROJECT);
    local.recordings[1].name = 'Changed here';
    const first = await cycle([local], store);
    const state = store.getState();
    const unitRef = `${PROJECT_ID}:${DELETED_ID}`;
    const resolved = resolveConflict(
      state,
      first.projects,
      unitRef,
      structuredClone(localProject(first.projects).recordings[1]),
    );
    assert.equal(resolved.ok, true, 'the local version is kept');
    await store.save(state);
    await cycle(resolved.projects, store);

    const back = kept.get(PROJECT_ID).recordings.find((r) => r.recording_id === DELETED_ID);
    assert.equal(back?.name, 'Changed here', 'the kept recording is on the server again');
  });

  it('regression_917_accepting_its_deletion_removes_it_here_and_pushes_nothing', async () => {
    installServerWithoutTheDeletedRecording();
    const store = agreedStore(false);
    const first = await cycle([structuredClone(PROJECT)], store);
    const state = store.getState();
    const accepted = acceptReview(state, first.projects, `${PROJECT_ID}:${DELETED_ID}`);
    assert.equal(accepted.ok, true, 'the deletion is accepted');
    await store.save(state);
    pushes = [];
    const { projects } = await cycle(accepted.projects, store);

    assert.deepEqual(
      localProject(projects).recordings.map((r) => r.recording_id),
      [KEPT_ID],
    );
    assert.deepEqual(serverRecordingIds(), [KEPT_ID]);
    assert.deepEqual(pushes, []);
  });

  it('a recording new here and open is still pushed', async () => {
    installServerWithoutTheDeletedRecording();
    const state = createEmptySyncState();
    const agreed = structuredClone(PROJECT);
    agreed.recordings = agreed.recordings.filter((r) => r.recording_id !== DELETED_ID);
    advanceBaseline(state, PROJECT_ID, agreed);
    const store = makeStore(state);
    const local = structuredClone(PROJECT);
    local.recordings[1].name = 'New here';
    await cycle([local], store, [DELETED_ID]);

    assert.deepEqual(
      serverRecordingIds(),
      [KEPT_ID, DELETED_ID],
      'the new recording reaches the server',
    );
  });
});

// Regression: #926 — a recording in a conflict that was never agreed with the server was pushed back after the server deleted it.
describe('a recording in a conflict that was never agreed with the server', () => {
  it('regression_926_is_not_pushed_back_after_another_client_deletes_it', async () => {
    installServerWithoutTheDeletedRecording();
    kept.clear();
    // Two clients hold P under the same ids (the same export imported on both)
    // and each changed the recording the server will delete.
    const onA = structuredClone(PROJECT);
    onA.recordings[1].name = 'A version';
    const onB = structuredClone(PROJECT);
    onB.recordings[1].name = 'B version';
    const storeA = makeStore(createEmptySyncState());
    const storeB = makeStore(createEmptySyncState());
    const unitRef = `${PROJECT_ID}:${DELETED_ID}`;

    let a = await cycle([onA], storeA);
    const b = await cycle([onB], storeB);
    assert.deepEqual(b.result.conflicts, [unitRef], 'the two versions are a conflict on B');

    a = await cycle(a.projects, storeA);
    const deletedOnA = structuredClone(a.projects);
    deletedOnA[0].recordings = deletedOnA[0].recordings.filter(
      (r) => r.recording_id !== DELETED_ID,
    );
    deletedOnA[0].recordings[0].name = 'Kept, edited on A';
    await cycle(deletedOnA, storeA);
    assert.deepEqual(serverRecordingIds(), [KEPT_ID], 'A deleted it on the server');

    const later = await cycle(b.projects, storeB);
    assert.ok(storeB.getState().conflicts[unitRef], 'its conflict still waits on B');
    assert.ok(
      localProject(later.projects).recordings.some((r) => r.recording_id === DELETED_ID),
      'B keeps its version until the person decides',
    );
    assert.deepEqual(serverRecordingIds(), [KEPT_ID], 'the server keeps the deletion');
  });
});
