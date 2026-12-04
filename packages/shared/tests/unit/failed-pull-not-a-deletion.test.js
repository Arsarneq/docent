/**
 * failed-pull-not-a-deletion.test.js — a project the pull did not bring back is
 * not a project the server deleted.
 *
 * A failed read of one project (a 404 or a body that does not parse included),
 * an entry skipped for its id, and a project skipped for its stamp or its
 * schema are each recorded as an error, and the rest of the cycle continues
 * (sync-protocol SP-8, Response Codes). None of them says the server deleted
 * anything. So a project agreed with the server that the pull did not accept
 * this cycle is neither deleted, offered as a deletion, recorded as a
 * delete-vs-change conflict, nor pushed, and its whole sync state stays as it
 * was. When the manifest does not name every project (a failed request, a
 * body that is not a list, or an entry the pull skips for its id), no project
 * absent from it is classified or pushed. Every other project still syncs, and the next cycle that reads
 * the project classifies it as usual.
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
const RECORDING_ID = '01900000-0000-7000-8000-000000000002';

const step = (uuid) => ({ uuid, logical_id: uuid, step_number: 1, deleted: false });

/** P, agreed with the server. */
const PROJECT = Object.freeze({
  project_id: PROJECT_ID,
  name: 'P',
  created_at: '2026-01-01T00:00:00.000Z',
  recordings: [
    {
      recording_id: RECORDING_ID,
      name: 'R',
      created_at: '2026-01-01T00:00:00.000Z',
      steps: [step('01900000-0000-7000-8000-00000000000a')],
    },
  ],
});

const OTHER_ID = '01900000-0000-7000-8000-000000000003';

