/**
 * declined-review-push.test.js — declining a review of a server change never
 * writes the local version back over the server's.
 *
 * Declining a review dismisses exactly that incoming version and is never a
 * counter-write: the local version is kept and nothing is pushed (SP-18). So
 * after the person declines a server change to a recording, later cycles leave
 * the server's version of that recording where it is, whether the project is
 * pushed for another local change or not pushed at all; and a server deletion
 * of the project that arrives afterwards waits for review and is not undone by
 * a push (Push phase: a unit pending review is never pushed).
 *
 * The server here keeps what is pushed, so a push that carries the local
 * version puts it over the server's.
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
const DECLINED_ID = '01900000-0000-7000-8000-000000000002';
const OTHER_ID = '01900000-0000-7000-8000-000000000003';
const DECLINED_REF = `${PROJECT_ID}:${DECLINED_ID}`;

const step = (uuid) => ({ uuid, logical_id: uuid, step_number: 1, deleted: false });

/** P, agreed with the server. */
const PROJECT = Object.freeze({
  project_id: PROJECT_ID,
  name: 'P',
  created_at: '2026-01-01T00:00:00.000Z',
  recordings: [
    {
      recording_id: DECLINED_ID,
      name: 'R',
      created_at: '2026-01-01T00:00:00.000Z',
      steps: [step('01900000-0000-7000-8000-00000000000a')],
    },
    {
      recording_id: OTHER_ID,
      name: 'Other',
      created_at: '2026-01-01T00:00:00.000Z',
      steps: [step('01900000-0000-7000-8000-00000000000b')],
    },
  ],
});

const SERVER_NAME = 'R renamed on the server';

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
 * A server that holds P with R renamed there (or with `change` applied to P),
 * and keeps what is pushed to it.
 */
