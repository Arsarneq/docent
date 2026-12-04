/**
 * local-recording-deletion-push.test.js: a recording deleted here, in a project
 * otherwise agreed with the server, is deleted on the server.
 *
 * A deletion here of a recording the server did not change is local work, and
 * it is pushed even when it is the project's only change (SP-13). Here that
 * push succeeds from a state agreed with the server, so the server no longer
 * holds the recording and the next sync does not bring it back here.
 *
 * The same holds after the person keeps their version of a project another
 * client deleted on the server: the push writes the project as it is here,
 * and a recording deleted here is not taken from an older copy of the server's
 * version.
 *
 * The server here keeps what is pushed.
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
import { resolveConflict } from '../../conflict-resolution.js';
import { STUB_SCHEMA } from '../fixtures/stub-schema.js';

const PROJECT_ID = '01900000-0000-7000-8000-000000000001';
const OTHER_ID = '01900000-0000-7000-8000-000000000002';
const DELETED_ID = '01900000-0000-7000-8000-000000000003';

const step = (uuid) => ({ uuid, logical_id: uuid, step_number: 1, deleted: false });

/** P, agreed with the server, holding the recording kept and the one deleted here. */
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
      recording_id: DELETED_ID,
      name: 'Deleted here',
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

/** A server that holds P as agreed, and keeps what is pushed to it. */
function installAgreedServer() {
  const onServer = structuredClone(PROJECT);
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

function cycle(projects, store, locked = []) {
  const live = { ...liveState, getLockedRecordingIds: () => new Set(locked) };
  return sync('https://srv.test', null, projects, STUB_SCHEMA, passValidator, store, live);
}

/**
 * Agrees P with the server, has another client delete P on the server, applies
 * `change` here, and keeps the local version of the resulting conflict on P.
 * Returns the store and the projects after the resolution.
 */
async function keepProjectTheServerDeleted(change, beforeDeletion = async () => {}) {
  const store = makeStore(createEmptySyncState());
  let agreed = await cycle([structuredClone(PROJECT)], store);
  agreed = (await beforeDeletion(agreed, store)) ?? agreed;
  kept.clear();
  const local = structuredClone(agreed.projects);
  change(local[0]);
  const conflicted = await cycle(local, store);
  assert.deepEqual(conflicted.result.conflicts, [PROJECT_ID], 'the deletion meets the change');
  const state = store.getState();
  const resolved = resolveConflict(
    state,
    conflicted.projects,
    PROJECT_ID,
    structuredClone(local[0]),
  );
  assert.equal(resolved.ok, true, 'the person keeps their version');
  await store.save(state);
  return { store, projects: resolved.projects };
}

/** Each recording the server holds for P, as [id, name]. */
function serverRecordings() {
  return kept.get(PROJECT_ID).recordings.map((r) => [r.recording_id, r.name]);
}

/** The local copy of P. */
function localRecordingIds(projects) {
  return projects.find((p) => p.project_id === PROJECT_ID).recordings.map((r) => r.recording_id);
}

// Regression: #923 — a recording deleted here as the project's only change came back on the next sync.
describe("a recording deleted here, the project's only change", () => {
  it('regression_923_is_deleted_on_the_server_and_does_not_come_back', async () => {
    installAgreedServer();
    const store = agreedStore();
    const local = structuredClone(PROJECT);
    local.recordings = local.recordings.filter((r) => r.recording_id !== DELETED_ID);
    const first = await cycle([local], store);

    assert.deepEqual(
      serverRecordings().map(([id]) => id),
      [OTHER_ID],
      'first sync: the deletion reaches the server',
    );

    const second = await cycle(first.projects, store);
    assert.deepEqual(
      localRecordingIds(second.projects),
      [OTHER_ID],
      'second sync: it stays deleted here',
    );
    assert.deepEqual(
      serverRecordings().map(([id]) => id),
      [OTHER_ID],
      'second sync: it stays deleted on the server',
    );
  });
});

describe('a project kept here after the server deleted it', () => {
  it('is pushed without a recording deleted here, which does not come back', async () => {
    installAgreedServer();
    const store = makeStore(createEmptySyncState());
    const agreed = await cycle([structuredClone(PROJECT)], store);

    // Another client deletes P on the server; here the person deletes one
    // recording and edits the other, so the deletion meets a change.
    kept.clear();
    const local = structuredClone(agreed.projects);
    local[0].recordings = local[0].recordings.filter((r) => r.recording_id !== DELETED_ID);
    local[0].recordings[0].name = 'Other, edited here';
    const conflicted = await cycle(local, store);
    assert.deepEqual(conflicted.result.conflicts, [PROJECT_ID], 'the deletion meets the change');

    const state = store.getState();
    const keptHere = resolveConflict(
      state,
      conflicted.projects,
      PROJECT_ID,
      structuredClone(local[0]),
    );
    assert.equal(keptHere.ok, true, 'the person keeps their version');
    await store.save(state);
    const pushed = await cycle(keptHere.projects, store);

    assert.deepEqual(
      serverRecordings(),
      [[OTHER_ID, 'Other, edited here']],
      'the push writes the project as it is here',
    );
    const next = await cycle(pushed.projects, store);
    assert.deepEqual(
      localRecordingIds(next.projects),
      [OTHER_ID],
      'the deleted recording stays deleted',
    );
  });

  it('leaves out a recording whose review of a server change is still waiting', async () => {
    installAgreedServer();
    const reviewRef = `${PROJECT_ID}:${DELETED_ID}`;
    const { store, projects } = await keepProjectTheServerDeleted(
      (p) => {
        p.recordings[0].name = 'Other, edited here';
      },
      async (agreed, st) => {
        const changed = structuredClone(PROJECT);
        changed.recordings[1].name = 'Changed on the server';
        kept.set(PROJECT_ID, buildPayloadForProject(changed, STUB_SCHEMA));
        const offered = await cycle(agreed.projects, st);
        assert.deepEqual(offered.result.review, [reviewRef], 'the server change waits for review');
        return offered;
      },
    );
    const pushed = await cycle(projects, store);

    assert.deepEqual(
      serverRecordings(),
      [[OTHER_ID, 'Other, edited here']],
      'the reviewed recording stays out until its review is decided',
    );
    assert.ok(
      pushed.projects[0].recordings.some((r) => r.recording_id === DELETED_ID),
      'it stays here',
    );
    assert.ok(store.getState().reviews[reviewRef], 'its review still waits');
  });

  it('sends a recording that is open here at its local version', async () => {
    installAgreedServer();
    const { store, projects } = await keepProjectTheServerDeleted((p) => {
      p.recordings[0].name = 'Other, edited here';
      p.recordings[1].name = 'Edited here while open';
    });
    await cycle(projects, store, [DELETED_ID]);

    assert.deepEqual(
      serverRecordings(),
      [
        [OTHER_ID, 'Other, edited here'],
        [DELETED_ID, 'Edited here while open'],
      ],
      'with no pulled version and no baseline entry, the open recording goes as it is here',
    );
  });
});
