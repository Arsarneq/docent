/**
 * agreed-unit-edit-push.test.js: a recording or project this client and the
 * server agree on, changed here and pushed, then changed here again before a
 * pull brought the pushed version back, is pushed as changed.
 *
 * A push records no agreement (SP-10), so the unit's baseline entry stays at
 * the version agreed before. The client keeps the versions it sends that differ
 * from that entry, and a pulled version equal to one of them is read as this
 * side's change (SP-10). A pulled version this client did not send stays a
 * conflict.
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
import {
  acceptReview,
  declineReview,
  resolveConflict,
  DELETE_RESOLUTION,
} from '../../conflict-resolution.js';
import { STUB_SCHEMA } from '../fixtures/stub-schema.js';

const PROJECT_ID = '01900000-0000-7000-8000-000000000011';
const RECORDING_ID = '01900000-0000-7000-8000-000000000012';

const step = (uuid) => ({ uuid, logical_id: uuid, step_number: 1, deleted: false });

/** A project, holding one recording, that a first pair of syncs agrees. */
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

/** A store and projects at which this client and the server agree on the project. */
async function agreed() {
  installEmptyServer();
  const store = makeStore();
  const first = await cycle([structuredClone(PROJECT)], store);
  const second = await cycle(first.projects, store);
  assert.ok(store.getState().baselines[PROJECT_ID]?.agreedState?.name, 'agreed');
  return { store, projects: second.projects };
}

/** The projects with the recording renamed. */
function recordingRenamed(projects, name) {
  const local = structuredClone(projects);
  local[0].recordings[0].name = name;
  return local;
}

/** The recording's name as the server holds it. */
function recordingOnServer() {
  return kept.get(PROJECT_ID).recordings[0]?.name;
}

const RECORDING_REF = `${PROJECT_ID}:${RECORDING_ID}`;

// Regression: #937 — an agreed unit changed here twice across two syncs was a conflict with this client's own pushed version.
describe('an agreed unit changed here again before a pull brought its push back', () => {
  it('regression_937_an_agreed_recording_edited_twice_is_pushed', async () => {
    const { store, projects } = await agreed();
    const first = await cycle(recordingRenamed(projects, 'First edit'), store);
    assert.equal(recordingOnServer(), 'First edit');

    const second = await cycle(recordingRenamed(first.projects, 'Second edit'), store);
    assert.deepEqual(second.result.conflicts, [], 'no conflict with its own pushed version');
    assert.equal(recordingOnServer(), 'Second edit', 'the second edit reaches the server');

    const third = await cycle(second.projects, store);
    assert.deepEqual(third.result.conflicts, [], 'the next sync agrees');
  });

  it('regression_937_an_agreed_project_renamed_twice_is_pushed', async () => {
    const { store, projects } = await agreed();
    const first = await cycle(renamed(projects, 'First name'), store);
    const second = await cycle(renamed(first.projects, 'Second name'), store);
    assert.deepEqual(second.result.conflicts, [], 'no conflict with its own pushed name');
    assert.equal(nameOnServer(), 'Second name', 'the second rename reaches the server');
  });

  it('regression_937_is_pushed_when_the_answer_to_the_first_push_was_lost', async () => {
    const { store, projects } = await agreed();
    nextPushFails = 'answer-lost';
    const first = await cycle(recordingRenamed(projects, 'First edit'), store);
    assert.equal(recordingOnServer(), 'First edit', 'the push reached the server');

    const second = await cycle(recordingRenamed(first.projects, 'Second edit'), store);
    assert.deepEqual(second.result.conflicts, [], 'no conflict with its own pushed version');
    assert.equal(recordingOnServer(), 'Second edit');
  });

  it('regression_937_a_recording_deleted_here_after_its_edit_was_pushed_is_deleted_on_the_server', async () => {
    const { store, projects } = await agreed();
    const first = await cycle(recordingRenamed(projects, 'First edit'), store);

    const withoutIt = structuredClone(first.projects);
    withoutIt[0].recordings = [];
    const second = await cycle(withoutIt, store);
    assert.deepEqual(second.result.conflicts, [], 'no conflict with its own pushed version');
    assert.deepEqual(second.projects[0].recordings, [], 'it is not added back here');
    assert.deepEqual(kept.get(PROJECT_ID).recordings, [], 'the deletion reaches the server');
  });

  it('keeps no version of a unit sent at its baseline entry, and none once the server holds that entry', async () => {
    const { store, projects } = await agreed();
    assert.equal(store.getState().sentVersions[PROJECT_ID], undefined, 'nothing kept once agreed');

    const first = await cycle(recordingRenamed(projects, 'First edit'), store);
    assert.deepEqual(
      Object.keys(store.getState().sentVersions[PROJECT_ID]),
      [RECORDING_ID],
      'only the changed recording keeps a version; the project sent at its baseline keeps none',
    );
    await cycle(first.projects, store);
    assert.equal(store.getState().sentVersions[PROJECT_ID], undefined, 'dropped once agreed again');
  });
});