/** Q, agreed with the server, holding nothing. */
const OTHER = Object.freeze({
  project_id: OTHER_ID,
  name: 'Q',
  created_at: '2026-01-01T00:00:00.000Z',
  recordings: [],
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
 * A server that still holds P (as `onServer`, P by default), whose reads fail
 * as given: `manifest` and `project` (P's own read) are each a status code,
 * `'network'` (the request throws), or a function returning the response to
 * serve. Every push is kept, so the next read serves it.
 */
function installServer({ manifest = 200, project = 200, onServer = PROJECT }) {
  pushes = [];
  let served = structuredClone(onServer);
  const answer = (how, ok) => {
    if (how === 'network') throw new Error('connection reset');
    if (typeof how === 'function') return how();
    return how === 200 ? ok() : makeResponse(how);
  };
  const failing = { manifest, project };
  globalThis.fetch = async (url, options) => {
    if ((options?.method ?? 'GET') === 'PUT') {
      pushes.push(url);
      const body = JSON.parse(options.body);
      served = { ...body.project, recordings: body.recordings };
      return makeResponse(200, { ok: true });
    }
    if (url.endsWith('/projects')) {
      return answer(failing.manifest, () =>
        makeResponse(200, [{ project_id: PROJECT_ID, name: served.name }]),
      );
    }
    return answer(failing.project, () =>
      makeResponse(200, buildPayloadForProject(structuredClone(served), STUB_SCHEMA)),
    );
  };
  return {
    /** Every read answers normally from here on. */
    recover() {
      failing.manifest = 200;
      failing.project = 200;
    },
    served: () => served,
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

function failValidator() {
  failValidator.errors = [{ instancePath: '/project', message: 'invalid' }];
  return false;
}
failValidator.errors = [];

/** P (and any `others`) agreed with the server; Auto-accept deletions as given. */
function agreedStore(autoAcceptDeletions, others = []) {
  const state = createEmptySyncState();
  state.settings.autoAcceptDeletions = autoAcceptDeletions;
  for (const project of [PROJECT, ...others]) {
    advanceBaseline(state, project.project_id, structuredClone(project));
  }
  return makeStore(state);
}

function cycle(projects, store, validator = passValidator) {
  return sync('https://srv.test', null, projects, STUB_SCHEMA, validator, store, LIVE_STATE);
}

/** The project is kept as it is, nothing about a deletion is recorded or pushed. */
function assertNotADeletion({ result, projects }, store, local) {
  assert.ok(result.errors.length + result.mismatched.length > 0, 'the failed read is reported');
  assert.deepEqual(result.autoAppliedDeletions, [], 'no deletion applied');
  assert.deepEqual(result.review, [], 'no deletion offered');
  assert.deepEqual(result.conflicts, [], 'no delete-vs-change conflict');
  assert.deepEqual(
    projects.find((p) => p.project_id === PROJECT_ID),
    local,
    'the project is kept as it is locally',
  );
  assert.ok(store.getState().baselines[PROJECT_ID], 'the baseline stays');
  assert.deepEqual(pushes, [], 'nothing pushed for a project the pull did not read');
}

// Regression: #916 — a project the pull failed to read was treated as deleted on the server.
describe('a project agreed with the server that the pull did not bring back', () => {
  it('regression_916_is_not_deleted_when_the_manifest_read_fails_on_the_network_auto_accept_deletions_on', async () => {
    installServer({ manifest: 'network' });
    const store = agreedStore(true);
    const local = structuredClone(PROJECT);
    assertNotADeletion(await cycle([local], store), store, local);
  });

  it('regression_916_is_not_offered_as_a_deletion_when_the_manifest_read_answers_500', async () => {
    installServer({ manifest: 500 });
    const store = agreedStore(false);
    const local = structuredClone(PROJECT);
    assertNotADeletion(await cycle([local], store), store, local);
  });

  it('regression_916_is_not_deleted_when_its_own_read_answers_500_auto_accept_deletions_on', async () => {
    installServer({ project: 500 });
    const store = agreedStore(true);
    const local = structuredClone(PROJECT);
    assertNotADeletion(await cycle([local], store), store, local);
  });

  it('regression_916_is_not_a_conflict_nor_pushed_when_its_own_read_fails_on_the_network_and_it_changed_here', async () => {
    installServer({ project: 'network' });
    const store = agreedStore(false);
    const local = structuredClone(PROJECT);
    local.recordings[0].name = 'R edited here';
    assertNotADeletion(await cycle([local], store), store, local);
  });

  it('regression_916_is_not_deleted_when_it_is_skipped_for_its_stamp_auto_accept_deletions_on', async () => {
    installServer({
      project: () => {
        const payload = buildPayloadForProject(structuredClone(PROJECT), STUB_SCHEMA);
        payload.docent_format = { ...payload.docent_format, schema_version: '0.0.1' };
        return makeResponse(200, payload);
      },
    });
    const store = agreedStore(true);
    const local = structuredClone(PROJECT);
    assertNotADeletion(await cycle([local], store), store, local);
  });

  it('regression_916_is_not_deleted_when_it_fails_schema_validation_auto_accept_deletions_on', async () => {
    installServer({});
    const store = agreedStore(true);
    const local = structuredClone(PROJECT);
    assertNotADeletion(await cycle([local], store, failValidator), store, local);
  });

  it('regression_916_is_not_deleted_when_its_own_read_answers_404_after_the_manifest_listed_it_auto_accept_deletions_on', async () => {
    installServer({ project: 404 });
    const store = agreedStore(true);
    const local = structuredClone(PROJECT);
    assertNotADeletion(await cycle([local], store), store, local);
  });

  it('regression_916_is_not_deleted_when_its_manifest_entry_is_skipped_for_its_id_auto_accept_deletions_on', async () => {
    // An id this client would not put in a request path (not a UUIDv7), held
    // here from before: the manifest lists it, the pull skips it.
    const legacyId = '00000000-0000-4000-8000-000000000001';
    const legacy = { ...structuredClone(PROJECT), project_id: legacyId };
    installServer({
      manifest: () => makeResponse(200, [{ project_id: legacyId, name: 'P' }]),
    });
    const state = createEmptySyncState();
    state.settings.autoAcceptDeletions = true;
    advanceBaseline(state, legacyId, structuredClone(legacy));
    const store = makeStore(state);
    const { result, projects } = await cycle([legacy], store);

    assert.ok(result.errors.length > 0, 'the skipped entry is reported');
    assert.deepEqual(result.autoAppliedDeletions, [], 'no deletion applied');
    assert.deepEqual(projects, [legacy], 'the project is kept as it is');
    assert.ok(store.getState().baselines[legacyId], 'the baseline stays');
  });

  it('regression_916_nothing_is_pushed_when_the_manifest_read_fails_not_even_a_project_new_here', async () => {
    installServer({ manifest: 500 });
    const store = agreedStore(false);
    const local = structuredClone(PROJECT);
    local.recordings[0].name = 'R edited here';
    const newHere = { ...structuredClone(OTHER), name: 'New here' };
    const { result, projects } = await cycle([local, newHere], store);

    assert.deepEqual(result.review, []);
    assert.deepEqual(result.conflicts, []);
    assert.deepEqual(projects, [local, newHere], 'both projects are kept as they are');
    assert.deepEqual(pushes, [], 'nothing is pushed');
  });

  it('regression_916_another_project_the_server_did_delete_is_still_offered_while_this_ones_read_fails', async () => {
    // Q is agreed and absent from the manifest: the server deleted it.
    installServer({ project: 500 });
    const store = agreedStore(false, [OTHER]);
    const local = structuredClone(PROJECT);
    const { result, projects } = await cycle([local, structuredClone(OTHER)], store);

    assert.deepEqual(result.review, [OTHER_ID], "Q's deletion is offered");
    assert.deepEqual(
      projects.find((p) => p.project_id === PROJECT_ID),
      local,
      'P is kept as it is',
    );
    assert.deepEqual(pushes, []);
  });

  it('regression_916_a_review_it_holds_its_snapshot_and_its_baseline_stay_as_they_were', async () => {
    const onServer = structuredClone(PROJECT);
    onServer.recordings[0].name = 'R renamed on the server';
    installServer({ onServer });
    const store = agreedStore(false);
    const first = await cycle([structuredClone(PROJECT)], store);
    assert.deepEqual(
      first.result.review,
      [`${PROJECT_ID}:${RECORDING_ID}`],
      'the rename is offered',
    );
    const before = structuredClone(store.getState());

    installServer({ onServer, project: 500 });
    const { result } = await cycle(first.projects, store);

    assert.deepEqual(result.review, []);
    assert.deepEqual(result.autoAppliedDeletions, []);
    const after = store.getState();
    assert.deepEqual(after.reviews, before.reviews, 'the waiting review stays');
    assert.deepEqual(after.snapshots, before.snapshots, 'the snapshot stays');
    assert.deepEqual(after.baselines, before.baselines, 'the baseline stays');
    assert.deepEqual(pushes, []);
  });

  it('regression_916_is_not_deleted_when_its_body_does_not_parse_and_the_others_still_sync', async () => {
    // Q is agreed and absent from the manifest: the server deleted it.
    installServer({
      project: () => ({
        status: 200,
        ok: true,
        json: async () => {
          throw new SyntaxError('Unexpected end of JSON input');
        },
      }),
    });
    const store = agreedStore(true, [OTHER]);
    const local = structuredClone(PROJECT);
    const outcome = await cycle([local, structuredClone(OTHER)], store);

    assert.deepEqual(outcome.result.autoAppliedDeletions, [OTHER_ID], "Q's deletion is applied");
    outcome.result.autoAppliedDeletions = [];
    assertNotADeletion(outcome, store, local);
  });

  it('regression_916_is_not_deleted_when_the_manifest_names_it_in_a_form_the_pull_skips_auto_accept_deletions_on', async () => {
    installServer({
      manifest: () => makeResponse(200, [{ project_id: `urn:uuid:${PROJECT_ID}`, name: 'P' }]),
    });
    const store = agreedStore(true);
    const local = structuredClone(PROJECT);
    assertNotADeletion(await cycle([local], store), store, local);
  });

  it('regression_916_is_not_deleted_when_the_manifest_lists_bare_ids_auto_accept_deletions_on', async () => {
    installServer({ manifest: () => makeResponse(200, [PROJECT_ID]) });
    const store = agreedStore(true);
    const local = structuredClone(PROJECT);
    assertNotADeletion(await cycle([local], store), store, local);
  });

  it('regression_916_an_entry_without_an_id_keeps_any_absent_project_from_being_read_as_deleted', async () => {
    // The manifest names P and holds an entry without an id; Q, agreed, is absent.
    installServer({
      manifest: () =>
        makeResponse(200, [{ project_id: PROJECT_ID, name: 'P' }, { name: 'Unnamed' }]),
    });
    const store = agreedStore(true, [OTHER]);
    const q = structuredClone(OTHER);
    const { result, projects } = await cycle([structuredClone(PROJECT), q], store);

    assert.deepEqual(result.pulled, [PROJECT_ID], 'the project the manifest names is read');
    assert.ok(result.errors.length > 0, 'the entry without an id is reported');
    assert.deepEqual(result.autoAppliedDeletions, [], 'no deletion applied');
    assert.deepEqual(result.review, [], 'no deletion offered');
    assert.deepEqual(
      projects.find((p) => p.project_id === OTHER_ID),
      q,
      'Q is kept as it is',
    );
    assert.ok(store.getState().baselines[OTHER_ID], "Q's baseline stays");
    assert.deepEqual(pushes, []);
  });

  it('regression_916_is_not_deleted_when_the_manifest_is_not_a_list_auto_accept_deletions_on', async () => {
    installServer({ manifest: () => makeResponse(200, { projects: [] }) });
    const store = agreedStore(true);
    const local = structuredClone(PROJECT);
    assertNotADeletion(await cycle([local], store), store, local);
  });

  it('regression_916_is_not_deleted_when_the_manifest_does_not_parse_auto_accept_deletions_on', async () => {
    installServer({
      manifest: () => ({
        status: 200,
        ok: true,
        json: async () => {
          throw new SyntaxError('Unexpected token < in JSON');
        },
      }),
    });
    const store = agreedStore(true);
    const local = structuredClone(PROJECT);
    assertNotADeletion(await cycle([local], store), store, local);
  });

  it('regression_916_a_conflict_and_a_dismissal_it_holds_stay_with_the_rest_of_its_sync_state', async () => {
    // Two recordings: the server renamed both; R2 was renamed here too.
    const R2_ID = '01900000-0000-7000-8000-000000000004';
    const agreed = structuredClone(PROJECT);
    agreed.recordings.push({
      recording_id: R2_ID,
      name: 'R2',
      created_at: '2026-01-01T00:00:00.000Z',
      steps: [step('01900000-0000-7000-8000-00000000000c')],
    });
    const onServer = structuredClone(agreed);
    onServer.recordings[0].name = 'R renamed on the server';
    onServer.recordings[1].name = 'R2 renamed on the server';
    const local = structuredClone(agreed);
    local.recordings[1].name = 'R2 renamed here';

    installServer({ onServer });
    const state = createEmptySyncState();
    advanceBaseline(state, PROJECT_ID, structuredClone(agreed));
    const store = makeStore(state);
    const first = await cycle([local], store);
    assert.deepEqual(first.result.review, [`${PROJECT_ID}:${RECORDING_ID}`], 'R is offered');
    assert.deepEqual(first.result.conflicts, [`${PROJECT_ID}:${R2_ID}`], 'R2 is a conflict');
    const held = store.getState();
    const declined = declineReview(held, first.projects, `${PROJECT_ID}:${RECORDING_ID}`);
    assert.equal(declined.ok, true, 'the rename of R is declined');
    await store.save(held);
    const before = structuredClone(store.getState());
    assert.ok(Object.keys(before.conflicts).length > 0, 'a conflict is held');
    assert.ok(Object.keys(before.dismissedIncoming).length > 0, 'a dismissal is held');

    installServer({ onServer, project: 500 });
    const { result, projects } = await cycle(declined.projects, store);

    assert.deepEqual(result.conflicts, []);
    assert.deepEqual(result.review, []);
    assert.deepEqual(projects, declined.projects, 'the project is kept as it is locally');
    assert.deepEqual(store.getState(), before, 'the whole sync state stays as it was');
    assert.deepEqual(pushes, []);
  });

  it('the next cycle that reads it classifies it as usual', async () => {
    const server = installServer({ project: 'network' });
    const store = agreedStore(true);
    const local = structuredClone(PROJECT);
    local.recordings[0].name = 'R edited here';
    const failed = await cycle([local], store);
    assert.deepEqual(pushes, [], 'nothing pushed while the read fails');

    server.recover();
    const { result } = await cycle(failed.projects, store);

    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.pushed, [PROJECT_ID], 'the local change is pushed');
    assert.equal(server.served().recordings[0].name, 'R edited here');
  });
});