function installServerWithTheRename(
  change = (p) => {
    p.recordings[0].name = SERVER_NAME;
  },
) {
  const onServer = structuredClone(PROJECT);
  change(onServer);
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

const LIVE_STATE = {
  isCaptureActive: () => false,
  getLockedRecordingIds: () => new Set(),
  recordingsWithPendingActions: () => new Set(),
};

function passValidator() {
  return true;
}
passValidator.errors = [];

function cycle(projects, store) {
  return sync('https://srv.test', null, projects, STUB_SCHEMA, passValidator, store, LIVE_STATE);
}

/**
 * P agreed with the server, a first cycle that offers the server's rename of R,
 * and the person declining it. Returns the store and the local projects after
 * the decline.
 */
async function declinedTheRename(change, ref = DECLINED_REF) {
  installServerWithTheRename(change);
  const state = createEmptySyncState();
  advanceBaseline(state, PROJECT_ID, structuredClone(PROJECT));
  const store = makeStore(state);
  const first = await cycle([structuredClone(PROJECT)], store);
  assert.deepEqual(first.result.review, [ref], 'the change is offered');
  assert.deepEqual(pushes, [], 'the first cycle pushes nothing');

  const afterDecline = store.getState();
  const declined = declineReview(afterDecline, first.projects, ref);
  assert.equal(declined.ok, true, 'the decline is taken');
  await store.save(afterDecline);
  return { store, projects: declined.projects };
}

/** R's name on the server. */
function serverName() {
  return kept.get(PROJECT_ID).recordings.find((r) => r.recording_id === DECLINED_ID).name;
}

// Regression: #918 — after a declined review, the next sync pushed the local version over the server's.
describe('after the person declines a server change to a recording', () => {
  it('regression_918_the_next_sync_does_not_push_the_local_version_over_the_servers', async () => {
    const { store, projects } = await declinedTheRename();
    const { result } = await cycle(projects, store);

    assert.deepEqual(result.review, [], 'the declined version is not offered again');
    assert.equal(serverName(), SERVER_NAME, 'the server keeps its version');
    assert.deepEqual(pushes, [], 'nothing local changed, so nothing is pushed');
  });

  it('regression_918_a_push_for_another_local_change_carries_the_servers_version_of_the_declined_recording', async () => {
    const { store, projects } = await declinedTheRename();
    const local = structuredClone(projects);
    local[0].recordings.find((r) => r.recording_id === OTHER_ID).name = 'Other edited here';
    await cycle(local, store);

    const other = kept.get(PROJECT_ID).recordings.find((r) => r.recording_id === OTHER_ID);
    assert.equal(other.name, 'Other edited here', 'the other local change reaches the server');
    assert.equal(
      serverName(),
      SERVER_NAME,
      'the server keeps its version of the declined recording',
    );
  });

  it('regression_918_a_later_server_deletion_of_the_project_waits_for_review_and_is_not_pushed_back', async () => {
    const { store, projects } = await declinedTheRename();
    kept.delete(PROJECT_ID);
    const { result } = await cycle(projects, store);

    assert.deepEqual(result.review, [PROJECT_ID], 'the deletion is offered');
    assert.deepEqual(pushes, [], 'the project is not pushed');
    assert.equal(kept.has(PROJECT_ID), false, 'the server keeps the deletion');
  });

  it('regression_918_declining_that_deletion_too_keeps_the_project_here_and_pushes_nothing', async () => {
    const { store, projects } = await declinedTheRename();
    kept.delete(PROJECT_ID);
    const second = await cycle(projects, store);
    const state = store.getState();
    const declined = declineReview(state, second.projects, PROJECT_ID);
    assert.equal(declined.ok, true, 'the deletion is declined');
    await store.save(state);

    const { result, projects: after } = await cycle(declined.projects, store);
    assert.deepEqual(result.review, [], 'the declined deletion is not offered again');
    assert.ok(
      after.some((p) => p.project_id === PROJECT_ID),
      'the project stays here',
    );
    assert.deepEqual(pushes, [], 'the project is not pushed');
    assert.equal(kept.has(PROJECT_ID), false, 'the server keeps the deletion');
  });

  it('a newer server version of the declined recording is offered again and nothing is pushed', async () => {
    const { store, projects } = await declinedTheRename();
    const onServer = kept.get(PROJECT_ID);
    onServer.recordings[0].name = 'R renamed again on the server';
    const { result } = await cycle(projects, store);

    assert.deepEqual(result.review, [DECLINED_REF], 'the newer version is offered');
    assert.deepEqual(pushes, []);
  });

  it('a local edit of the declined recording is a conflict with the server version, not an overwrite', async () => {
    const { store, projects } = await declinedTheRename();
    const local = structuredClone(projects);
    local[0].recordings[0].name = 'R edited here after the decline';
    const { result } = await cycle(local, store);

    assert.deepEqual(result.conflicts, [DECLINED_REF], 'both sides changed: a conflict');
    assert.equal(serverName(), SERVER_NAME, 'the server keeps its version');
    assert.deepEqual(pushes, []);
  });
});

describe('after the person declines a server change to the project itself', () => {
  const renameProject = (p) => {
    p.name = 'P renamed on the server';
  };

  it('regression_918_the_next_sync_does_not_push_the_local_name_over_the_servers', async () => {
    const { store, projects } = await declinedTheRename(renameProject, PROJECT_ID);
    const { result } = await cycle(projects, store);

    assert.deepEqual(result.review, [], 'the declined version is not offered again');
    assert.equal(kept.get(PROJECT_ID).project.name, 'P renamed on the server');
    assert.deepEqual(pushes, []);
  });

  it('regression_918_a_push_for_a_local_recording_change_carries_the_servers_name', async () => {
    const { store, projects } = await declinedTheRename(renameProject, PROJECT_ID);
    const local = structuredClone(projects);
    local[0].recordings.find((r) => r.recording_id === OTHER_ID).name = 'Other edited here';
    await cycle(local, store);

    const onServer = kept.get(PROJECT_ID);
    const other = onServer.recordings.find((r) => r.recording_id === OTHER_ID);
    assert.equal(other.name, 'Other edited here', 'the local change reaches the server');
    assert.equal(onServer.project.name, 'P renamed on the server', 'the server keeps its name');
  });
});