describe('an agreed unit whose pulled version this client did not send, or whose decision waits', () => {
  it('stays a conflict when another device changed it after this client pushed', async () => {
    const { store, projects } = await agreed();
    const first = await cycle(recordingRenamed(projects, 'First edit'), store);
    changeOnServer((payload) => {
      payload.recordings[0].name = 'Changed elsewhere';
    });

    const second = await cycle(recordingRenamed(first.projects, 'Second edit'), store);
    assert.deepEqual(second.result.conflicts, [RECORDING_REF], 'both sides moved');
    assert.equal(recordingOnServer(), 'Changed elsewhere', 'the server keeps its version');
  });

  it('stays in its stored conflict when the server is back at a version this client sent', async () => {
    const { store, projects } = await agreed();
    const first = await cycle(recordingRenamed(projects, 'First edit'), store);
    const sent = structuredClone(kept.get(PROJECT_ID));
    changeOnServer((payload) => {
      payload.recordings[0].name = 'Changed elsewhere';
    });
    const conflicted = await cycle(recordingRenamed(first.projects, 'Second edit'), store);
    assert.deepEqual(conflicted.result.conflicts, [RECORDING_REF]);

    kept.set(PROJECT_ID, sent);
    const next = await cycle(conflicted.projects, store);
    assert.deepEqual(next.result.conflicts, [RECORDING_REF], 'the conflict still waits');
    assert.equal(recordingOnServer(), 'First edit', 'the server keeps its version');
  });

  it('offers its own pushed version for review when it is set back here to its agreed version', async () => {
    const { store, projects } = await agreed();
    const first = await cycle(recordingRenamed(projects, 'First edit'), store);

    const back = await cycle(recordingRenamed(first.projects, 'Recording'), store);
    assert.deepEqual(back.result.review, [RECORDING_REF], 'the pushed version is offered');
    assert.equal(recordingOnServer(), 'First edit', 'the server keeps its version');

    const next = await cycle(recordingRenamed(back.projects, 'Second edit'), store);
    assert.deepEqual(next.result.conflicts, [RECORDING_REF], 'its stored review is changed here');
    assert.equal(recordingOnServer(), 'First edit', 'the server keeps its version');
  });

  it('is a conflict when edited here while its review waits and the server is back at a version this client sent', async () => {
    const { store, projects } = await agreed();
    const first = await cycle(recordingRenamed(projects, 'First edit'), store);
    const sent = structuredClone(kept.get(PROJECT_ID));
    changeOnServer((payload) => {
      payload.recordings[0].name = 'Changed elsewhere';
    });
    const offered = await cycle(recordingRenamed(first.projects, 'Recording'), store);
    assert.deepEqual(offered.result.review, [RECORDING_REF]);

    kept.set(PROJECT_ID, sent);
    const next = await cycle(recordingRenamed(offered.projects, 'Third edit'), store);
    assert.deepEqual(next.result.conflicts, [RECORDING_REF], 'its review is stored');
    assert.equal(recordingOnServer(), 'First edit', 'the server keeps its version');
  });

  it('stays a conflict when the stored state is from before agreed versions were kept', async () => {
    const { store, projects } = await agreed();
    const first = await cycle(recordingRenamed(projects, 'First edit'), store);
    const older = structuredClone(store.getState());
    delete older.sentVersions[PROJECT_ID];
    await store.save(older);

    const second = await cycle(recordingRenamed(first.projects, 'Second edit'), store);
    assert.deepEqual(second.result.conflicts, [RECORDING_REF], 'no version to compare');
  });

  it('a project deleted here after a pushed rename stays a delete-vs-change conflict', async () => {
    const { store, projects } = await agreed();
    await cycle(renamed(projects, 'First name'), store);

    const next = await cycle([], store);
    assert.deepEqual(next.result.conflicts, [PROJECT_ID], 'read at whole-project grain');
    const resolved = resolveConflict(
      store.getState(),
      next.projects,
      PROJECT_ID,
      DELETE_RESOLUTION,
    );
    assert.equal(resolved.ok, true);
  });
});

