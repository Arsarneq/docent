/**
 * held-recording-absent-here-push.test.js: a recording deleted here while the
 * server changed it is not removed from the server by a push for other local
 * work.
 *
 * A deletion here of a recording the server changed is a delete-vs-change
 * conflict (SP-11). The recording is absent from the local project but present
 * in the version just pulled. A unit in an unresolved conflict is never pushed,
 * so a push this cycle makes for another local change carries that recording at
 * its pulled version (SP-13): the server keeps it and the conflict is still
 * there on the next sync, until the person chooses. A recording deleted here
 * that the server did not change is local work, and is left out of that push.
 * A recording new on the server whose adoption here failed (SP-19) is absent
 * here too, and the same push carries it at its pulled version.
 *
 * The server here keeps what is pushed, so a push that leaves the recording out
 * deletes it on the server.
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
import { declineReview } from '../../conflict-resolution.js';
import { STUB_SCHEMA } from '../fixtures/stub-schema.js';

const PROJECT_ID = '01900000-0000-7000-8000-000000000001';
const OTHER_ID = '01900000-0000-7000-8000-000000000002';
const HELD_ID = '01900000-0000-7000-8000-000000000003';
const HELD_REF = `${PROJECT_ID}:${HELD_ID}`;
const SERVER_NAME = 'Changed on the server';

const step = (uuid) => ({ uuid, logical_id: uuid, step_number: 1, deleted: false });

/** P, agreed with the server, holding the recording edited here and the one deleted here. */
const PROJECT = Object.freeze({
  project_id: PROJECT_ID,
  name: 'P',
  created_at: '2026-01-01T00:00:00.000Z',
  recordings: [
    {
      recording_id: OTHER_ID,
      name: 'Other',
      created_at: '2026-01-01T00:00:00.000Z',
      steps: [step('01900000-0000-7000-8000-00000000000a')],
    },
    {
      recording_id: HELD_ID,
      name: 'Held',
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

/** A server that holds P with the held recording renamed, and keeps what is pushed to it. */
function installServerWithAChangedRecording() {
  const onServer = structuredClone(PROJECT);
  onServer.recordings[1].name = SERVER_NAME;
  kept = new Map([[PROJECT_ID, buildPayloadForProject(onServer, STUB_SCHEMA)]]);
  globalThis.fetch = async (url, options) => {
    const id = decodeURIComponent(url.split('/').pop());
    if ((options?.method ?? 'GET') === 'PUT') {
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

const liveState = {
  isCaptureActive: () => false,
  getLockedRecordingIds: () => new Set(),
  recordingsWithPendingActions: () => new Set(),
};

function passValidator() {
  return true;
}
passValidator.errors = [];

/** P agreed with the server, Auto-accept off. */
function agreedStore() {
  const state = createEmptySyncState();
  advanceBaseline(state, PROJECT_ID, structuredClone(PROJECT));
  return makeStore(state);
}

function cycle(projects, store) {
  return sync('https://srv.test', null, projects, STUB_SCHEMA, passValidator, store, liveState);
}

/** Each recording the server holds for P, as [id, name]. */
function serverRecordings() {
  return kept.get(PROJECT_ID).recordings.map((r) => [r.recording_id, r.name]);
}

/** The local copy of P the cycle returns. */
function localProject(projects) {
  return projects.find((p) => p.project_id === PROJECT_ID);
}

/** Deletes the held recording here and edits the other one. */
function deleteHeldAndEditOther(projects) {
  const local = structuredClone(projects);
  const project = local.find((p) => p.project_id === PROJECT_ID);
  project.recordings = project.recordings.filter((r) => r.recording_id !== HELD_ID);
  project.recordings.find((r) => r.recording_id === OTHER_ID).name = 'Other, edited here';
  return local;
}

/** The server holds the other recording's local edit and the held one at its pulled version. */
function assertServerKeepsTheHeldRecording(when) {
  assert.deepEqual(
    serverRecordings(),
    [
      [OTHER_ID, 'Other, edited here'],
      [HELD_ID, SERVER_NAME],
    ],
    `${when}: the other edit reaches the server and the held recording stays at its pulled version`,
  );
}

// Regression: #922 — a push for other local work deleted a recording held in a conflict on the server.
describe('a recording deleted here that the server changed', () => {
  it('regression_922_a_push_for_other_local_work_keeps_it_on_the_server_while_its_conflict_waits', async () => {
    installServerWithAChangedRecording();
    const store = agreedStore();
    const first = await cycle(deleteHeldAndEditOther([structuredClone(PROJECT)]), store);

    assert.deepEqual(
      first.result.conflicts,
      [HELD_REF],
      'the deletion meets the change: a conflict',
    );
    assertServerKeepsTheHeldRecording('first sync');

    await cycle(first.projects, store);
    assert.ok(store.getState().conflicts[HELD_REF], 'second sync: the conflict still waits');
    assertServerKeepsTheHeldRecording('second sync');
  });

  it('regression_922_a_push_for_other_local_work_keeps_it_on_the_server_after_its_change_was_declined', async () => {
    installServerWithAChangedRecording();
    const store = agreedStore();
    const offered = await cycle([structuredClone(PROJECT)], store);
    assert.deepEqual(offered.result.review, [HELD_REF], 'the server change is offered');
    const state = store.getState();
    const declined = declineReview(state, offered.projects, HELD_REF);
    assert.equal(declined.ok, true, 'the server change is declined');
    await store.save(state);

    const first = await cycle(deleteHeldAndEditOther(declined.projects), store);
    assert.deepEqual(
      first.result.conflicts,
      [HELD_REF],
      'the deletion meets the change: a conflict',
    );
    assertServerKeepsTheHeldRecording('first sync after the deletion');

    await cycle(first.projects, store);
    assert.ok(store.getState().conflicts[HELD_REF], 'second sync: the conflict still waits');
    assertServerKeepsTheHeldRecording('second sync after the deletion');
  });
});

describe('a recording deleted here that the server did not change', () => {
  it('is deleted on the server by a push for other local work', async () => {
    installServerWithAChangedRecording();
    kept.set(PROJECT_ID, buildPayloadForProject(structuredClone(PROJECT), STUB_SCHEMA));
    const store = agreedStore();
    const { result } = await cycle(deleteHeldAndEditOther([structuredClone(PROJECT)]), store);

    assert.deepEqual(result.conflicts, [], 'nothing to choose');
    assert.deepEqual(
      serverRecordings(),
      [[OTHER_ID, 'Other, edited here']],
      'the deletion reaches the server with the other edit',
    );
  });
});

/**
 * P agreed with the server without the held recording, in a store whose
 * baseline write for P fails while `failing.on` is set (the failure the
 * failed-add isolation suite uses).
 */
function storeThatFailsToAdopt(failing) {
  const state = createEmptySyncState();
  const agreed = structuredClone(PROJECT);
  agreed.recordings = agreed.recordings.filter((r) => r.recording_id !== HELD_ID);
  advanceBaseline(state, PROJECT_ID, agreed);
  let saved = JSON.parse(JSON.stringify(state));
  return {
    async load() {
      const loaded = JSON.parse(JSON.stringify(saved));
      loaded.baselines = new Proxy(loaded.baselines, {
        set(target, key, value) {
          if (failing.on && key === PROJECT_ID) throw new Error('simulated storage failure');
          target[key] = value;
          return true;
        },
      });
      return loaded;
    },
    async save(next) {
      saved = JSON.parse(JSON.stringify(next));
    },
  };
}

// Regression: #924 — a push for other local work deleted a new server recording whose adoption here failed.
describe('a recording new on the server whose adoption here failed', () => {
  it('regression_924_a_push_for_other_local_work_keeps_it_on_the_server_until_it_is_adopted', async () => {
    installServerWithAChangedRecording();
    kept.set(PROJECT_ID, buildPayloadForProject(structuredClone(PROJECT), STUB_SCHEMA));
    const failing = { on: true };
    const store = storeThatFailsToAdopt(failing);
    const local = structuredClone(PROJECT);
    local.recordings = local.recordings.filter((r) => r.recording_id !== HELD_ID);
    local.recordings[0].name = 'Other, edited here';
    const first = await cycle([local], store);

    assert.ok(
      !localProject(first.projects).recordings.some((r) => r.recording_id === HELD_ID),
      'first sync: the adoption failed, so it is not here',
    );
    const expected = [
      [OTHER_ID, 'Other, edited here'],
      [HELD_ID, 'Held'],
    ];
    assert.deepEqual(serverRecordings(), expected, 'first sync: the server keeps it');

    failing.on = false;
    const second = await cycle(first.projects, store);
    assert.ok(
      localProject(second.projects).recordings.some((r) => r.recording_id === HELD_ID),
      'second sync: it is adopted here',
    );
    assert.deepEqual(serverRecordings(), expected, 'second sync: the server still holds it');
  });
});
