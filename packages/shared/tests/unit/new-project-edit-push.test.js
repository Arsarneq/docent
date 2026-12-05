/**
 * new-project-edit-push.test.js: a project new here, renamed before a pull
 * confirmed its push, is pushed as renamed.
 *
 * A push records no agreement (SP-10), so the own name and metadata of a
 * project new here keep no baseline until a pull finds the whole project equal
 * on both sides. The client keeps the versions it sends of them, and a pulled
 * version equal to one of them means only this side moved since: the change is
 * local work and is pushed (SP-10). A pulled version this client did not send
 * stays a conflict, and a project deleted here while it has no baseline at all
 * still comes back (SP-13).
 *
 * The server here keeps what is pushed, unless a case makes one push fail.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { sync } from '../../sync-client.js';
import { createEmptySyncState } from '../../sync-store.js';
import { resolveConflict } from '../../conflict-resolution.js';
import { STUB_SCHEMA } from '../fixtures/stub-schema.js';

const PROJECT_ID = '01900000-0000-7000-8000-000000000011';
const RECORDING_ID = '01900000-0000-7000-8000-000000000012';
const ADDED_ID = '01900000-0000-7000-8000-000000000013';

const step = (uuid) => ({ uuid, logical_id: uuid, step_number: 1, deleted: false });

/** A project new here, holding one recording. */
const PROJECT = Object.freeze({
  project_id: PROJECT_ID,
  name: 'New project',
  created_at: '2026-01-01T00:00:00.000Z',
  recordings: [
    {
      recording_id: RECORDING_ID,
      name: 'Recording',
      created_at: '2026-01-01T00:00:00.000Z',
      steps: [step('01900000-0000-7000-8000-00000000001a')],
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

/**
 * How the next push fails, then cleared: a status it answers with and keeps
 * nothing, 'unreachable' (no answer, nothing kept), or 'answer-lost' (the
 * project is kept and the answer never arrives). Null for a push that
 * succeeds.
 */
let nextPushFails = null;

/** A server that holds nothing yet, and keeps what is pushed to it. */
function installEmptyServer() {
  kept = new Map();
  nextPushFails = null;
  globalThis.fetch = async (url, options) => {
    const id = decodeURIComponent(url.split('/').pop());
    if ((options?.method ?? 'GET') === 'PUT') {
      const failure = nextPushFails;
      nextPushFails = null;
      if (failure === 'unreachable') throw new TypeError('fetch failed');
      if (typeof failure === 'number') return makeResponse(failure, { error: 'failed' });
      kept.set(id, JSON.parse(options.body));
      if (failure === 'answer-lost') throw new TypeError('fetch failed');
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

function makeStore() {
  let saved = createEmptySyncState();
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

function cycle(projects, store) {
  return sync('https://srv.test', null, projects, STUB_SCHEMA, passValidator, store, liveState);
}

/** The projects with the project renamed. */
function renamed(projects, name) {
  const local = structuredClone(projects);
  local.find((p) => p.project_id === PROJECT_ID).name = name;
  return local;
}

/** The project's name as the server holds it. */
function nameOnServer() {
  return kept.get(PROJECT_ID).project.name;
}

/** Another device changes the project on the server. */
function changeOnServer(change) {
  const payload = structuredClone(kept.get(PROJECT_ID));
  change(payload);
  kept.set(PROJECT_ID, payload);
}

/** Another device adds a recording to the project on the server. */
function addRecordingOnServer(recording_id, uuid) {
  changeOnServer((payload) => {
    payload.recordings.push({
      recording_id,
      name: 'Added on another device',
      created_at: '2026-01-02T00:00:00.000Z',
      steps: [step(uuid)],
    });
  });
}

/** The most versions kept for any unit of the project. */
function mostKept(store) {
  const byUnit = store.getState().sentVersions?.[PROJECT_ID] ?? {};
  return Math.max(0, ...Object.values(byUnit).map((list) => list.length));
}

// Regression: #935 — a project new here, renamed before a pull confirmed its push, was a conflict with its own earlier name.
describe('a project new here, renamed before a pull confirmed its push', () => {
  it('regression_935_is_pushed_as_renamed', async () => {
    installEmptyServer();
    const store = makeStore();
    const first = await cycle([structuredClone(PROJECT)], store);
    assert.equal(nameOnServer(), 'New project', 'first sync: it reaches the server');

    const second = await cycle(renamed(first.projects, 'Renamed here'), store);
    assert.deepEqual(second.result.conflicts, [], 'no conflict with its own earlier name');
    assert.equal(nameOnServer(), 'Renamed here', 'the rename reaches the server');

    const third = await cycle(second.projects, store);
    assert.deepEqual(third.result.conflicts, [], 'the next sync agrees');
    assert.equal(
      store.getState().sentVersions[PROJECT_ID],
      undefined,
      'nothing is kept once the project is agreed',
    );
  });

  it('regression_935_is_pushed_when_one_of_its_recordings_was_agreed_first', async () => {
    installEmptyServer();
    const store = makeStore();
    const first = await cycle([structuredClone(PROJECT)], store);
    addRecordingOnServer(ADDED_ID, '01900000-0000-7000-8000-00000000001b');
    const second = await cycle(first.projects, store);
    assert.ok(store.getState().baselines[PROJECT_ID], 'the added recording is agreed');

    const third = await cycle(renamed(second.projects, 'Renamed here'), store);
    assert.deepEqual(third.result.conflicts, [], 'no conflict with its own earlier name');
    assert.equal(nameOnServer(), 'Renamed here', 'the rename reaches the server');
  });

  it('regression_935_is_pushed_when_the_push_of_an_earlier_rename_failed', async () => {
    installEmptyServer();
    const store = makeStore();
    const first = await cycle([structuredClone(PROJECT)], store);

    nextPushFails = 500;
    const failed = await cycle(renamed(first.projects, 'Rename that failed'), store);
    assert.equal(nameOnServer(), 'New project', 'the server still holds the first name');

    const second = await cycle(renamed(failed.projects, 'Renamed again'), store);
    assert.deepEqual(second.result.conflicts, [], 'no conflict with its own first name');
    assert.equal(nameOnServer(), 'Renamed again', 'the latest rename reaches the server');
  });

  it('regression_935_keeps_at_most_the_oldest_and_the_newest_version_sent', async () => {
    installEmptyServer();
    const store = makeStore();
    let projects = (await cycle([structuredClone(PROJECT)], store)).projects;

    for (const name of ['Refused 1', 'Refused 2', 'Refused 3']) {
      nextPushFails = 413;
      projects = (await cycle(renamed(projects, name), store)).projects;
      assert.ok(mostKept(store) <= 2, `after "${name}": at most two versions kept`);
    }
    assert.equal(nameOnServer(), 'New project', 'the server still holds the first name');

    nextPushFails = 'answer-lost';
    projects = (await cycle(renamed(projects, 'Answer lost'), store)).projects;
    assert.equal(nameOnServer(), 'Answer lost', 'the push reached the server');

    const next = await cycle(renamed(projects, 'Renamed again'), store);
    assert.deepEqual(next.result.conflicts, [], 'no conflict with the newest name sent');
    assert.equal(nameOnServer(), 'Renamed again', 'the rename reaches the server');
  });

  it('regression_935_drops_the_versions_sent_before_the_one_the_server_holds', async () => {
    installEmptyServer();
    const store = makeStore();
    const first = await cycle([structuredClone(PROJECT)], store);
    const second = await cycle(renamed(first.projects, 'Second name'), store);
    // Another device adds a recording, so the project is not agreed whole.
    addRecordingOnServer(ADDED_ID, '01900000-0000-7000-8000-00000000001b');
    const third = await cycle(second.projects, store);
    assert.deepEqual(third.result.conflicts, []);

    nextPushFails = 'unreachable';
    const unsent = await cycle(renamed(third.projects, 'Third name'), store);
    assert.equal(nameOnServer(), 'Second name', 'the server still holds the second name');

    const next = await cycle(unsent.projects, store);
    assert.deepEqual(next.result.conflicts, [], 'no conflict with its own second name');
    assert.equal(nameOnServer(), 'Third name', 'the rename reaches the server');
  });

  it('keeps a version sent again once', async () => {
    installEmptyServer();
    const store = makeStore();
    const first = await cycle([structuredClone(PROJECT)], store);
    const edited = structuredClone(first.projects);
    edited[0].recordings[0].name = 'Recording, edited here';

    // The push for the recording's edit sends the project's own fields again
    // at the version kept, which no pull has confirmed.
    await cycle(edited, store);

    assert.equal(store.getState().sentVersions[PROJECT_ID].project.length, 1);
  });

  it('forgets its kept versions once a pull shows the server no longer holds it', async () => {
    installEmptyServer();
    const store = makeStore();
    const first = await cycle([structuredClone(PROJECT)], store);
    addRecordingOnServer(ADDED_ID, '01900000-0000-7000-8000-00000000001b');
    const second = await cycle(first.projects, store);

    kept.delete(PROJECT_ID);
    const third = await cycle(second.projects, store);
    assert.deepEqual(third.result.conflicts, [PROJECT_ID], 'deleted there, not agreed here');
    assert.equal(store.getState().sentVersions[PROJECT_ID], undefined, 'nothing is kept');
  });

  it("keeps the versions of a recording whose id is its project's id apart from the project's own", async () => {
    installEmptyServer();
    const store = makeStore();
    const project = structuredClone(PROJECT);
    project.recordings[0].recording_id = PROJECT_ID;
    let projects = (await cycle([project], store)).projects;

    for (const name of ['Second', 'Third']) {
      const local = renamed(projects, `${name} name`);
      local[0].recordings[0].name = `${name} recording`;
      const result = await cycle(local, store);
      assert.deepEqual(result.result.conflicts, [], `${name}: no conflict on either unit`);
      projects = result.projects;
    }
    assert.equal(nameOnServer(), 'Third name');
    assert.equal(kept.get(PROJECT_ID).recordings[0].name, 'Third recording');
  });
});

describe('a project with no baseline whose pulled own fields this client did not send', () => {
  it('stays a conflict when another device renamed it after this client sent it', async () => {
    installEmptyServer();
    const store = makeStore();
    const first = await cycle([structuredClone(PROJECT)], store);
    changeOnServer((payload) => {
      payload.project.name = 'Renamed elsewhere';
    });

    const second = await cycle(renamed(first.projects, 'Renamed here'), store);
    assert.deepEqual(second.result.conflicts, [PROJECT_ID], 'both sides moved');
    assert.equal(nameOnServer(), 'Renamed elsewhere', 'the server keeps its name');
  });

  it('stays in its stored conflict when the server is back at a version this client sent', async () => {
    installEmptyServer();
    const store = makeStore();
    const first = await cycle([structuredClone(PROJECT)], store);
    const sent = structuredClone(kept.get(PROJECT_ID));
    changeOnServer((payload) => {
      payload.project.name = 'Renamed elsewhere';
    });
    const conflicted = await cycle(renamed(first.projects, 'Renamed here'), store);
    assert.deepEqual(conflicted.result.conflicts, [PROJECT_ID], 'both sides moved');

    // The other device puts back the version this client sent.
    kept.set(PROJECT_ID, sent);
    const next = await cycle(conflicted.projects, store);
    assert.deepEqual(next.result.conflicts, [PROJECT_ID], 'the conflict still waits for the user');
    assert.equal(nameOnServer(), 'New project', 'the server keeps its name');
  });

  it('is a conflict once a resolution gave it a baseline, even at a version this client sent', async () => {
    installEmptyServer();
    const store = makeStore();
    const first = await cycle([structuredClone(PROJECT)], store);
    const sent = structuredClone(kept.get(PROJECT_ID));
    changeOnServer((payload) => {
      payload.project.name = 'Renamed elsewhere';
    });
    const local = renamed(first.projects, 'Renamed here');
    const conflicted = await cycle(local, store);
    assert.deepEqual(conflicted.result.conflicts, [PROJECT_ID]);

    // Keeping this side's version gives the project a baseline at the other
    // device's version and drops the versions this client sent.
    const state = store.getState();
    const resolved = resolveConflict(
      state,
      conflicted.projects,
      PROJECT_ID,
      structuredClone(local.find((p) => p.project_id === PROJECT_ID)),
    );
    assert.equal(resolved.ok, true);
    await store.save(state);

    // The other device puts back the version this client first sent.
    kept.set(PROJECT_ID, sent);
    const next = await cycle(resolved.projects, store);
    assert.deepEqual(next.result.conflicts, [PROJECT_ID], 'both sides moved from the baseline');
    assert.equal(nameOnServer(), 'New project', 'the server keeps its name');
  });

  it('stays a conflict when the stored state is from before project versions were kept', async () => {
    installEmptyServer();
    const store = makeStore();
    const first = await cycle([structuredClone(PROJECT)], store);
    // The state an earlier client leaves: the recording's kept versions only.
    const older = structuredClone(store.getState());
    delete older.sentVersions[PROJECT_ID].project;
    await store.save(older);

    const second = await cycle(renamed(first.projects, 'Renamed here'), store);
    assert.deepEqual(second.result.conflicts, [PROJECT_ID], 'no version to compare');
  });

  it('still comes back when it is deleted here before a pull confirmed its push', async () => {
    installEmptyServer();
    const store = makeStore();
    await cycle([structuredClone(PROJECT)], store);

    const next = await cycle([], store);
    assert.deepEqual(
      next.projects.map((p) => [p.project_id, p.name]),
      [[PROJECT_ID, 'New project']],
      'the server keeps it, and the sync adds it back here',
    );
    assert.deepEqual(next.result.conflicts, []);
  });

  it('is a delete-vs-change conflict when deleted here after one of its recordings was agreed', async () => {
    installEmptyServer();
    const store = makeStore();
    const first = await cycle([structuredClone(PROJECT)], store);
    addRecordingOnServer(ADDED_ID, '01900000-0000-7000-8000-00000000001b');
    await cycle(first.projects, store);

    const next = await cycle([], store);
    assert.deepEqual(next.result.conflicts, [PROJECT_ID], 'the project counts as changed there');
    assert.deepEqual(next.projects, [], 'it stays deleted here while the conflict waits');
  });
});