/**
 * After this client pushed 'First edit', another device changed the recording
 * and this side moved it as `local` names: the cycle returned, with the pushed
 * payload to put back later.
 */
async function pushedThenChangedElsewhere(local) {
  const { store, projects } = await agreed();
  const first = await cycle(recordingRenamed(projects, 'First edit'), store);
  const sentFirst = structuredClone(kept.get(PROJECT_ID));
  changeOnServer((payload) => {
    payload.recordings[0].name = 'Changed elsewhere';
  });
  const next = await cycle(recordingRenamed(first.projects, local), store);
  return { store, next, sentFirst };
}

/** The kept versions of the recording, or undefined when none is kept. */
function keptOfRecording(store) {
  return store.getState().sentVersions?.[PROJECT_ID]?.[RECORDING_ID];
}

describe('an agreed unit after the user decided it', () => {
  it('is a conflict when another device puts back a version sent before a resolution, and it is edited here', async () => {
    const { store, next: conflicted, sentFirst } = await pushedThenChangedElsewhere('Second edit');
    assert.deepEqual(conflicted.result.conflicts, [RECORDING_REF]);
    const state = store.getState();
    const incoming = structuredClone(kept.get(PROJECT_ID).recordings[0]);
    const resolved = resolveConflict(state, conflicted.projects, RECORDING_REF, incoming);
    assert.equal(resolved.ok, true);
    assert.equal(state.sentVersions[PROJECT_ID], undefined, 'dropped with it, the last one kept');
    await store.save(state);

    kept.set(PROJECT_ID, sentFirst);
    const after = await cycle(recordingRenamed(resolved.projects, 'Third edit'), store);
    assert.deepEqual(after.result.conflicts, [RECORDING_REF], 'another device moved it');
    assert.equal(recordingOnServer(), 'First edit', 'the server keeps its version');
  });

  it('is a conflict when another device puts back a version sent before an accepted review, and it is edited here', async () => {
    const { store, next: offered, sentFirst } = await pushedThenChangedElsewhere('Recording');
    assert.deepEqual(offered.result.review, [RECORDING_REF]);
    const state = store.getState();
    const accepted = acceptReview(state, offered.projects, RECORDING_REF);
    assert.equal(accepted.ok, true);
    assert.equal(state.sentVersions?.[PROJECT_ID]?.[RECORDING_ID], undefined, 'dropped with it');
    await store.save(state);

    kept.set(PROJECT_ID, sentFirst);
    const after = await cycle(recordingRenamed(accepted.projects, 'Third edit'), store);
    assert.deepEqual(after.result.conflicts, [RECORDING_REF], 'another device moved it');
    assert.equal(recordingOnServer(), 'First edit', 'the server keeps its version');
  });

  it('is a conflict when another device puts back a version sent before a declined review, and it is edited here', async () => {
    const { store, next: offered, sentFirst } = await pushedThenChangedElsewhere('Recording');
    assert.deepEqual(offered.result.review, [RECORDING_REF]);
    const state = store.getState();
    const declined = declineReview(state, offered.projects, RECORDING_REF);
    assert.equal(declined.ok, true);
    assert.equal(state.sentVersions?.[PROJECT_ID]?.[RECORDING_ID], undefined, 'dropped with it');
    await store.save(state);

    kept.set(PROJECT_ID, sentFirst);
    const after = await cycle(recordingRenamed(declined.projects, 'Third edit'), store);
    assert.deepEqual(after.result.conflicts, [RECORDING_REF], 'another device moved it');
    assert.equal(recordingOnServer(), 'First edit', 'the server keeps its version');
  });

  it('is a conflict when it is edited after a declined review', async () => {
    const { store, next: offered } = await pushedThenChangedElsewhere('Recording');
    const state = store.getState();
    const declined = declineReview(state, offered.projects, RECORDING_REF);
    await store.save(state);

    const after = await cycle(recordingRenamed(declined.projects, 'Third edit'), store);
    assert.deepEqual(after.result.conflicts, [RECORDING_REF], 'the two versions become a conflict');
    assert.equal(recordingOnServer(), 'Changed elsewhere', 'the server keeps its version');
  });

  it('a recording deleted here while its review waits is a conflict when the server is back at a version this client sent', async () => {
    const { store, next: offered, sentFirst } = await pushedThenChangedElsewhere('Recording');
    assert.deepEqual(offered.result.review, [RECORDING_REF]);
    assert.ok(keptOfRecording(store), 'a version is still kept while the review waits');

    kept.set(PROJECT_ID, sentFirst);
    const withoutIt = structuredClone(offered.projects);
    withoutIt[0].recordings = [];
    const after = await cycle(withoutIt, store);
    assert.deepEqual(after.result.conflicts, [RECORDING_REF], 'its review is stored');
    assert.equal(recordingOnServer(), 'First edit', 'the deletion does not reach the server');
  });

  it('a project-level resolution drops the kept versions of its recordings', async () => {
    const { store, projects } = await agreed();
    await cycle(recordingRenamed(projects, 'First edit'), store);
    const sentFirst = structuredClone(kept.get(PROJECT_ID));
    changeOnServer((payload) => {
      payload.recordings[0].name = 'Changed elsewhere';
    });
    const deleted = await cycle([], store);
    assert.deepEqual(deleted.result.conflicts, [PROJECT_ID]);
    const state = store.getState();
    const incoming = structuredClone(state.conflicts[PROJECT_ID].incoming);
    const resolved = resolveConflict(state, deleted.projects, PROJECT_ID, incoming);
    assert.equal(resolved.ok, true);
    assert.equal(state.sentVersions[PROJECT_ID], undefined, 'every unit of the project');
    await store.save(state);

    kept.set(PROJECT_ID, sentFirst);
    const after = await cycle(recordingRenamed(resolved.projects, 'Third edit'), store);
    assert.deepEqual(after.result.conflicts, [RECORDING_REF], 'another device moved it');
    assert.equal(recordingOnServer(), 'First edit', 'the server keeps its version');
  });

  it('a project-level deletion drops the kept versions of its recordings', async () => {
    const { store, projects } = await agreed();
    await cycle(recordingRenamed(projects, 'First edit'), store);
    changeOnServer((payload) => {
      payload.recordings[0].name = 'Changed elsewhere';
    });
    const deleted = await cycle([], store);
    assert.deepEqual(deleted.result.conflicts, [PROJECT_ID]);
    const state = store.getState();
    const resolved = resolveConflict(state, deleted.projects, PROJECT_ID, DELETE_RESOLUTION);
    assert.equal(resolved.ok, true);
    assert.equal(state.sentVersions[PROJECT_ID], undefined, 'every unit of the project');
  });

  it("an accepted review of the project's own name keeps the kept versions of its recordings", async () => {
    const { store, projects } = await agreed();
    const first = await cycle(recordingRenamed(projects, 'First edit'), store);
    const sentFirst = structuredClone(kept.get(PROJECT_ID));
    changeOnServer((payload) => {
      payload.project.name = 'Renamed elsewhere';
      payload.recordings[0].name = 'Changed elsewhere';
    });
    // The recording is open here, so only the project's own unit is offered.
    const open = { ...liveState, getLockedRecordingIds: () => new Set([RECORDING_ID]) };
    const offered = await sync(
      'https://srv.test',
      null,
      first.projects,
      STUB_SCHEMA,
      passValidator,
      store,
      open,
    );
    assert.deepEqual(offered.result.review, [PROJECT_ID]);
    const state = store.getState();
    const accepted = acceptReview(state, offered.projects, PROJECT_ID);
    assert.equal(accepted.ok, true);
    assert.equal(state.sentVersions[PROJECT_ID]?.project, undefined, "the project's own dropped");
    assert.ok(state.sentVersions[PROJECT_ID]?.[RECORDING_ID], "the recording's own still kept");
    await store.save(state);

    kept.set(PROJECT_ID, sentFirst);
    const after = await cycle(recordingRenamed(accepted.projects, 'Third edit'), store);
    assert.ok(!after.result.conflicts.includes(RECORDING_REF), 'the server is at a version sent');
    assert.equal(recordingOnServer(), 'Third edit', 'the edit is sent');
  });

  it("a recording-level decision keeps the project's own kept versions", async () => {
    const { store, projects } = await agreed();
    const first = await cycle(
      renamed(recordingRenamed(projects, 'First edit'), 'First name'),
      store,
    );
    changeOnServer((payload) => {
      payload.recordings[0].name = 'Changed elsewhere';
    });
    // Renamed here again, so no pull confirms the project's own name.
    const offered = await cycle(
      renamed(recordingRenamed(first.projects, 'Recording'), 'Second name'),
      store,
    );
    assert.deepEqual(offered.result.review, [RECORDING_REF]);
    const state = store.getState();
    const declined = declineReview(state, offered.projects, RECORDING_REF);
    assert.equal(declined.ok, true);
    assert.equal(state.sentVersions[PROJECT_ID]?.[RECORDING_ID], undefined, 'its own dropped');
    assert.ok(state.sentVersions[PROJECT_ID]?.project, "the project's own still kept");
  });
});
